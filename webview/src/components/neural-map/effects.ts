/**
 * effects.ts — Per-frame visual updates: node glow/rings, ripples, particles, trails.
 * Contains updateFrame() which orchestrates all per-frame rendering.
 * Extracted from NeuralMap.tsx for modularity.
 */

import {
  isDarkTheme, ACTION_COLORS,
  cssColorToHex, getNodeColor, organicBreathe, simpleHash,
} from './colors';
import { useGraph } from '../../stores/useGraph';
import { updateClusterBoundaries, updateClusterLabels } from './clusters';

let _cleanupCounter = 0;

// ── Main per-frame update ──

export function updateFrame(st: any) {
  if (!st.world || !st.app || !st.nodes.length || st.destroyed) return;
  const now = Date.now();
  const scale = st.world.scale.x;
  const storeState = st._storeSnapshot || useGraph.getState();
  const focusedSet: Set<string> | undefined = storeState.focusedSessions;
  const hasFocusedSessions = focusedSet && focusedSet.size > 0;
  const hiddenSet: Set<string> | undefined = storeState.hiddenSessions;
  const showDirEdges = st.importEdgeCount === 0;
  const activeMap = st._activeNodesRef?.current;
  const dirGroupMap = st._dirGroupsRef?.current || {};
  const rippleList = st._ripplesRef?.current || [];
  const particleList = st._travelingParticlesRef?.current || [];
  const hId = st._hoveredRef?.current;

  // Batch cleanup of expired activeNodes every ~2 seconds
  if (activeMap && ++_cleanupCounter >= 120) {
    _cleanupCounter = 0;
    for (const [nodeId, act] of activeMap) {
      const idleTime = (now - (act.lastSeenAt || act.timestamp)) / 1000;
      if (idleTime > 60) activeMap.delete(nodeId);
    }
  }

  // ── Update node positions + visuals (Hot/Cold split) ──
  updateNodeVisuals(st, now, scale, storeState, activeMap, hId, hasFocusedSessions, focusedSet, hiddenSet);

  // ── Cluster boundaries + labels ──
  updateClusterBoundaries(st, scale, storeState, hId, dirGroupMap);
  updateClusterLabels(st, scale, hId, dirGroupMap);

  // ── Effects: ripples + traveling particles ──
  updateRipplesAndParticles(st, now, scale, rippleList, particleList);

  // ── Worker trail lines ──
  updateTrails(st, now, scale, storeState, hasFocusedSessions, focusedSet, hiddenSet);
}

// ── Node visuals: glow, rings, breathing, heat ──

