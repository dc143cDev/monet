import React, { useRef, useEffect, useState, useMemo } from 'react';
import { Application, Graphics, Container, BitmapFont, Sprite } from 'pixi.js';
import { useGraph } from '../stores/useGraph';
import { postToExtension, openFile } from '../lib/vscode-bridge';

import {
  WORKER_COLORS, getNodeColor, getNodeRadius,
} from './neural-map/colors';
import {
  buildClusterTree, computeRecursiveAnchors,
  createForceHierarchy,
} from './neural-map/physics';
import { addNodeSprite, buildNodeSprites, findNodeAt, updateLOD } from './neural-map/sprites';
import { updateLinkPositions } from './neural-map/links';
import { updateLabelsOnly } from './neural-map/clusters';
import { updateHoverState, isHoverAnimating, zoomToFit } from './neural-map/interactions';
import { updateFrame } from './neural-map/effects';
import SimulationWorker from '../workers/simulation-worker?worker&inline';

export default function NeuralMap() {
  const graphData = useGraph(s => s.graphData);
  const fileActivity = useGraph(s => s.fileActivity);
  const tasks = useGraph(s => s.tasks);
  const teams = useGraph(s => s.teams);
  const sessions = useGraph(s => s.sessions);
  const editConflicts = useGraph(s => s.editConflicts);
  const replayState = useGraph(s => s.replayState);
  const fileContentCache = useGraph(s => s.fileContentCache);
  const fileHistoryCache = useGraph(s => s.fileHistoryCache);

  const containerRef = useRef(null);
  const [selectedNode, setSelectedNode] = useState(null);
  const [tooltip, setTooltip] = useState(null);
  const [contextMenu, setContextMenu] = useState(null);

  // Lasso selection state
  const [lassoRect, setLassoRect] = useState<{ x1: number; y1: number; x2: number; y2: number } | null>(null);
  const [lassoSelected, setLassoSelected] = useState<Set<string>>(new Set());
  const [lassoMenu, setLassoMenu] = useState<{ x: number; y: number; nodes: string[] } | null>(null);
  const lassoActiveRef = useRef(false);
  const lassoStartRef = useRef<{ x: number; y: number } | null>(null);

  // Activity tracking refs
  const activeNodes = useRef(new Map());
  const workerLastFile = useRef(new Map());
  const travelingParticles = useRef([]);
  const ripples = useRef([]);
  const dirGroups = useRef({});
  const workerColorMap = useRef(new Map());
  const hoveredNodeId = useRef(null);
  const lastProcessedTimestamp = useRef(0);
  const graphRefreshTimer = useRef(null);
  // Worker trail: taskId → [nodeId, nodeId, ...] (ordered visit history, max 20 per worker)
  const workerTrails = useRef(new Map());

  // PixiJS + simulation state ref (avoids React re-render interference)
  const stateRef = useRef({
    app: null,
    world: null,
    linkSprites: new Map(),
    linkLayer: null,
    clusterGfx: null,
    effectLayer: null,
    effectPool: [],
    effectPoolIdx: 0,
    nodeSprites: new Map(),
    simulation: null,
    nodes: [],
    links: [],
    adjacency: {},
    importEdgeCount: 0,
    width: 800,
    height: 600,
    destroyed: false,
  });

  // ── Worker/session color assignment ──
  useEffect(() => {
    // Sync session colors (Extension mode: each Claude Code session has a color)
    for (const [id, session] of sessions) {
      if (session.color) {
        workerColorMap.current.set(id, session.color);
        // Also map sub-agent taskIds (sessionId:agentId) to same session color
        if (session.subAgents) {
          for (const sub of session.subAgents) {
            workerColorMap.current.set(`${id}:${sub.id}`, session.color);
          }
        }
      }
    }
    // Legacy: sync monet_core team colors
    for (const id of Object.keys(tasks)) {
      if (id.startsWith('rival_')) continue;
      let teamColor = null;
      for (const team of Object.values(teams)) {
        if (team.workers?.includes(id)) {
          teamColor = team.color;
          break;
        }
      }
      if (teamColor) {
        workerColorMap.current.set(id, teamColor);
      } else if (!workerColorMap.current.has(id)) {
        workerColorMap.current.set(id, WORKER_COLORS[workerColorMap.current.size % WORKER_COLORS.length]);
      }
    }
  }, [tasks, teams, sessions]);

  // ── Trail lifecycle: clean up on dismiss, clear on reassign ──
  const prevTaskStates = useRef({});
  useEffect(() => {
    const trails = workerTrails.current;
    const prev = prevTaskStates.current;
    for (const [taskId, trail] of trails) {
      const task = tasks[taskId];
      if (!task) {
        // Task removed from store (dismissed/team disbanded) → delete trail immediately
        trails.delete(taskId);
        continue;
      }
      // Detect reassign: was idle_pending, now running → clear trail for fresh start
      if (prev[taskId] === 'idle_pending' && task.state === 'running') {
        trails.set(taskId, []);
      }
    }
    // Update prev states
    const next = {};
    for (const [id, t] of Object.entries(tasks)) next[id] = t.state;
    prevTaskStates.current = next;
  }, [tasks]);

  // ── Edit conflict → rivalRing ──
  useEffect(() => {
    if (!editConflicts || editConflicts.length === 0) return;
    for (const conflict of editConflicts) {
      const existing = activeNodes.current.get(conflict.filePath);
      if (existing) {
        existing.rivalSeverity = conflict.severity === 'critical' ? 'critical' : 'major';
      } else {
        activeNodes.current.set(conflict.filePath, {
          color: '#ef4444',
          intensity: 0.8,
          timestamp: Date.now(),
          lastSeenAt: Date.now(),
          taskId: conflict.sessions[0],
          taskName: 'Conflict',
          action: 'edit',
          rivalSeverity: conflict.severity === 'critical' ? 'critical' : 'major',
        });
      }
    }
  }, [editConflicts]);

  // ── Replay engine — tick in animation frame ──
  useEffect(() => {
    if (!replayState?.active) return;
    const st = stateRef.current;
    const { startedAt, sessionId } = replayState;
    let { events } = replayState;

    // Fallback: if JSONL events have no resolvable files, use live fileActivity
    const hasResolvableFiles = events.some(ev => ev.files.some(f => resolveFile(f) !== null));
    if (!hasResolvableFiles) {
      const liveActs = fileActivity.filter(a => a.sessionId === sessionId && a.files.length > 0);
      if (liveActs.length > 0) {
        const TOTAL_MS = 10000;
        const gap = Math.max(200, TOTAL_MS / liveActs.length);
        events = liveActs.map((a, i) => ({
          index: i,
          action: a.action,
          toolName: a.toolName,
          files: a.files,
          timestamp: a.timestamp,
          playbackTime: Math.min(TOTAL_MS, i * gap),
        }));
        console.log(`[Monet] Replay: using ${events.length} live activities as fallback`);
      }
    }

    if (!events || events.length === 0) return;
    let raf: number;
    let lastIdx = -1;

    const wcm = workerColorMap.current;
    const color = wcm.get(sessionId) || '#60a5fa';

    // Clear only the replay session's animations — preserve other sessions
    for (const [nodeId, act] of activeNodes.current) {
      const sid = act.sessionId || (act.taskId?.includes(':') ? act.taskId.split(':')[0] : act.taskId);
      if (sid === sessionId) activeNodes.current.delete(nodeId);
    }
    workerTrails.current.delete(sessionId);
    workerLastFile.current.delete(sessionId);
    // Ripples/particles are transient — safe to clear all
    ripples.current.length = 0;
    travelingParticles.current.length = 0;
    // Reset glow only for nodes not owned by another session
    if (st.nodeSprites) {
      for (const [nodeId, sprite] of st.nodeSprites) {
        const act = activeNodes.current.get(nodeId);
        if (!act) {
          // No other session owns this node — reset glow
          sprite.glow.visible = false;
          sprite.glow.alpha = 0;
          sprite.teamRing.visible = false;
          sprite.teamRing.alpha = 0;
          sprite.rivalRing.visible = false;
          sprite.commitRing.visible = false;
        }
      }
    }
    // Clear trail graphics (remaining sessions' trails redraw next frame)
    if (st.trailGfx) st.trailGfx.clear();

    // Build a resolve function: map file paths to existing nodeSprite keys
    const projPath = useGraph.getState().projectPath;
    const projPrefix = projPath ? projPath.replace(/\/+$/, '') + '/' : '';
    function resolveFile(f: string): string | null {
      if (!f || !st.nodeSprites) return null;
      if (st.nodeSprites.has(f)) return f;
      // Strip project path prefix (JSONL stores absolute paths)
      if (projPrefix && f.startsWith(projPrefix)) {
        const rel = f.slice(projPrefix.length);
        if (st.nodeSprites.has(rel)) return rel;
      }
      // Try stripping leading slashes
      const stripped = f.replace(/^\/+/, '');
      if (st.nodeSprites.has(stripped)) return stripped;
      // Try matching by filename suffix (last path segments)
      for (const key of st.nodeSprites.keys()) {
        if (key.endsWith(f) || f.endsWith(key)) return key;
      }
      return null;
    }

    // Debug: log events and resolution
    const spriteKeys = st.nodeSprites ? Array.from(st.nodeSprites.keys()).slice(0, 5) : [];
    console.log(`[Monet] Replay started: ${events.length} events, session=${sessionId}, spriteKeys sample:`, spriteKeys);
    for (const ev of events.slice(0, 5)) {
      const resolved = ev.files.map(f => ({ raw: f, resolved: resolveFile(f) }));
      console.log(`[Monet] Replay event: ${ev.toolName} ${ev.action} files=`, resolved);
    }

    function tick() {
      const elapsed = Date.now() - startedAt;
      if (elapsed >= 10000) {
        // Clean up replay session's activeNodes so glows don't persist
        for (const [nodeId, act] of activeNodes.current) {
          if (act.taskId === sessionId || act.sessionId === sessionId || act.taskName === 'Replay') {
            activeNodes.current.delete(nodeId);
          }
        }
        workerTrails.current.delete(sessionId);
        workerLastFile.current.delete(sessionId);
        // Also clear ripples triggered during replay
        ripples.current.length = 0;
        useGraph.getState().stopReplay();
        return;
      }
      for (let i = lastIdx + 1; i < events.length; i++) {
        if (events[i].playbackTime <= elapsed) {
          const ev = events[i];
          lastIdx = i;
          // Resolve file paths to graph node IDs (same fallback chain as live)
          const resolvedFiles: string[] = [];
          for (const f of ev.files) {
            const nodeId = resolveFile(f);
            if (nodeId) resolvedFiles.push(nodeId);
          }
          // Fallback 1: previous event's file (workerLastFile)
          if (resolvedFiles.length === 0) {
            const prev = workerLastFile.current.get(sessionId);
            if (prev && st.nodeSprites?.has(prev)) resolvedFiles.push(prev);
          }
          // No further fallback — skip unresolvable events (no ripple for random root nodes)
          if (resolvedFiles.length === 0) continue;
          // Trigger visual effects
          for (const nodeId of resolvedFiles) {
            activeNodes.current.set(nodeId, {
              color,
              intensity: ev.action === 'edit' || ev.action === 'write' ? 1.0 : 0.6,
              timestamp: Date.now(),
              lastSeenAt: Date.now(),
              sessionId: sessionId,
              taskId: sessionId,
              taskName: 'Replay',
              action: ev.action,
              rivalSeverity: null,
            });
            ripples.current.push({ nodeId, color, startTime: Date.now(), maxRadius: 20 });
          }
          // Traveling particle + trail
          const primaryNode = resolvedFiles[0];
          if (primaryNode) {
            const lastFile = workerLastFile.current.get(sessionId);
            if (lastFile && lastFile !== primaryNode && st.nodeSprites?.has(lastFile)) {
              travelingParticles.current.push({
                fromId: lastFile, toId: primaryNode, color, startTime: Date.now(), duration: 500,
              });
            }
            workerLastFile.current.set(sessionId, primaryNode);
            let trail = workerTrails.current.get(sessionId);
            if (!trail) { trail = []; workerTrails.current.set(sessionId, trail); }
            const lastEntry = trail[trail.length - 1];
            if (!lastEntry || lastEntry.nodeId !== primaryNode) {
              trail.push({ nodeId: primaryNode, addedAt: Date.now() });
              if (trail.length > 30) trail.splice(0, trail.length - 30);
            }
          }
        } else break;
      }
      raf = requestAnimationFrame(tick);
    }
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [replayState?.active, replayState?.startedAt]);

  // ── File activity processing — unified matching ──
  // Resolves files to actual graph node IDs via:
  //   1. Exact file match (Read, Edit)
  //   2. Directory expansion — all children (Grep on directory)
  //   3. Parent directory fallback — nearest existing nodes (Write new file)
  //   4. workerLastFile fallback (Bash, thinking, empty files)
  useEffect(() => {
    // Skip live activity processing during replay — replay engine handles animations
    if (replayState?.active) return;

    const MUTATION_ACTIONS = new Set(['edit', 'write']);
    const st = stateRef.current;

    // DEBUG: log matching diagnostics (remove after verification)
    const _dbg = (msg, ...args) => {
      if (typeof window !== 'undefined' && window.__monetDebugActivity) console.log(`[GraphActivity] ${msg}`, ...args);
    };

    // Helper: resolve a path to matching graph node IDs
    function resolveToNodeIds(filePath) {
      if (!filePath || !st.nodeSprites) {
        _dbg('resolveToNodeIds: no path or no nodeSprites (sprites=%d)', st.nodeSprites?.size || 0);
        return [];
      }

      // 0. _root sentinel → pick a sample of root-level nodes (scan sweep)
      if (filePath === '_root') {
        const roots = [];
        for (const [nodeId, sprite] of st.nodeSprites) {
          if (!sprite.node.dir || sprite.node.dir === '_root' || !sprite.node.dir.includes('/')) {
            roots.push(nodeId);
          }
        }
        // Return up to 8 root nodes for visual spread
        return roots.length > 0 ? roots.slice(0, 8) : [st.nodeSprites.keys().next().value].filter(Boolean);
      }

      // 1. Exact match
      if (st.nodeSprites.has(filePath)) return [filePath];

      // 2. Directory expansion — find all nodes starting with this path
      const dirPrefix = filePath.endsWith('/') ? filePath : filePath + '/';
      const children = [];
      for (const nodeId of st.nodeSprites.keys()) {
        if (nodeId.startsWith(dirPrefix)) children.push(nodeId);
      }
      if (children.length > 0) return children;

      // 3. Parent directory fallback — strip filename, match siblings
      const lastSlash = filePath.lastIndexOf('/');
      if (lastSlash > 0) {
        const parentDir = filePath.slice(0, lastSlash + 1);
        const siblings = [];
        for (const nodeId of st.nodeSprites.keys()) {
          if (nodeId.startsWith(parentDir)) siblings.push(nodeId);
        }
        if (siblings.length > 0) return siblings;
      }

      return [];
    }

    // Only process new activities (timestamp-based — immune to array trimming)
    const cutoff = lastProcessedTimestamp.current;
    const newActivities = fileActivity.filter(a => a.timestamp > cutoff);
    if (newActivities.length === 0) return;
    lastProcessedTimestamp.current = newActivities[newActivities.length - 1].timestamp;

    for (const activity of newActivities) {
      // Resolve session color: try taskId, then sessionId, then fallback
      const wcm = workerColorMap.current;
      const workerColor = wcm.get(activity.taskId)
        || wcm.get(activity.sessionId)
        || '#60a5fa';
      const isMutation = MUTATION_ACTIONS.has(activity.action);
      const color = workerColor;
      const rawFiles = activity.files || [];

      // Resolve all files to actual node IDs
      let resolvedNodes = [];
      for (const f of rawFiles) {
        resolvedNodes.push(...resolveToNodeIds(f));
      }

      _dbg('%s action=%s files=%o → resolved=%d nodes, color=%s, wcm=%s',
        activity.taskId?.slice(-6), activity.action, rawFiles,
        resolvedNodes.length, color,
        workerColorMap.current.has(activity.taskId) ? 'HIT' : 'MISS');

      // Detect new files not in graph → insert node immediately with visual emphasis
      if ((activity.action === 'persisted' || activity.action === 'write') && rawFiles.length > 0) {
        for (const f of rawFiles) {
          if (f === '_root' || !f || st.nodeSprites?.has(f)) continue;
          // Build a lightweight node object
          const parts = f.split('/');
          const name = parts[parts.length - 1];
          const dir = parts.length > 1 ? parts.slice(0, -1).join('/') : '';
          const ext = name.includes('.') ? '.' + name.split('.').pop().toLowerCase() : '';
          const newNode = { id: f, name, dir, ext, size: 100, type: 'other', x: 0, y: 0, vx: 0, vy: 0 };

          // Position near sibling centroid in the same directory
          const siblings = [];
          for (const [nid, sp] of st.nodeSprites) {
            if (sp.node.dir === dir) siblings.push(sp.node);
          }
          if (siblings.length > 0) {
            let sx = 0, sy = 0;
            for (const s of siblings) { sx += (s.x || 0); sy += (s.y || 0); }
            newNode.x = sx / siblings.length + (Math.random() - 0.5) * 20;
            newNode.y = sy / siblings.length + (Math.random() - 0.5) * 20;
          }

          // Add to simulation
          st.nodes.push(newNode);
          // Update nodeIndex immediately so drag and Worker lookups work
          st._nodeIndex?.set(newNode.id, st.nodes.length - 1);
          // Update nodeById cache so traveling particles can find this node
          if (st._nodeById) st._nodeById.set(newNode.id, newNode);
          if (st.nodeLayer) addNodeSprite(st, newNode, st.nodeLayer);

          // Start partially visible (0.3) so node is immediately noticeable, then fade to 1
          const newSprite = st.nodeSprites.get(f);
          if (newSprite) {
            newSprite.container.alpha = 0.3;
            newSprite._fadeIn = Date.now();
            // Session-color glow burst for 2 seconds
            newSprite._creationGlow = { color, startTime: Date.now(), duration: 2000 };
          }

          // Add directory link to nearest sibling
          const newLinks = [];
          if (siblings.length > 0) {
            const link = { source: siblings[0].id, target: newNode, _type: 'directory' };
            st.links.push(link);
            newLinks.push({ source: siblings[0].id, target: newNode.id, _type: 'directory' });
          }

          // Delegate physics to Worker or fallback simulation
          if (st._simWorker) {
            // Worker mode: Worker handles its own pinning (simulation-worker.ts L178-184)
            st._simWorker.postMessage({
              type: 'add-node',
              node: { id: newNode.id, name: newNode.name, dir: newNode.dir, ext: newNode.ext, size: newNode.size, type: newNode.type, x: newNode.x, y: newNode.y, vx: 0, vy: 0 },
              links: newLinks,
            });
          } else if (st.simulation) {
            // Fallback mode: pin existing nodes briefly so only new node moves
            const pinned = [];
            for (const n of st.nodes) {
              if (n !== newNode && n.fx == null) {
                n.fx = n.x;
                n.fy = n.y;
                pinned.push(n);
              }
            }
            st.simulation.nodes(st.nodes);
            st.simulation.force('link')?.links(st.links);
            st.simulation.alpha(0.15).restart();
            setTimeout(() => {
              for (const n of pinned) { n.fx = null; n.fy = null; }
            }, 500);
          }

          // Entrance ripple for new node — use session color
          ripples.current.push({ nodeId: f, color, startTime: Date.now(), maxRadius: 35 });

          // Re-resolve so this activity animates on the new node
          resolvedNodes.push(f);

          // Update cluster groups
          const clusterDir = dir || '_root';
          const groups = dirGroups.current;
          if (!groups[clusterDir]) {
            groups[clusterDir] = { nodes: [newNode], depth: dir ? dir.split('/').length : 0 };
          } else {
            groups[clusterDir].nodes.push(newNode);
            delete groups[clusterDir]._cachedDominantColor;
          }
          st._clustersDirty = true;
          st._linksDirty = true;
        }
      }

      // Handle file deletion — trigger fade-out animation on matching nodes
      if (activity.action === 'delete' && rawFiles.length > 0) {
        for (const f of rawFiles) {
          const sprite = st.nodeSprites?.get(f);
          if (sprite && !sprite._fadeOut) {
            sprite._fadeOut = Date.now();
            // Red ripple for deletion
            ripples.current.push({ nodeId: f, color: '#ef4444', startTime: Date.now(), maxRadius: 25 });
          }
        }
        continue; // Don't process delete as a normal activity
      }

      // Fallback 4: empty files or no resolution → workerLastFile
      if (resolvedNodes.length === 0) {
        const lastFile = workerLastFile.current.get(activity.taskId);
        if (lastFile && st.nodeSprites?.has(lastFile)) {
          resolvedNodes = [lastFile];
          // Keep-alive: refresh lastSeenAt, preserve existing animation state
          const existing = activeNodes.current.get(lastFile);
          if (existing && existing.taskId === activity.taskId) {
            existing.lastSeenAt = Date.now();
          } else {
            activeNodes.current.set(lastFile, {
              color,
              intensity: Math.max(existing?.intensity || 0, 0.3),
              timestamp: Date.now(),
              lastSeenAt: Date.now(),
              taskId: activity.taskId,
              taskName: activity.taskName,
              action: activity.action,
              rivalSeverity: null,
            });
          }
          continue;
        }
        // Fallback 5: no prior file context — pick first root-level node as anchor
        // This ensures Bash/thinking activities on fresh workers are still visible
        if (st.nodeSprites && st.nodeSprites.size > 0) {
          let rootNode = null;
          for (const [nodeId, sprite] of st.nodeSprites) {
            if (!sprite.node.dir || sprite.node.dir === '_root' || !sprite.node.dir.includes('/')) {
              rootNode = nodeId;
              break;
            }
          }
          if (!rootNode) rootNode = st.nodeSprites.keys().next().value;
          if (rootNode) {
            activeNodes.current.set(rootNode, {
              color,
              intensity: 0.2,
              timestamp: Date.now(),
              lastSeenAt: Date.now(),
              taskId: activity.taskId,
              taskName: activity.taskName,
              action: activity.action,
              rivalSeverity: null,
            });
            workerLastFile.current.set(activity.taskId, rootNode);
          }
        }
        continue;
      }

      // Apply activity to all resolved nodes — with animation continuity
      const isScan = activity.action === 'glob' || activity.action === 'grep';
      const nowMs = Date.now();
      for (const nodeId of resolvedNodes) {
        const prev = activeNodes.current.get(nodeId);
        const isDirExpansion = rawFiles.length > 0 && !rawFiles.includes(nodeId);
        const newIntensity = isScan
          ? (isDirExpansion ? 0.7 : 0.9)
          : isMutation || activity.action === 'persisted'
            ? (isDirExpansion ? 0.6 : 1.0)
            : (isDirExpansion ? 0.25 : 0.5);

        // Rule 1: Same node + same worker + same action → don't reset animation
        const isSameState = prev
          && prev.taskId === activity.taskId
          && prev.action === activity.action;
        const prevIdle = prev ? (nowMs - (prev.lastSeenAt || prev.timestamp)) / 1000 : Infinity;

        if (isSameState && prevIdle < 5) {
          // Same state continuing — just refresh lastSeenAt, keep original timestamp
          prev.lastSeenAt = nowMs;
          prev.color = color; // update color in case team color changed
          prev.rivalSeverity = activity.rivalSeverity || prev.rivalSeverity;
        } else {
          // Rule 4: State change — crossfade from current intensity (no harsh jump)
          let effectiveIntensity = newIntensity;
          if (prev && prevIdle < 3) {
            // Compute current glow level from previous state
            const prevAge = (nowMs - prev.timestamp) / 1000;
            const prevGlow = prevAge < 3 ? prev.intensity : prev.intensity * Math.max(0, 1 - (prevAge - 3) / 12);
            effectiveIntensity = Math.max(newIntensity, prevGlow + 0.1);
          }
          const isActionChange = prev && prev.action !== activity.action && isMutation;

          // Accumulate edit heat count across all sessions
          const prevHeat = prev?.editHeat || 0;
          const isEdit = activity.action === 'edit' || activity.action === 'write';
          const newHeat = isEdit ? prevHeat + 1 : prevHeat;

          activeNodes.current.set(nodeId, {
            color,
            intensity: effectiveIntensity,
            timestamp: nowMs,
            lastSeenAt: nowMs,
            taskId: activity.taskId,
            sessionId: activity.sessionId,
            taskName: activity.taskName,
            action: activity.action,
            editHeat: newHeat,
            rivalSeverity: activity.rivalSeverity || null,
          });

          // Ripples only on state changes or significant events (not same-state repeats)
          if (activity.action === 'persisted' || activity.action === 'commit') {
            ripples.current.push({ nodeId, color, startTime: nowMs, maxRadius: 30 });
          } else if (isMutation && !isDirExpansion) {
            ripples.current.push({ nodeId, color, startTime: nowMs, maxRadius: 18 });
          }
          if (isActionChange) {
            ripples.current.push({ nodeId, color: '#ffffff', startTime: nowMs, maxRadius: 12 });
          }
        }
      }

      // Traveling particle + trail recording
      const primaryNode = resolvedNodes[0];
      if (primaryNode) {
        const lastFile = workerLastFile.current.get(activity.taskId);
        if (lastFile && lastFile !== primaryNode && st.nodeSprites?.has(lastFile)) {
          // Rule 3: Don't create particle if same pair is already in flight
          const alreadyInFlight = travelingParticles.current.some(
            p => p.fromId === lastFile && p.toId === primaryNode
              && (nowMs - p.startTime) < p.duration
          );
          if (!alreadyInFlight) {
            travelingParticles.current.push({
              fromId: lastFile, toId: primaryNode, color, startTime: nowMs, duration: 800,
            });
          }
        }
        workerLastFile.current.set(activity.taskId, primaryNode);

        // Record trail: track worker's node visit history for trajectory lines
        // Each entry: { nodeId, addedAt } for progressive drawing animation
        if (activity.taskId) {
          let trail = workerTrails.current.get(activity.taskId);
          if (!trail) {
            trail = [];
            workerTrails.current.set(activity.taskId, trail);
          }
          const lastEntry = trail[trail.length - 1];
          if (!lastEntry || lastEntry.nodeId !== primaryNode) {
            trail.push({ nodeId: primaryNode, addedAt: nowMs });
            if (trail.length > 30) trail.splice(0, trail.length - 30);
          }
        }
      }
    }
  }, [fileActivity, replayState?.active]);

  // ── Graph data is sent from Extension via postMessage (no API call needed) ──

  // ── Build graph input from graphData ──
  const graphInput = useMemo(() => {
    if (!graphData || !graphData.nodes) return null;
    const nodes = graphData.nodes.map(n => ({ ...n }));
    const links = graphData.edges.map(e => ({ source: e.source, target: e.target, _type: 'import' }));
    // Directory cohesion links
    const dirNodeMap = {};
    for (const node of nodes) {
      const dir = node.dir || '_root';
      if (!dirNodeMap[dir]) dirNodeMap[dir] = [];
      dirNodeMap[dir].push(node.id);
    }
    for (const fileIds of Object.values(dirNodeMap)) {
      if (fileIds.length < 2) continue;
      const hub = fileIds[0];
      for (let i = 1; i < fileIds.length; i++) {
        links.push({ source: hub, target: fileIds[i], _type: 'directory' });
      }
    }
    // Build dirGroups
    const groups = {};
    for (const node of nodes) {
      const dir = node.dir || '_root';
      if (!groups[dir]) groups[dir] = { nodes: [] };
      groups[dir].nodes.push(node);
    }
    dirGroups.current = groups;
    return { nodes, links };
  }, [graphData]);

  // ── PixiJS application setup ──
  useEffect(() => {
    const container = containerRef.current;
    if (!container || !graphInput) return;
    const st = stateRef.current;
    if (st.app) return; // already initialized

    let destroyed = false;

    (async () => {
      const app = new Application();
      const rect = container.getBoundingClientRect();
      st.width = Math.max(50, Math.floor(rect.width));
      st.height = Math.max(50, Math.floor(rect.height));

      await app.init({
        background: 0x000000,
        backgroundAlpha: 0,
        resizeTo: container,
        antialias: true,
        resolution: window.devicePixelRatio || 1,
        autoDensity: true,
        powerPreference: 'high-performance',
      });
      app.ticker.maxFPS = 60;

      // Pause ticker when tab is hidden — prevents RAF burst on refocus
      const handleVisibility = () => {
        if (document.hidden) {
          app.ticker.stop();
        } else {
          app.ticker.start();
        }
      };
      document.addEventListener('visibilitychange', handleVisibility);
      st._visibilityHandler = handleVisibility;

      if (destroyed) { app.destroy(true); return; }

      container.appendChild(app.canvas);
      st.app = app;

      // Install BitmapFonts — only if not already cached (survives component remount)
      const charSet = ' !"#$%&\'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`abcdefghijklmnopqrstuvwxyz{|}~';
      try {
        if (!BitmapFont.available['NodeLabel']) {
          BitmapFont.install({
            name: 'NodeLabel',
            style: { fontFamily: 'Inter, sans-serif', fontSize: 48, fill: '#ffffff' },
            chars: charSet,
          });
        }
        if (!BitmapFont.available['NodeLabelMono']) {
          BitmapFont.install({
            name: 'NodeLabelMono',
            style: { fontFamily: 'monospace', fontSize: 36, fill: '#ffffff' },
            chars: charSet,
          });
        }
      } catch (e) {
        // BitmapFont.available may not exist in all PixiJS versions — install with try/catch
        BitmapFont.install({
          name: 'NodeLabel',
          style: { fontFamily: 'Inter, sans-serif', fontSize: 48, fill: '#ffffff' },
          chars: charSet,
        });
        BitmapFont.install({
          name: 'NodeLabelMono',
          style: { fontFamily: 'monospace', fontSize: 36, fill: '#ffffff' },
          chars: charSet,
        });
      }

      // Root container for zoom/pan
      const world = new Container();
      app.stage.addChild(world);
      st.world = world;

      // Layered containers
      const clusterLayer = new Container();
      const linkLayer = new Container();
      const effectLayer = new Container();
      const nodeLayer = new Container();
      world.addChild(clusterLayer, linkLayer, effectLayer, nodeLayer);

      // Single Graphics objects for batch drawing
      const clusterGfx = new Graphics();
      clusterLayer.addChild(clusterGfx);
      st.clusterGfx = clusterGfx;

      // Container for cluster labels (WoW-style centered text)
      const clusterLabelContainer = new Container();
      clusterLayer.addChild(clusterLabelContainer);
      st.clusterLabelContainer = clusterLabelContainer;
      st.clusterLabels = new Map();

      st.linkLayer = linkLayer;
      st.effectLayer = effectLayer;
      st.nodeLayer = nodeLayer;

      // ── Create node sprites ──
      buildNodeSprites(st, graphInput.nodes, nodeLayer);

      // Cache average node radius for trail width calculations
      let totalR = 0;
      for (const [, sp] of st.nodeSprites) totalR += sp.nodeR;
      st._avgNodeRadius = st.nodeSprites.size > 0 ? totalR / st.nodeSprites.size : 8;

      // ── Create effect sprite pool (80 sprites: supports ~10 ripples + ~10 particles w/ trails) ──
      const maxEffects = 80;
      for (let i = 0; i < maxEffects; i++) {
        const s = new Sprite(st.sharedTextures.circleTexture);
        s.anchor.set(0.5);
        s.visible = false;
        effectLayer.addChild(s);
        st.effectPool.push(s);
      }
      st.effectPoolIdx = 0;

      // ── Smooth zoom via wheel ──
      let targetScale = 1;
      let isZoomAnimating = false;

      function animateZoom() {
        const current = world.scale.x;
        const diff = targetScale - current;
        if (Math.abs(diff) < 0.001) {
          world.scale.set(targetScale);
          isZoomAnimating = false;
          updateLOD(st);
          // Zoom ended — now redraw clusters/links once with final scale
          st._clustersDirty = true;
          st._linksDirty = true;
          st._labelsOnly = false;
          return;
        }
        // Lerp toward target (smooth easing)
        const next = current + diff * 0.15;
        // Zoom toward last cursor position
        const worldPos = world.toLocal({ x: st._zoomCursorX || 0, y: st._zoomCursorY || 0 });
        world.scale.set(next);
        const newScreenPos = world.toGlobal(worldPos);
        world.position.x += (st._zoomCursorX || 0) - newScreenPos.x;
        world.position.y += (st._zoomCursorY || 0) - newScreenPos.y;
        updateLOD(st);
        // Labels only — no cluster/link Graphics redraw during zoom (positions unchanged)
        st._labelsOnly = true;
        requestAnimationFrame(animateZoom);
      }

      app.canvas.addEventListener('wheel', (e) => {
        e.preventDefault();
        // Continuous zoom based on deltaY magnitude
        const zoomIntensity = 0.002;
        const delta = -e.deltaY * zoomIntensity;
        targetScale = Math.max(0.05, Math.min(8, targetScale * (1 + delta)));
        // Store cursor position for zoom-toward-cursor
        const cRect = app.canvas.getBoundingClientRect();
        st._zoomCursorX = e.clientX - cRect.left;
        st._zoomCursorY = e.clientY - cRect.top;
        // Start animation if not running
        if (!isZoomAnimating) {
          isZoomAnimating = true;
          requestAnimationFrame(animateZoom);
        }
      }, { passive: false });

      // ── Pan via drag on empty space ──
      let isPanning = false;
      let panStart = { x: 0, y: 0 };
      let worldStart = { x: 0, y: 0 };

      app.canvas.addEventListener('pointerdown', (e) => {
        // Check if we hit a node
        const cRect = app.canvas.getBoundingClientRect();
        const mx = e.clientX - cRect.left;
        const my = e.clientY - cRect.top;
        const worldPos = world.toLocal({ x: mx, y: my });
        const hitNode = findNodeAt(st, worldPos.x, worldPos.y, 15);

        if (hitNode) {
          // Start node drag — capture pointer so events continue even outside canvas
          st._draggingNode = hitNode;
          st._dragStarted = false;
          try { app.canvas.setPointerCapture(e.pointerId); } catch {}
          // Send drag-start to Worker (or local simulation)
          const dragIdx = st._nodeIndex?.get(hitNode.id);
          if (st._simWorker && dragIdx != null) {
            st._simWorker.postMessage({ type: 'drag-start', nodeIndex: dragIdx, x: hitNode.x, y: hitNode.y });
          } else if (st.simulation) {
            st.simulation.alphaTarget(0.05).restart();
          }
          hitNode.fx = hitNode.x;
          hitNode.fy = hitNode.y;
        } else if (e.metaKey || e.ctrlKey) {
          // Cmd+drag (or Ctrl+drag) → lasso mode
          lassoActiveRef.current = true;
          lassoStartRef.current = { x: worldPos.x, y: worldPos.y };
          setLassoRect({ x1: worldPos.x, y1: worldPos.y, x2: worldPos.x, y2: worldPos.y });
          setLassoSelected(new Set());
          setLassoMenu(null);
          setContextMenu(null);
        } else {
          // Start pan
          isPanning = true;
          st._panActive = true;
          panStart = { x: e.clientX, y: e.clientY };
          worldStart = { x: world.position.x, y: world.position.y };
        }
      });

      app.canvas.addEventListener('pointermove', (e) => {
        const cRect = app.canvas.getBoundingClientRect();
        const mx = e.clientX - cRect.left;
        const my = e.clientY - cRect.top;

        if (st._draggingNode) {
          st._dragStarted = true;
          const worldPos = world.toLocal({ x: mx, y: my });
          // Update local position immediately (no lag)
          st._draggingNode.x = worldPos.x;
          st._draggingNode.y = worldPos.y;
          st._draggingNode.fx = worldPos.x;
          st._draggingNode.fy = worldPos.y;
          // Send to Worker
          const dragIdx = st._nodeIndex?.get(st._draggingNode.id);
          if (st._simWorker && dragIdx != null) {
            st._simWorker.postMessage({ type: 'drag-move', nodeIndex: dragIdx, x: worldPos.x, y: worldPos.y });
          }
          // Update sprite position immediately
          const dragSprite = st.nodeSprites?.get(st._draggingNode.id);
          if (dragSprite) dragSprite.container.position.set(worldPos.x, worldPos.y);
          st._linksDirty = true;
          return;
        }

        // Lasso drag
        if (lassoActiveRef.current && lassoStartRef.current) {
          const worldPos = world.toLocal({ x: mx, y: my });
          const x1 = lassoStartRef.current.x;
          const y1 = lassoStartRef.current.y;
          const x2 = worldPos.x;
          const y2 = worldPos.y;
          setLassoRect({ x1, y1, x2, y2 });

          // Find all nodes within the lasso rectangle
          const minX = Math.min(x1, x2);
          const maxX = Math.max(x1, x2);
          const minY = Math.min(y1, y2);
          const maxY = Math.max(y1, y2);
          const selected = new Set<string>();
          for (const node of st.nodes) {
            if (node.x >= minX && node.x <= maxX && node.y >= minY && node.y <= maxY) {
              selected.add(node.id);
            }
          }
          setLassoSelected(selected);

          // Highlight selected nodes via glow
          if (st.nodeSprites) {
            for (const [nodeId, sprite] of st.nodeSprites) {
              if (selected.has(nodeId)) {
                sprite.glow.visible = true;
                sprite.glow.alpha = 0.6;
                sprite.glow.tint = 0x3b82f6;
              }
            }
          }
          return;
        }

        if (isPanning) {
          world.position.x = worldStart.x + (e.clientX - panStart.x);
          world.position.y = worldStart.y + (e.clientY - panStart.y);
          return;
        }

        // Hover detection
        const worldPos = world.toLocal({ x: mx, y: my });
        const node = findNodeAt(st, worldPos.x, worldPos.y, 15);
        const prevHovered = hoveredNodeId.current;
        hoveredNodeId.current = node ? node.id : null;

        if (node) {
          setTooltip({
            node,
            x: mx + 12,
            y: my - 10,
          });
          app.canvas.style.cursor = 'pointer';
          // Request file content + history on hover (debounced via cache)
          const store = useGraph.getState();
          if (!store.fileContentCache.has(node.id)) {
            postToExtension({ type: 'request-file-content', filePath: node.id });
          }
          if (!store.fileHistoryCache.has(node.id)) {
            postToExtension({ type: 'request-file-history', filePath: node.id });
          }
        } else {
          setTooltip(null);
          app.canvas.style.cursor = 'default';
        }

        if (prevHovered !== hoveredNodeId.current) {
          updateHoverState(st);
        }
      });

      const handlePointerUp = (e?: PointerEvent) => {
        if (st._draggingNode) {
          // Release pointer capture
          if (e) { try { app.canvas.releasePointerCapture(e.pointerId); } catch {} }
          const dragIdx = st._nodeIndex?.get(st._draggingNode.id);
          if (st._simWorker && dragIdx != null) {
            st._simWorker.postMessage({ type: 'drag-end', nodeIndex: dragIdx });
          } else if (st.simulation) {
            st.simulation.alphaTarget(0);
          }
          if (!st._dragStarted) {
            // It was a click, not a drag
            const node = st._draggingNode;
            setSelectedNode(prev => (prev?.id === node.id ? null : node));
          }
          st._draggingNode.fx = null;
          st._draggingNode.fy = null;
          st._draggingNode = null;
          st._dragStarted = false;
        }
        // Lasso complete
        if (lassoActiveRef.current) {
          lassoActiveRef.current = false;
          lassoStartRef.current = null;
          setLassoRect(null);
          _lassoJustCompleted = true; // Prevent click handler from immediately clearing selection
          // If nodes were selected, keep selection + show context menu on right-click
          // (don't auto-show menu — let user right-click to trigger it)
          setLassoSelected(prev => {
            if (prev.size > 0) {
              // Mark selected sprites for persistent highlight
              for (const nodeId of prev) {
                const sprite = st.nodeSprites?.get(nodeId);
                if (sprite) sprite._lassoHighlight = true;
              }
            }
            return prev;
          });
          return;
        }
        if (isPanning) {
          isPanning = false;
          st._panActive = false;
          // Redraw clusters/links once after pan ends (viewport changed)
          st._clustersDirty = true;
          st._linksDirty = true;
        }
      };

      app.canvas.addEventListener('pointerup', (e) => handlePointerUp(e));
      app.canvas.addEventListener('pointerleave', (e) => {
        if (st._draggingNode) return; // Pointer capture handles drag — don't release
        handlePointerUp(e);
      });

      // ── Click detection (for empty space click to deselect) ──
      let _lassoJustCompleted = false;
      app.canvas.addEventListener('click', (e) => {
        if (st._dragStarted) return;
        // Skip the click event that fires immediately after lasso pointerup
        if (_lassoJustCompleted) { _lassoJustCompleted = false; return; }
        const cRect = app.canvas.getBoundingClientRect();
        const mx = e.clientX - cRect.left;
        const my = e.clientY - cRect.top;
        const worldPos = world.toLocal({ x: mx, y: my });
        const node = findNodeAt(st, worldPos.x, worldPos.y, 15);
        if (!node) {
          setSelectedNode(null);
          setContextMenu(null);
          // Clear lasso selection when clicking empty space (not immediately after lasso)
          setLassoMenu(null);
          setLassoSelected(new Set());
          // Also clear lasso glow from sprites
          if (st.nodeSprites) {
            for (const [, sprite] of st.nodeSprites) {
              if (sprite._lassoHighlight) {
                sprite._lassoHighlight = false;
              }
            }
          }
        }
      });

      // ── Double-click: open file in editor ──
      app.canvas.addEventListener('dblclick', (e) => {
        const cRect = app.canvas.getBoundingClientRect();
        const mx = e.clientX - cRect.left;
        const my = e.clientY - cRect.top;
        const worldPos = world.toLocal({ x: mx, y: my });
        const node = findNodeAt(st, worldPos.x, worldPos.y, 15);
        if (node) {
          openFile(node.id);
        }
      });

      // ── Right-click: context menu (single node or lasso selection) ──
      app.canvas.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        const cRect = app.canvas.getBoundingClientRect();
        const mx = e.clientX - cRect.left;
        const my = e.clientY - cRect.top;

        // If lasso selection exists, show lasso context menu
        setLassoSelected(prev => {
          if (prev.size > 0) {
            setLassoMenu({ x: mx, y: my, nodes: Array.from(prev) });
            setContextMenu(null);
          } else {
            // Single node context menu
            const worldPos = world.toLocal({ x: mx, y: my });
            const node = findNodeAt(st, worldPos.x, worldPos.y, 15);
            if (node) {
              setContextMenu({ node, x: mx, y: my });
            } else {
              setContextMenu(null);
            }
            setLassoMenu(null);
          }
          return prev;
        });
      });

      // ── Keyboard events: Escape to clear lasso, Cmd release cancels lasso ──
      const handleKeyDown = (e: KeyboardEvent) => {
        if (e.key === 'Escape') {
          // Clear lasso selection and menu
          lassoActiveRef.current = false;
          lassoStartRef.current = null;
          setLassoRect(null);
          setLassoSelected(new Set());
          setLassoMenu(null);
          // Reset glow on all nodes
          if (st.nodeSprites) {
            for (const [, sprite] of st.nodeSprites) {
              // Only reset lasso-glow; organic breathing will re-set if needed
              sprite.glow.tint = 0xffffff;
            }
          }
        }
      };
      const handleKeyUp = (e: KeyboardEvent) => {
        if (e.key === 'Meta' || e.key === 'Control') {
          // Cancel in-progress lasso when Cmd/Ctrl is released
          if (lassoActiveRef.current) {
            lassoActiveRef.current = false;
            lassoStartRef.current = null;
            setLassoRect(null);
            setLassoSelected(new Set());
          }
        }
      };
      window.addEventListener('keydown', handleKeyDown);
      window.addEventListener('keyup', handleKeyUp);

      // Bridge mutable refs into stateRef for frame access
      st._activeNodesRef = activeNodes;
      st._dirGroupsRef = dirGroups;
      st._ripplesRef = ripples;
      st._travelingParticlesRef = travelingParticles;
      st._hoveredRef = hoveredNodeId;
      st._workerLastFileRef = workerLastFile;
      st._workerColorMapRef = workerColorMap;
      st._workerTrailsRef = workerTrails;

      // Trail lines Graphics layer (drawn between link and effect layers)
      const trailGfx = new Graphics();
      linkLayer.addChild(trailGfx);
      st.trailGfx = trailGfx;

      // ── Ticker: update positions + effects ──
      // Optimized ticker: node positions every frame, links throttled
      let tickCount = 0;
      app.ticker.add(() => {
        if (st.destroyed || !st.app || !st.world) return;
        tickCount++;

        // ── Entrance animation — Obsidian-style smooth expansion from center ──
        if (st._entranceActive) {
          st._entranceProgress = Math.min(1, st._entranceProgress + 0.016); // ~60 frames ≈ 1s
          const t = 1 - Math.pow(1 - st._entranceProgress, 3); // ease-out cubic

          // Worker sends positions via onmessage — or fallback ticks locally
          if (st.simulation && !st._simWorker) {
            st.simulation.tick();
          }

          // Fade in sprites (positions come from simulation, not linear interpolation)
          const alphaT = Math.min(1, t * 2.5); // fade in during first 40%
          for (const [, sprite] of st.nodeSprites) {
            sprite.container.position.set(sprite.node.x, sprite.node.y);
            sprite.container.alpha = alphaT;
          }
          st._linksDirty = true;
          st._clustersDirty = true;
          if (st._entranceProgress >= 1) {
            st._entranceActive = false;
          }
        }

        const simActive = st._simWorker ? (st._linksDirty || !!st._draggingNode) : (st.simulation && st.simulation.alpha() > 0.001);
        const hasTrails = workerTrails.current.size > 0;
        const hasEffects = activeNodes.current.size > 0 || ripples.current.length > 0 || travelingParticles.current.length > 0 || hasTrails;

        if (simActive && !st._entranceActive) {
          // Node positions: every frame (Sprite property, cheap)
          for (const [, sprite] of st.nodeSprites) {
            sprite.container.position.set(sprite.node.x, sprite.node.y);
          }
          // Links + cluster boundaries: throttled unless dragging (drag needs instant feedback)
          const isDragging = !!st._draggingNode;
          if (isDragging || tickCount % 5 === 0) {
            st._linksDirty = true;
            st._clustersDirty = true;
          }
        }

        // FadeIn/FadeOut: always processed regardless of simActive (new nodes need animation even when sim is idle)
        if (!st._entranceActive) {
          let hasFadeAnim = false;
          for (const [, sprite] of st.nodeSprites) {
            // Smooth fade-in for newly inserted nodes
            if (sprite._fadeIn) {
              hasFadeAnim = true;
              const fadeAge = (Date.now() - sprite._fadeIn) / 600; // 600ms fade
              if (fadeAge >= 1) {
                sprite.container.alpha = 1;
                delete sprite._fadeIn;
              } else {
                sprite.container.alpha = Math.max(0.3, fadeAge * fadeAge); // ease-in quadratic, min 0.3
              }
              // Update position from simulation data (Worker may have moved it)
              sprite.container.position.set(sprite.node.x, sprite.node.y);
            }
            // Creation glow: strong session-color glow for 2 seconds
            if (sprite._creationGlow) {
              const elapsed = Date.now() - sprite._creationGlow.startTime;
              if (elapsed >= sprite._creationGlow.duration) {
                delete sprite._creationGlow;
              } else {
                const glowT = 1 - (elapsed / sprite._creationGlow.duration);
                const glowSprite = sprite.glow;
                if (glowSprite) {
                  glowSprite.visible = true;
                  glowSprite.alpha = glowT * 0.8;
                  const scale = 1.5 + glowT * 0.5;
                  glowSprite.scale.set(scale);
                  glowSprite.tint = parseInt(sprite._creationGlow.color.replace('#', ''), 16) || 0x00ffcc;
                }
                hasFadeAnim = true;
              }
            }
            // Smooth fade-out for deleted nodes
            if (sprite._fadeOut) {
              hasFadeAnim = true;
              const fadeAge = (Date.now() - sprite._fadeOut) / 400; // 400ms fade
              if (fadeAge >= 1) {
                sprite.container.visible = false;
                st._pendingRemovals = st._pendingRemovals || [];
                st._pendingRemovals.push(sprite.node.id);
                delete sprite._fadeOut;
              } else {
                sprite.container.alpha = 1 - fadeAge;
                sprite.container.scale.set(1 - fadeAge * 0.3); // shrink
              }
            }
          }
          // Mark links dirty during fade animations so links track moving new nodes
          if (hasFadeAnim) st._linksDirty = true;
        }

        // Process pending removals (throttled: max 10 per frame to prevent frame drops)
        if (st._pendingRemovals?.length > 0) {
          const batch = st._pendingRemovals.splice(0, 10);
          for (const id of batch) {
            const sp = st.nodeSprites.get(id);
            if (sp) {
              st.nodeLayer?.removeChild(sp.container);
              sp.container.destroy({ children: true });
              st.nodeSprites.delete(id);
            }
            st.nodes = st.nodes.filter(n => n.id !== id);
            st.links = st.links.filter(l => {
              const sid = typeof l.source === 'object' ? l.source.id : l.source;
              const tid = typeof l.target === 'object' ? l.target.id : l.target;
              return sid !== id && tid !== id;
            });
            st._nodeIndex?.delete(id);
          }
          if (st._simWorker) {
            for (const id of batch) {
              st._simWorker.postMessage({ type: 'remove-node', nodeId: id });
            }
          } else if (st.simulation) {
            st.simulation.nodes(st.nodes);
            st.simulation.force('link')?.links(st.links);
          }
          st._linksDirty = true;
          st._clustersDirty = true;
        }

        // Flush dirty links (entrance, sim, or any other source)
        if (st._linksDirty) {
          updateLinkPositions(st);
        }

        // Activate hover animation when session is focused (from SessionCards hover)
        // Single getState() snapshot per tick — cached on st for updateFrame + updateHoverState
        st._storeSnapshot = useGraph.getState();
        const hasFocused = st._storeSnapshot.focusedSessions?.size > 0;

        if (hasFocused || isHoverAnimating()) {
          updateHoverState(st);
        }

        // During zoom/pan: run updateFrame but throttle expensive parts
        if (st._labelsOnly || st._panActive) {
          // Throttled: full updateFrame every 4th frame for cluster/link visual continuity
          st._zoomFrameCount = (st._zoomFrameCount || 0) + 1;
          if (st._zoomFrameCount % 4 === 0) {
            st._clustersDirty = true;
            updateFrame(st);
          } else {
            updateLabelsOnly(st);
          }
        } else if (simActive || hasEffects || isHoverAnimating() || st._entranceActive || st._clustersDirty || st._linksDirty) {
          updateFrame(st);
        }
      });

      // ── ResizeObserver ──
      const ro = new ResizeObserver(() => {
        if (!containerRef.current) return;
        const r = containerRef.current.getBoundingClientRect();
        st.width = Math.max(50, Math.floor(r.width));
        st.height = Math.max(50, Math.floor(r.height));
      });
      ro.observe(container);
      st._ro = ro;
    })();

    return () => {
      destroyed = true;
      st.destroyed = true;
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
      if (st._visibilityHandler) document.removeEventListener('visibilitychange', st._visibilityHandler);
      if (st._ro) st._ro.disconnect();
      if (st._simWorker) { st._simWorker.terminate(); st._simWorker = null; }
      if (st.simulation) st.simulation.stop();
      // Destroy shared textures before app (they belong to the renderer)
      if (st.sharedTextures) {
        try {
          st.sharedTextures.circleTexture?.destroy(true);
          st.sharedTextures.glowTexture?.destroy(true);
          st.sharedTextures.ringTexture?.destroy(true);
          st.sharedTextures.lineTexture?.destroy(true);
        } catch {}
        st.sharedTextures = null;
      }
      if (st.app) {
        try { st.app.destroy(true, { children: true }); } catch {}
        st.app = null;
      }
      st.world = null;
      st.trailGfx = null;
      st.linkGfx = null;
      st.clusterGfx = null;
      st.nodeSprites.clear();
      for (const [, entry] of st.linkSprites) {
        try { entry.sprite.destroy(); } catch {}
      }
      st.linkSprites.clear();
      st.effectPool = [];
    };
  }, [graphInput]);

  // ── Rebuild simulation when graphInput changes ──
  useEffect(() => {
    if (!graphInput) return;
    const st = stateRef.current;
    st.nodes = graphInput.nodes;
    st.links = graphInput.links;
    st._nodeById = null; // invalidate cache

    // Kill previous worker
    if (st._simWorker) {
      st._simWorker.terminate();
      st._simWorker = null;
    }
    if (st.simulation) {
      st.simulation.stop();
      st.simulation = null;
    }

    const graphRadius = Math.min(st.width, st.height) * 0.3;

    // Build cluster tree on main thread (needed for dirGroups + rendering)
    const clusterTree = buildClusterTree(st.nodes);
    st.clusterTree = clusterTree;
    computeRecursiveAnchors(clusterTree.root, 0, 0, graphRadius);

    // Populate dirGroups for cluster boundary drawing
    const clusterGroups = {};
    (function populateGroups(cluster) {
      if (cluster.allNodes.length >= 2) {
        clusterGroups[cluster.dir] = { nodes: cluster.allNodes, depth: cluster.depth };
      }
      for (const child of cluster.children) populateGroups(child);
    })(clusterTree.root);
    dirGroups.current = clusterGroups;

    // Cache import edge count + adjacency (needed for rendering)
    st.importEdgeCount = st.links.filter(l => l._type === 'import').length;
    const adj = {};
    const showDirEdges = st.importEdgeCount === 0;
    for (const l of st.links) {
      if (l._type === 'directory' && !showDirEdges) continue;
      if (l._type === 'import' && showDirEdges) continue;
      const sid = typeof l.source === 'object' ? l.source.id : l.source;
      const tid = typeof l.target === 'object' ? l.target.id : l.target;
      if (!adj[sid]) adj[sid] = new Set();
      if (!adj[tid]) adj[tid] = new Set();
      adj[sid].add(tid);
      adj[tid].add(sid);
    }
    st.adjacency = adj;
    st._clustersDirty = true;

    // Build node index for fast Worker position updates
    const nodeIndex = new Map();
    st.nodes.forEach((n, i) => nodeIndex.set(n.id, i));
    st._nodeIndex = nodeIndex;

    // ── Launch simulation Worker (off main thread) ──
    try {
      const worker = new SimulationWorker();
      st._simWorker = worker;
      console.log('[Monet] Simulation Worker created — physics running off main thread');

      const workerNodes = st.nodes.map(n => ({
        id: n.id, name: n.name, dir: n.dir, ext: n.ext,
        size: n.size, type: n.type, inDegree: n.inDegree,
        x: n.x, y: n.y, vx: 0, vy: 0,
      }));
      const workerLinks = st.links.map(l => ({
        source: typeof l.source === 'object' ? l.source.id : l.source,
        target: typeof l.target === 'object' ? l.target.id : l.target,
        _type: l._type,
      }));

      worker.postMessage({ type: 'init', nodes: workerNodes, links: workerLinks, graphRadius });

      worker.onmessage = (e) => {
        const msg = e.data;
        if (msg.type === 'positions' && msg.buffer) {
          const positions = new Float64Array(msg.buffer);
          const draggingId = st._draggingNode?.id;
          // Update node data only — sprite positions updated in ticker's updateFrame
          for (let i = 0; i < st.nodes.length && i * 2 + 1 < positions.length; i++) {
            if (st.nodes[i].id === draggingId) continue;
            st.nodes[i].x = positions[i * 2];
            st.nodes[i].y = positions[i * 2 + 1];
          }
          // Throttle expensive redraws: links every 3rd message, clusters every 6th
          st._posMsgCount = (st._posMsgCount || 0) + 1;
          if (st._posMsgCount % 3 === 0) st._linksDirty = true;
          if (st._posMsgCount % 6 === 0) st._clustersDirty = true;
        } else if (msg.type === 'ready') {
          console.log(`[Monet] Worker ready — ${msg.nodeCount} nodes simulated off main thread`);
          zoomToFit(st);
          st._entranceProgress = 0;
          st._entranceActive = true;
          st._clustersDirty = true;
          st._linksDirty = true;
          for (const [, sprite] of st.nodeSprites) {
            sprite.container.alpha = 0;
          }
        }
      };
    } catch (err) {
      // Fallback: main-thread simulation (same logic, no Worker)
      console.warn('[Monet] Worker failed, using main-thread fallback:', err);
      fallbackMainThreadSimulation(st, graphInput, clusterTree, graphRadius);
    }
  }, [graphInput]);

  // Main-thread fallback (when Worker unavailable)
  async function fallbackMainThreadSimulation(st, graphInput, clusterTree, graphRadius) {
    const d3Force = await import('d3-force');
    const forceHierarchy = createForceHierarchy(st.nodes, clusterTree);
    const HUB_THRESHOLD = 4;
    st.simulation = d3Force.forceSimulation(st.nodes)
      .force('charge', d3Force.forceManyBody()
        .strength(st.nodes.length > 2000 ? -40 : -80)
        .distanceMax(st.nodes.length > 2000 ? 120 : st.nodes.length > 500 ? 200 : 300))
      .force('link', d3Force.forceLink(st.links).id(d => d.id)
        .distance(l => { if (l._type === 'directory') return 25; const deg = l.target?.inDegree || 0; return deg >= HUB_THRESHOLD ? Math.max(30, 80 - deg * 5) : 80; })
        .strength(l => { if (l._type === 'directory') return 0.5; const deg = l.target?.inDegree || 0; return deg >= HUB_THRESHOLD ? Math.min(0.4, 0.1 + deg * 0.03) : 0.1; }))
      .force('collision', d3Force.forceCollide().radius(n => Math.max(getNodeRadius(n) + 12, (n.name || '').length * 1.75 + 13)).strength(1.0).iterations(2))
      .force('hierarchy', forceHierarchy)
      .force('radial', d3Force.forceRadial(graphRadius, 0, 0).strength(0.05))
      .force('center', d3Force.forceCenter(0, 0).strength(0.02))
      .alphaDecay(0.015).velocityDecay(0.4).stop();
    for (let i = 0; i < 80; i++) st.simulation.tick();
    zoomToFit(st);
    for (const n of st.nodes) {
      const c = clusterTree.nodeMap.get(n.id);
      n.x = c ? c.anchorX + (Math.random() - 0.5) * 15 : (Math.random() - 0.5) * 20;
      n.y = c ? c.anchorY + (Math.random() - 0.5) * 15 : (Math.random() - 0.5) * 20;
      n.vx = 0; n.vy = 0;
    }
    for (const [, sprite] of st.nodeSprites) { sprite.container.position.set(sprite.node.x, sprite.node.y); sprite.container.alpha = 0; }
    st._entranceProgress = 0; st._entranceActive = true; st._clustersDirty = true; st._linksDirty = true;
    st.simulation.alpha(1).alphaTarget(0).restart();
  }


  // ── Loading state ──
  if (!graphData || !graphInput) {
    return (
      <div ref={containerRef} className="graph-view graph-loading">
        <div className="graph-placeholder">Loading project graph...</div>
      </div>
    );
  }

  return (
    <div ref={containerRef} className="graph-view" style={{ position: 'relative' }}>
      {tooltip && (() => {
        const nodeColor = getNodeColor(tooltip.node);
        const actOnNode = activeNodes.current?.get(tooltip.node.id);
        const sessionColor = actOnNode ? (workerColorMap.current?.get(actOnNode.taskId || actOnNode.sessionId) || nodeColor) : nodeColor;
        const fcData = fileContentCache.get(tooltip.node.id);
        const fhData = fileHistoryCache.get(tooltip.node.id);
        const actionLabels = { read: 'read', edit: 'edited', write: 'wrote', glob: 'scanned', grep: 'searched', persisted: 'saved', commit: 'committed' };

        // Collect all session activities — merge JSONL history + live, sorted newest first
        const allEntries: Array<{ sessionId: string; action: string; timestamp: number; source: 'jsonl' | 'live' }> = [];
        // JSONL history
        if (fhData && fhData.length > 0) {
          for (const entry of fhData) {
            allEntries.push({ sessionId: entry.sessionId, action: entry.action, timestamp: entry.timestamp, source: 'jsonl' });
          }
        }
        // Live activity (may have newer entries not yet in JSONL)
        const seen = new Set<string>();
        for (let i = fileActivity.length - 1; i >= 0 && seen.size < 12; i--) {
          const a = fileActivity[i];
          if (a.files?.includes(tooltip.node.id)) {
            const key = `${a.sessionId}_${a.action}`;
            if (!seen.has(key)) {
              seen.add(key);
              allEntries.push({ sessionId: a.sessionId, action: a.action, timestamp: a.timestamp, source: 'live' });
            }
          }
        }
        // Deduplicate by sessionId+action, keep newest
        const deduped = new Map<string, typeof allEntries[0]>();
        for (const e of allEntries) {
          const key = `${e.sessionId}_${e.action}`;
          const existing = deduped.get(key);
          if (!existing || e.timestamp > existing.timestamp) deduped.set(key, e);
        }
        // Sort newest first, take top 12
        const historyEntries = Array.from(deduped.values())
          .sort((a, b) => b.timestamp - a.timestamp)
          .slice(0, 12);
        const hasHistory = historyEntries.length > 0;

        // Viewport-aware positioning: flip to left if too close to right edge
        const st = stateRef.current;
        const vw = st.width || 800;
        const vh = st.height || 600;
        const tooltipW = 320; // estimated tooltip width
        const tooltipH = 300; // estimated tooltip height
        const flipX = tooltip.x + tooltipW + 20 > vw;
        const flipY = tooltip.y + tooltipH > vh;
        const tx = flipX ? tooltip.x - tooltipW - 12 : tooltip.x;
        const ty = flipY ? Math.max(8, tooltip.y - tooltipH + 50) : tooltip.y;

        return (
          <div className="node-tooltip-wrapper" style={{
            position: 'absolute',
            left: tx,
            top: ty,
            pointerEvents: 'none',
            zIndex: 100,
            display: 'flex',
            flexDirection: flipX ? 'row-reverse' : 'row',
            gap: '6px',
            alignItems: 'flex-start',
          }}>
            {/* Main tooltip card */}
            <div className="node-tooltip-card" style={{
              '--session-color': sessionColor,
            } as React.CSSProperties}>
              <div className="node-tooltip-header">
                <span className="node-tooltip-dot" style={{ color: nodeColor }}>{'\u25cf'}</span>
                <span className="node-tooltip-name">{tooltip.node.name}</span>
                <span className="node-tooltip-ext">{tooltip.node.ext}</span>
              </div>
              <div className="node-tooltip-path">{tooltip.node.dir || '(root)'}</div>
              <div className="node-tooltip-meta">
                <span>{tooltip.node.size ? `${(tooltip.node.size / 1024).toFixed(1)} KB` : '\u2014'}</span>
                {tooltip.node.lineCount > 0 && (
                  <span>{'\u00b7'} {tooltip.node.lineCount.toLocaleString()} lines</span>
                )}
                {tooltip.node.gitStatus && tooltip.node.gitStatus !== 'clean' && (
                  <span style={{
                    color: tooltip.node.gitStatus === 'modified' ? '#f59e0b'
                         : tooltip.node.gitStatus === 'staged' ? '#4ade80' : '#71717a'
                  }}>
                    {'\u00b7'} {tooltip.node.gitStatus}
                  </span>
                )}
              </div>
              {/* File content preview */}
              {fcData ? (
                fcData.content ? (
                  <div className="node-tooltip-preview">
                    {fcData.content.split('\n').slice(0, 18).map((line, i) => {
                      const lineNum = i + 1;
                      const isEdited = fcData.editRanges?.some(r => lineNum >= r.startLine && lineNum <= r.endLine);
                      return (
                        <div key={i} className={`tooltip-preview-line ${isEdited ? 'tooltip-line-edited' : ''}`}>
                          <span className="tooltip-line-num">{lineNum}</span>
                          <span className="tooltip-line-code">{line || ' '}</span>
                          {isEdited && <span className="tooltip-line-bar" style={{ background: sessionColor }} />}
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <div className="node-tooltip-preview-status">Binary or unsupported file</div>
                )
              ) : (
                <div className="node-tooltip-preview-status node-tooltip-loading">Loading preview...</div>
              )}
            </div>

            {/* Right panel: session activity history (merged JSONL + live, newest first) */}
            {hasHistory && (
              <div className="node-tooltip-history-panel">
                <div className="node-tooltip-history-title">Activity</div>
                {historyEntries.map((entry, i) => {
                  const sess = sessions.get(entry.sessionId);
                  const c = sess?.color || workerColorMap.current?.get(entry.sessionId) || '#60a5fa';
                  const name = sess?.firstPrompt?.split(/[.\n]/)[0]?.slice(0, 25) || `Claude (${entry.sessionId.slice(0, 8)})`;
                  return (
                    <div key={i} className="node-tooltip-session-row">
                      <span className="node-tooltip-session-dot" style={{ color: c }}>{'\u25cf'}</span>
                      <span className="node-tooltip-session-name">{name}</span>
                      <span className="node-tooltip-session-action">{actionLabels[entry.action] || entry.action}</span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        );
      })()}

      {selectedNode && (
        <div className="node-detail-panel">
          <div className="node-detail-header">
            <span className="node-detail-icon" style={{ color: getNodeColor(selectedNode) }}>{'\u25cf'}</span>
            <span className="node-detail-name">{selectedNode.name}</span>
            <button className="node-detail-close" onClick={() => setSelectedNode(null)}>{'\u00d7'}</button>
          </div>
          <div className="node-detail-body">
            <div className="node-detail-row">
              <span className="node-detail-label">Path</span>
              <span className="node-detail-value">{selectedNode.path || selectedNode.id}</span>
            </div>
            <div className="node-detail-row">
              <span className="node-detail-label">Type</span>
              <span className="node-detail-value">{selectedNode.type || 'unknown'}</span>
            </div>
            <div className="node-detail-row">
              <span className="node-detail-label">Size</span>
              <span className="node-detail-value">{selectedNode.size ? `${(selectedNode.size / 1024).toFixed(1)} KB` : '\u2014'}</span>
            </div>
            {(() => {
              const activity = activeNodes.current?.get(selectedNode.id);
              if (!activity) return null;
              return (
                <div className="node-detail-row">
                  <span className="node-detail-label">Worker</span>
                  <span className="node-detail-value" style={{ color: activity.color }}>
                    {activity.taskName || activity.taskId} — {activity.action}
                  </span>
                </div>
              );
            })()}
          </div>
        </div>
      )}

      {contextMenu && (
        <div className="node-context-menu" style={{
          position: 'absolute',
          left: contextMenu.x,
          top: contextMenu.y,
          zIndex: 200,
        }} onClick={(e) => e.stopPropagation()}>
          <button className="context-menu-item" onClick={() => {
            openFile(contextMenu.node.id);
            setContextMenu(null);
          }}>Open File</button>
          <button className="context-menu-item" onClick={() => {
            navigator.clipboard.writeText(contextMenu.node.id);
            setContextMenu(null);
          }}>Copy Path</button>
          <button className="context-menu-item" onClick={() => {
            navigator.clipboard.writeText(contextMenu.node.dir || '');
            setContextMenu(null);
          }}>Copy Directory</button>
          <button className="context-menu-item" onClick={() => {
            navigator.clipboard.writeText(contextMenu.node.name);
            setContextMenu(null);
          }}>Copy Filename</button>
        </div>
      )}

      {/* Lasso selection rectangle overlay */}
      {lassoRect && (() => {
        const st = stateRef.current;
        const world = st.world;
        if (!world) return null;
        // Convert world coordinates to screen coordinates
        const p1 = world.toGlobal({ x: lassoRect.x1, y: lassoRect.y1 });
        const p2 = world.toGlobal({ x: lassoRect.x2, y: lassoRect.y2 });
        const left = Math.min(p1.x, p2.x);
        const top = Math.min(p1.y, p2.y);
        const width = Math.abs(p2.x - p1.x);
        const height = Math.abs(p2.y - p1.y);
        return (
          <div className="lasso-rect" style={{
            position: 'absolute',
            left, top, width, height,
            background: 'rgba(59, 130, 246, 0.15)',
            border: '1px solid rgba(59, 130, 246, 0.5)',
            borderRadius: 2,
            pointerEvents: 'none',
            zIndex: 90,
          }} />
        );
      })()}

      {/* Lasso context menu */}
      {lassoMenu && (
        <div className="node-context-menu lasso-context-menu" style={{
          position: 'absolute',
          left: lassoMenu.x,
          top: lassoMenu.y,
          zIndex: 200,
        }} onClick={(e) => e.stopPropagation()}>
          <div className="lasso-menu-header">
            {lassoMenu.nodes.length} file{lassoMenu.nodes.length > 1 ? 's' : ''} selected
          </div>
          <button className="context-menu-item" onClick={() => {
            navigator.clipboard.writeText(lassoMenu.nodes.join('\n'));
            setLassoMenu(null);
            setLassoSelected(new Set());
          }}>Copy Paths</button>
          <button className="context-menu-item" onClick={() => {
            const ctx = lassoMenu.nodes.map(p => `@${p}`).join('\n');
            navigator.clipboard.writeText(ctx);
            setLassoMenu(null);
            setLassoSelected(new Set());
          }}>Copy as Context</button>
          <button className="context-menu-item" onClick={() => {
            for (const path of lassoMenu.nodes) {
              openFile(path);
            }
            setLassoMenu(null);
            setLassoSelected(new Set());
          }}>Open All</button>
          <button className="context-menu-item" onClick={() => {
            setLassoMenu(null);
            setLassoSelected(new Set());
          }}>Cancel</button>
        </div>
      )}
    </div>
  );
}