function updateNodeVisuals(
  st: any, now: number, scale: number, storeState: any,
  activeMap: any, hId: string | null,
  hasFocusedSessions: boolean, focusedSet: Set<string> | undefined,
  hiddenSet?: Set<string>
) {
  const _coldThrottle = (st._frameCount = (st._frameCount || 0) + 1) % 6 === 0;

  // Viewport bounds for culling
  const vpPad = 100;
  const vpLeft = -st.world.position.x / scale - vpPad;
  const vpTop = -st.world.position.y / scale - vpPad;
  const vpRight = vpLeft + st.width / scale + vpPad * 2;
  const vpBottom = vpTop + st.height / scale + vpPad * 2;

  // Pre-build breatheMap: Map<nodeId, {color, isThinking, period}> — O(sessions) once
  const breatheMap = new Map<string, { color: string; isThinking: boolean; period: number }>();
  const replaySessionId = storeState.replayState?.active ? storeState.replayState.sessionId : null;
  {
    const wlf = st._workerLastFileRef?.current;
    const wcm = st._workerColorMapRef?.current;
    if (wlf && wcm) {
      const sessionsMap = storeState.sessions;
      const heartbeats = storeState.workerHeartbeat || {};
      const thinkingWorkers = storeState.thinkingWorkers || {};
      // Session-based breathing
      if (sessionsMap?.size > 0) {
        for (const [sId, session] of sessionsMap) {
          if (!(session as any).isActive) continue;
          if (hiddenSet?.has(sId)) continue; // skip hidden sessions
          if (sId === replaySessionId) continue; // skip replaying session — replay engine handles its own effects
          const lastHB = heartbeats[sId] || 0;
          const isAlive = (now - lastHB) < 8000;
          const isThinking = !!thinkingWorkers[sId];
          if (!isAlive && !isThinking) continue;
          const nodeId = wlf.get(sId);
          if (nodeId && !breatheMap.has(nodeId)) {
            breatheMap.set(nodeId, {
              color: wcm.get(sId) || (session as any).color || '#60a5fa',
              isThinking,
              period: isThinking ? 1200 : 2000,
            });
          }
        }
      }
      // Task-based breathing (legacy)
      const taskStore = storeState.tasks || {};
      for (const [wId, task] of Object.entries(taskStore)) {
        if ((task as any).state !== 'running') continue;
        const lastHB = heartbeats[wId] || 0;
        const isAlive = (now - lastHB) < 5000;
        const isThinking = !!thinkingWorkers[wId];
        if (!isAlive && !isThinking) continue;
        // Assign root node for workers without a last-file
        if (!wlf.has(wId) && st.nodeSprites && st.nodeSprites.size > 0) {
          let rootNode: string | null = null;
          for (const [nid, sp] of st.nodeSprites) {
            if (!sp.node.dir || sp.node.dir === '_root' || !sp.node.dir.includes('/')) { rootNode = nid; break; }
          }
          if (!rootNode) rootNode = st.nodeSprites.keys().next().value;
          if (rootNode) wlf.set(wId, rootNode);
        }
        const nodeId = wlf.get(wId);
        if (nodeId && !breatheMap.has(nodeId)) {
          breatheMap.set(nodeId, {
            color: wcm.get(wId) || '#60a5fa',
            isThinking,
            period: isThinking ? 1200 : 2000,
          });
        }
      }
    }
  }

  for (const [id, sprite] of st.nodeSprites) {
    const node = sprite.node;
    if (node.x == null || node.y == null) continue;

    let activity = activeMap?.get(node.id);
    // Skip activity overlay for hidden sessions
    if (activity && hiddenSet?.size) {
      const sid = activity.sessionId || (activity.taskId?.includes(':') ? activity.taskId.split(':')[0] : activity.taskId);
      if (sid && hiddenSet.has(sid)) activity = undefined;
    }
    const isHot = !!activity || sprite.glow.alpha > 0.01 || sprite._fadeIn || sprite._fadeOut || node.id === hId || sprite._lassoHighlight;

    sprite.container.position.set(node.x, node.y);

    if (!isHot) {
      const inViewport = node.x >= vpLeft && node.x <= vpRight && node.y >= vpTop && node.y <= vpBottom;
      if (!inViewport) continue;
    }

    if (!isHot && !_coldThrottle) continue;

    let glowIntensity = 0;
    if (!sprite._cachedColor) sprite._cachedColor = getNodeColor(node);
    let glowColor = sprite._cachedColor;
    let isCommitted = false;
    let rivalSeverity: string | null = null;

    if (activity) {
      const idle = (now - (activity.lastSeenAt || activity.timestamp)) / 1000;
      const wcm = st._workerColorMapRef?.current;
      const sid = activity.sessionId || (activity.taskId?.includes(':') ? activity.taskId.split(':')[0] : activity.taskId);
      const liveTeamColor = wcm ? (wcm.get(activity.taskId) || wcm.get(sid)) : null;
      const workerColor = liveTeamColor || activity.color || '#60a5fa';
      const SYSTEM_ACTIONS: Record<string, boolean> = { 'rival-review': true, 'commit': true };
      const actColor = SYSTEM_ACTIONS[activity.action]
        ? (ACTION_COLORS[activity.action] || workerColor)
        : workerColor;
      const isScanAction = activity.action === 'glob' || activity.action === 'grep';
      const holdDuration = isScanAction ? 3 : 3;
      const fadeDuration = isScanAction ? 8 : 12;
      const residualDuration = isScanAction ? 20 : 60;

      if (idle < holdDuration) {
        glowIntensity = activity.intensity;
        glowColor = actColor;
      } else if (idle < holdDuration + fadeDuration) {
        glowIntensity = Math.max(0.03, activity.intensity * (1 - (idle - holdDuration) / fadeDuration));
        glowColor = actColor;
      } else if (idle < residualDuration) {
        glowIntensity = 0.03 * (1 - (idle - holdDuration - fadeDuration) / (residualDuration - holdDuration - fadeDuration));
        glowColor = actColor;
      } else {
        activeMap.delete(node.id);
      }
      if (glowIntensity > 0 && hasFocusedSessions) {
        const _sid = activity.sessionId || (activity.taskId?.includes(':') ? activity.taskId.split(':')[0] : activity.taskId);
        const belongsToFocused = focusedSet!.has(_sid) || focusedSet!.has(activity.taskId);
        if (!belongsToFocused) glowIntensity *= 0.15;
      }
      if (activity.action === 'commit') isCommitted = true;
      if (activity.rivalSeverity) rivalSeverity = activity.rivalSeverity;
    }

    // Continuous activity breathing (O(1) lookup via breatheMap)
    if (glowIntensity <= 0.1) {
      const breatheInfo = breatheMap.get(node.id);
      if (breatheInfo) {
        const nodePhase = simpleHash(node.id);
        const raw = organicBreathe(now, breatheInfo.period, nodePhase);
        const min = breatheInfo.isThinking ? 0.35 : 0.25;
        const max = breatheInfo.isThinking ? 0.85 : 0.65;
        glowIntensity = min + raw * (max - min);
        glowColor = breatheInfo.color;
      }
    }

    // Glow effect
    if (glowIntensity > 0) {
      sprite.glow.visible = true;
      sprite.glow.tint = cssColorToHex(glowColor);

      const isMutation = activity && (activity.action === 'edit' || activity.action === 'write');
      const isPersisted = activity && activity.action === 'persisted';
      const isRead = activity && activity.action === 'read';
      const isScanGlow = activity && (activity.action === 'glob' || activity.action === 'grep');

      const editHeat = activity?.editHeat || 0;
      const heatStage = editHeat < 3 ? 0 : editHeat < 6 ? 1 : 2;
      const heatBonus = heatStage * 8;
      const heatAlpha = heatStage * 0.08;

      let alphaMultiplier: number, sizeBonus: number, nodePulse: number;
      const nHash = simpleHash(node.id);
      if (isMutation || isPersisted) {
        const pulse = organicBreathe(now, heatStage >= 2 ? 500 : 800, nHash);
        alphaMultiplier = 0.5 + pulse * 0.25 + heatAlpha;
        sizeBonus = 30 + heatBonus;
        nodePulse = 1.0 + pulse * (0.3 + heatStage * 0.1);
      } else if (isRead || isScanGlow) {
        alphaMultiplier = 0.45;
        sizeBonus = 15;
        nodePulse = 1.0;
      } else {
        alphaMultiplier = 0.35;
        sizeBonus = 8;
        nodePulse = 1.0;
      }

      const targetAlphaGlow = glowIntensity * alphaMultiplier;
      let targetGlowScale = (sprite.nodeR * 3 + sizeBonus + glowIntensity * 20) / (st.sharedTextures?.texSize || 64);
      const minScreenPx = 10;
      const minWorldScale = minScreenPx / ((st.sharedTextures?.texSize || 64) * scale);
      targetGlowScale = Math.max(targetGlowScale, minWorldScale);
      const glowLerp = 0.1;
      sprite.glow.alpha += (targetAlphaGlow - sprite.glow.alpha) * glowLerp;
      const curGS = sprite.glow.scale.x;
      sprite.glow.scale.set(curGS + (targetGlowScale - curGS) * glowLerp);
      const currentDotScale = Math.max(0.5, Math.min(1.0, (scale - 0.3) / 0.4));
      const targetCircleScale = currentDotScale * sprite._baseScale * nodePulse;
      const curCS = sprite.circle.scale.x;
      sprite.circle.scale.set(curCS + (targetCircleScale - curCS) * glowLerp);
    } else if (sprite._lassoHighlight) {
      // Lasso selection glow — immediate, no lerp
      sprite.glow.visible = true;
      sprite.glow.tint = 0x3b82f6;
      sprite.glow.alpha = 0.55;
      const lassoScale = (sprite.nodeR * 2.8) / (st.sharedTextures?.texSize || 64);
      sprite.glow.scale.set(lassoScale);
    } else {
      if (sprite.glow.alpha > 0.01) {
        sprite.glow.alpha *= 0.9;
        sprite.glow.scale.set(sprite.glow.scale.x * 0.95);
      } else {
        sprite.glow.visible = false;
        sprite.glow.alpha = 0;
      }
    }
    if (!sprite._tintSet) {
      sprite.circle.tint = cssColorToHex(sprite._cachedColor || getNodeColor(node));
      sprite._tintSet = true;
    }

    // Session/team ownership ring
    {
      const wcm = st._workerColorMapRef?.current;
      const conflict = storeState.scopeConflicts?.[node.id];
      let teamColors: string[] = [];
      if (activity && activity.taskId && wcm) {
        const sessionId = activity.taskId.includes(':') ? activity.taskId.split(':')[0] : activity.taskId;
        const c = wcm.get(activity.taskId) || wcm.get(sessionId);
        if (c) teamColors.push(c);
      }
      if (conflict && conflict.workers?.length >= 2 && wcm) {
        teamColors = conflict.workers.map((wId: string) => wcm.get(wId) || '#60a5fa');
      }
      if (teamColors.length > 0 && glowIntensity > 0.05) {
        sprite.teamRing.visible = true;
        const ringScale = (sprite.nodeR * 2 + 8) / (st.sharedTextures?.texSize || 64);
        sprite.teamRing.scale.set(ringScale);
        if (teamColors.length >= 2) {
          const phase = Math.floor(now / 400) % teamColors.length;
          sprite.teamRing.tint = cssColorToHex(teamColors[phase]);
          sprite.teamRing.alpha = 0.5 + organicBreathe(now, 600, simpleHash(node.id)) * 0.35;
        } else {
          sprite.teamRing.tint = cssColorToHex(teamColors[0]);
          sprite.teamRing.alpha = Math.min(0.7, glowIntensity * 0.8);
        }
      } else {
        if (sprite.teamRing.alpha > 0.01) {
          sprite.teamRing.alpha *= 0.92;
        } else {
          sprite.teamRing.visible = false;
        }
      }
    }

    // Rival warning ring
    if (rivalSeverity) {
      sprite.rivalRing.visible = true;
      const pulsePhase = organicBreathe(now, 800, simpleHash(node.id));
      const rivalColor = rivalSeverity === 'critical' ? 0xef4444
        : rivalSeverity === 'major' ? 0xf59e0b : 0xfbbf24;
      sprite.rivalRing.tint = rivalColor;
      sprite.rivalRing.alpha = pulsePhase * 0.7;
      const rivalScale = (sprite.nodeR * 2 + 12 + pulsePhase * 6) / (st.sharedTextures?.texSize || 64);
      sprite.rivalRing.scale.set(rivalScale);
    } else {
      sprite.rivalRing.visible = false;
    }

    sprite.commitRing.visible = isCommitted;

    // Activity detail text (high zoom)
    if (scale > 2.0 && activity && glowIntensity > 0.1) {
      const actionLabels: Record<string, string> = {
        read: 'reading', edit: 'editing', write: 'writing',
        glob: 'scanning', grep: 'searching', persisted: 'saved', commit: 'committed',
      };
      if (sprite.activityLabel) {
        sprite.activityLabel.text = `${activity.taskName || ''} — ${actionLabels[activity.action] || activity.action}`;
        sprite.activityLabel.style.fill = glowColor;
        sprite.activityLabel.visible = true;
      }
    } else if (sprite.activityLabel) {
      sprite.activityLabel.visible = false;
    }

    // Hovered node enlargement
    const isHovered = node.id === hId;
    const hoverScale = isHovered ? 1.2 : 1.0;
    const currentDotScale = Math.max(0.5, Math.min(1.0, (scale - 0.3) / 0.4));
    sprite.circle.scale.set(currentDotScale * sprite._baseScale * hoverScale);

    // Heat shake
    const _heat = activity?.editHeat || 0;
    const _heatStage = _heat < 3 ? 0 : _heat < 6 ? 1 : 2;
    if (_heatStage >= 2 && glowIntensity > 0.1) {
      const shakeAmp = 0.8;
      const _nHash = simpleHash(node.id);
      const shakeX = Math.sin(now * 0.03 + _nHash * 100) * shakeAmp;
      const shakeY = Math.cos(now * 0.037 + _nHash * 77) * shakeAmp;
      sprite.container.position.set(node.x + shakeX, node.y + shakeY);
    }

    // Session focus dimming is managed exclusively by interactions.ts updateHoverState().
    // DO NOT touch container.alpha here — any modification creates a competing lerp
    // that causes visible flicker (two functions fighting over the same property).
  }
}

// ── Ripples + traveling particles via Sprite pool ──

function updateRipplesAndParticles(st: any, now: number, scale: number, rippleList: any[], particleList: any[]) {
  if (!st.effectPool || st.effectPool.length === 0) return;

  for (const s of st.effectPool) s.visible = false;
  let poolIdx = 0;
  const texSize = st.sharedTextures?.texSize || 64;

  // Ripples
  for (const ripple of rippleList) {
    const nodeSprite = st.nodeSprites.get(ripple.nodeId);
    if (!nodeSprite || nodeSprite.node.x == null) continue;
    const age = (now - ripple.startTime) / 1000;
    if (age >= 1.5) continue;
    const t = Math.min(age, 1.0);
    const radius = nodeSprite.nodeR + ripple.maxRadius * t;
    const alpha = (1.0 - t) * 0.47;
    if (poolIdx >= st.effectPool.length) break;
    const s = st.effectPool[poolIdx++];
    s.visible = true;
    s.position.set(nodeSprite.node.x, nodeSprite.node.y);
    s.scale.set(radius * 2 / texSize);
    s.tint = cssColorToHex(ripple.color);
    s.alpha = alpha * 0.5;
  }

  // Traveling particles — reuse _nodeById cache from links.ts
  const nodeById: Map<string, any> = st._nodeById || new Map();
  if (nodeById.size === 0) {
    for (const n of st.nodes) nodeById.set(n.id, n);
    st._nodeById = nodeById;
  }
  for (const p of particleList) {
    const age = (now - p.startTime) / p.duration;
    if (age > 1) continue;
    const fromNode = nodeById.get(p.fromId), toNode = nodeById.get(p.toId);
    if (!fromNode || !toNode || fromNode.x == null || toNode.x == null) continue;

    const px = fromNode.x + (toNode.x - fromNode.x) * age;
    const py = fromNode.y + (toNode.y - fromNode.y) * age;
    if (poolIdx >= st.effectPool.length) break;
    const s = st.effectPool[poolIdx++];
    s.visible = true;
    s.position.set(px, py);
    s.scale.set(6 / texSize / scale);
    s.tint = cssColorToHex(p.color);
    s.alpha = 1.0;

    for (let ti = 1; ti < 5; ti++) {
      const trailAge = age - ti * 0.03;
      if (trailAge < 0) break;
      if (poolIdx >= st.effectPool.length) break;
      const ts = st.effectPool[poolIdx++];
      ts.visible = true;
      const tx = fromNode.x + (toNode.x - fromNode.x) * trailAge;
      const ty = fromNode.y + (toNode.y - fromNode.y) * trailAge;
      ts.position.set(tx, ty);
      ts.scale.set((5 - ti * 0.8) / texSize / scale);
      ts.tint = cssColorToHex(p.color);
      ts.alpha = (1 - ti / 5) * 0.7;
    }
  }

  // Cleanup expired
  if (st._ripplesRef?.current) {
    let r = st._ripplesRef.current.filter((r: any) => (now - r.startTime) < 1500);
    if (r.length > 20) r = r.slice(-20);
    st._ripplesRef.current = r;
  }
  if (st._travelingParticlesRef?.current) {
    let p = st._travelingParticlesRef.current.filter((p: any) => (now - p.startTime) / p.duration <= 1);
    if (p.length > 10) p = p.slice(-10);
    st._travelingParticlesRef.current = p;
  }
}

// ── Worker trail lines ──

// Trail particle state: persists across frames, keyed by taskId
const _trailParticleState: Map<string, { t: number[] }> = new Map();

function updateTrails(
  st: any, now: number, scale: number, storeState: any,
  hasFocusedSessions: boolean, focusedSet: Set<string> | undefined,
  hiddenSet?: Set<string>
) {
  if (!st.trailGfx || !st._workerTrailsRef?.current) return;
  st.trailGfx.clear();
  const trails = st._workerTrailsRef.current;
  const wcm = st._workerColorMapRef?.current;
  const tasks = storeState.tasks || {};
  const heartbeats = storeState.workerHeartbeat || {};
  const focTeamId = storeState.focusedTeam;
  const avgNodeRadius = st._avgNodeRadius || 8;
  const texSize = st.sharedTextures?.texSize || 64;

  // Reserve the back portion of effectPool for trail particles (indices 60-79)
  const TRAIL_POOL_START = 60;
  let trailPoolIdx = TRAIL_POOL_START;
  const poolLen = st.effectPool?.length || 0;

  // dt for particle advancement (~16ms at 60fps)
  const dt = 1 / 60;

  for (const [taskId, trail] of trails) {
    const entries = trail as any[];
    if (entries.length < 2) continue;
    const taskState = tasks[taskId]?.state;
    if (taskState === 'completed') continue;

    const sessionId = taskId.includes(':') ? taskId.split(':')[0] : taskId;
    if (hiddenSet?.has(sessionId)) continue; // skip hidden sessions
    const colorStr = wcm?.get(taskId) || wcm?.get(sessionId) || '#60a5fa';
    const color = cssColorToHex(colorStr);
    const segCount = entries.length - 1;

    const lastHB = heartbeats[taskId] || 0;
    const sessionInfo = storeState.sessions?.get?.(sessionId);
    const isAlive = (now - lastHB) < 5000 || taskState === 'running' || sessionInfo?.isActive;
    let isFocusedTeam = !focTeamId && !hasFocusedSessions;
    if (hasFocusedSessions) {
      isFocusedTeam = focusedSet!.has(sessionId);
    } else if (focTeamId) {
      const focTeam = storeState.teams?.[focTeamId];
      isFocusedTeam = focTeam?.workers?.includes(taskId) || false;
    }
    const focusMult = isFocusedTeam ? 1.0 : 0.03;

    // ── Collect resolved points for this trail ──
    const pts: { x: number; y: number; alpha: number; addedAt: number }[] = [];
    for (let i = 0; i <= segCount; i++) {
      const entry = entries[i];
      const nodeId = entry.nodeId || entry;
      const sprite = st.nodeSprites.get(nodeId);
      if (!sprite) continue;
      const n = sprite.node;
      if (n.x == null) continue;

      // Time-based alpha decay (item 2)
      const addedAt = entry.addedAt || 0;
      const segAge = (now - addedAt) / 1000;
      const timeFade = Math.max(0, 1 - segAge / 30);
      const indexRecency = (i + 1) / (segCount + 1);
      const recency = Math.max(timeFade, indexRecency) * timeFade;

      pts.push({ x: n.x, y: n.y, alpha: recency, addedAt });
    }
    if (pts.length < 2) continue;

    // ── Draw Bezier curve in alpha-banded segments (items 1, 2, 3) ──
    // Split into N bands for alpha variation along the path
    const BANDS = Math.min(4, pts.length - 1);
    const bandSize = (pts.length - 1) / BANDS;

    for (let b = 0; b < BANDS; b++) {
      const bStart = Math.floor(b * bandSize);
      const bEnd = Math.min(Math.floor((b + 1) * bandSize), pts.length - 1);
      if (bStart >= bEnd) continue;

      // Average alpha for this band
      let alphaSum = 0;
      for (let j = bStart; j <= bEnd; j++) alphaSum += pts[j].alpha;
      const avgAlpha = alphaSum / (bEnd - bStart + 1);

      const segHash = simpleHash(taskId + b);
      const breathe = isAlive ? organicBreathe(now, 2500, segHash) * 0.15 : 0;
      const baseAlpha = 0.15 + avgAlpha * 0.55;
      const alpha = Math.max(0.05, (baseAlpha + breathe) * focusMult);

      // Draw progress for newest segment in band
      const newestEntry = pts[bEnd];
      const drawProgress = Math.min(1.0, (now - (newestEntry.addedAt || 0)) / 400);
      if (drawProgress <= 0) continue;

      // Width: node-proportional + zoom-adaptive (item 1)
      const rawWidth = 1.5 + avgAlpha * 2.0;
      const scaledWidth = rawWidth / Math.max(scale, 0.15);
      const coreWidth = Math.min(scaledWidth, avgNodeRadius * 0.35 / Math.max(scale, 0.15));
      const glowMaxWidth = avgNodeRadius * 0.85 / Math.max(scale, 0.15);
      const glowWidth = Math.min(coreWidth * 2.5, glowMaxWidth);

      // Build sub-path points for this band
      const subPts = [];
      for (let j = bStart; j <= bEnd; j++) subPts.push(pts[j]);
      // Apply drawProgress to the last point
      if (drawProgress < 1 && subPts.length >= 2) {
        const last = subPts[subPts.length - 1];
        const prev = subPts[subPts.length - 2];
        subPts[subPts.length - 1] = {
          ...last,
          x: prev.x + (last.x - prev.x) * drawProgress,
          y: prev.y + (last.y - prev.y) * drawProgress,
        };
      }

      // Catmull-Rom → Cubic Bezier: curve passes through every node position
      // 2-pass: glow then core
      for (let pass = 0; pass < 2; pass++) {
        const w = pass === 0 ? glowWidth : coreWidth;
        const a = pass === 0 ? alpha * 0.2 : alpha;

        if (subPts.length === 2) {
          // Simple line for 2 points
          st.trailGfx.moveTo(subPts[0].x, subPts[0].y);
          st.trailGfx.lineTo(subPts[1].x, subPts[1].y);
        } else {
          // Catmull-Rom to Cubic Bezier conversion
          // For segment (P[i], P[i+1]), control points are:
          //   CP1 = P[i]   + (P[i+1] - P[i-1]) / 6
          //   CP2 = P[i+1] - (P[i+2] - P[i])   / 6
          // Ghost points: P[-1] = P[0], P[n] = P[n-1]
          st.trailGfx.moveTo(subPts[0].x, subPts[0].y);
          for (let j = 0; j < subPts.length - 1; j++) {
            const p0 = j > 0 ? subPts[j - 1] : subPts[0]; // ghost P[-1]
            const p1 = subPts[j];
            const p2 = subPts[j + 1];
            const p3 = j + 2 < subPts.length ? subPts[j + 2] : subPts[subPts.length - 1]; // ghost P[n]
            const cp1x = p1.x + (p2.x - p0.x) / 6;
            const cp1y = p1.y + (p2.y - p0.y) / 6;
            const cp2x = p2.x - (p3.x - p1.x) / 6;
            const cp2y = p2.y - (p3.y - p1.y) / 6;
            st.trailGfx.bezierCurveTo(cp1x, cp1y, cp2x, cp2y, p2.x, p2.y);
          }
        }
        st.trailGfx.stroke({ width: w, color, alpha: a });
      }
    }

    // ── Head arrow (item 5) ──
    if (pts.length >= 2 && isFocusedTeam) {
      const tail = pts[pts.length - 2];
      const head = pts[pts.length - 1];
      const dx = head.x - tail.x;
      const dy = head.y - tail.y;
      const dist = Math.sqrt(dx * dx + dy * dy);
      if (dist > 1) {
        const angle = Math.atan2(dy, dx);
        const headSpriteRef = st.nodeSprites.get(
          (entries[entries.length - 1].nodeId || entries[entries.length - 1])
        );
        const headR = headSpriteRef?.nodeR || avgNodeRadius;
        const arrowSize = Math.max(3, headR * 0.6) / Math.max(scale, 0.15);
        // Position arrow just outside the head node radius
        const offset = (headR + 2) / Math.max(scale, 0.15);
        const arrowX = head.x - Math.cos(angle) * offset;
        const arrowY = head.y - Math.sin(angle) * offset;

        st.trailGfx.poly([
          arrowX + Math.cos(angle) * arrowSize,
          arrowY + Math.sin(angle) * arrowSize,
          arrowX + Math.cos(angle + 2.4) * arrowSize * 0.6,
          arrowY + Math.sin(angle + 2.4) * arrowSize * 0.6,
          arrowX + Math.cos(angle - 2.4) * arrowSize * 0.6,
          arrowY + Math.sin(angle - 2.4) * arrowSize * 0.6,
        ]);
        st.trailGfx.fill({ color, alpha: focusMult * 0.5 });
      }
    }

    // ── Trail particles flowing along the path (item 4) ──
    // Idle detection: particles slow down and hide when no recent heartbeat
    const idleTime = (now - lastHB) / 1000;
    const idleFactor = idleTime < 3 ? 1.0 : idleTime < 10 ? Math.max(0, 1 - (idleTime - 3) / 7) : 0;

    if (st.effectPool && pts.length >= 2 && isFocusedTeam && isAlive && idleFactor > 0) {
      const PARTICLES_PER_TRAIL = 2;
      // Init or retrieve particle t-values for this trail
      let pState = _trailParticleState.get(taskId);
      if (!pState || pState.t.length !== PARTICLES_PER_TRAIL) {
        pState = { t: [] };
        for (let p = 0; p < PARTICLES_PER_TRAIL; p++) {
          pState.t.push(p / PARTICLES_PER_TRAIL); // evenly spaced
        }
        _trailParticleState.set(taskId, pState);
      }

      // Precompute cumulative path lengths
      const cumLen = [0];
      for (let j = 1; j < pts.length; j++) {
        const pdx = pts[j].x - pts[j - 1].x;
        const pdy = pts[j].y - pts[j - 1].y;
        cumLen.push(cumLen[j - 1] + Math.sqrt(pdx * pdx + pdy * pdy));
      }
      const totalLen = cumLen[pts.length - 1];
      if (totalLen > 1) {
        for (let p = 0; p < PARTICLES_PER_TRAIL; p++) {
          // Advance t: base speed 0.12/sec, scaled by idleFactor
          pState.t[p] += 0.12 * idleFactor * dt;
          if (pState.t[p] > 1) pState.t[p] -= 1;
          const t = pState.t[p];
          const targetDist = t * totalLen;

          // Find segment
          let segIdx = 0;
          for (let j = 1; j < pts.length; j++) {
            if (cumLen[j] >= targetDist) { segIdx = j - 1; break; }
            if (j === pts.length - 1) segIdx = j - 1;
          }
          const segLen = cumLen[segIdx + 1] - cumLen[segIdx];
          const localT = segLen > 0 ? (targetDist - cumLen[segIdx]) / segLen : 0;
          const px = pts[segIdx].x + (pts[segIdx + 1].x - pts[segIdx].x) * localT;
          const py = pts[segIdx].y + (pts[segIdx + 1].y - pts[segIdx].y) * localT;

          if (trailPoolIdx >= poolLen) break;
          const s = st.effectPool[trailPoolIdx++];
          s.visible = true;
          // Use glow texture for soft light orb effect
          if (st.sharedTextures?.glowTexture) {
            s.texture = st.sharedTextures.glowTexture;
          }
          s.position.set(px, py);
          const particleSize = Math.max(2, avgNodeRadius * 0.35);
          s.scale.set(particleSize * 2 / texSize / Math.max(scale, 0.15));
          s.tint = color;
          s.alpha = 0.5 * focusMult * idleFactor;
        }
      }
    }

    // Head node glow marker
    const headEntry = entries[entries.length - 1];
    const headNodeId = headEntry?.nodeId || headEntry;
    const headSprite = st.nodeSprites.get(headNodeId);
    if (headSprite && isAlive && isFocusedTeam && headSprite.glow) {
      headSprite.glow.visible = true;
      headSprite.glow.tint = color;
      headSprite.glow.alpha = Math.max(headSprite.glow.alpha, 0.4);
      const headGlowScale = (headSprite.nodeR * 3 + 25) / texSize;
      headSprite.glow.scale.set(headGlowScale);
    }
  }

  // Clean up particle state for trails that no longer exist
  for (const key of _trailParticleState.keys()) {
    if (!trails.has(key)) _trailParticleState.delete(key);
  }
}
