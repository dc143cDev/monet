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
  updateNodeVisuals(st, now, scale, storeState, activeMap, hId, hasFocusedSessions, focusedSet);

  // ── Cluster boundaries + labels ──
  updateClusterBoundaries(st, scale, storeState, hId, dirGroupMap);
  updateClusterLabels(st, scale, hId, dirGroupMap);

  // ── Effects: ripples + traveling particles ──
  updateRipplesAndParticles(st, now, scale, rippleList, particleList);

  // ── Worker trail lines ──
  updateTrails(st, now, scale, storeState, hasFocusedSessions, focusedSet);
}

// ── Node visuals: glow, rings, breathing, heat ──

function updateNodeVisuals(
  st: any, now: number, scale: number, storeState: any,
  activeMap: any, hId: string | null,
  hasFocusedSessions: boolean, focusedSet: Set<string> | undefined
) {
  const _coldThrottle = (st._frameCount = (st._frameCount || 0) + 1) % 6 === 0;

  // Viewport bounds for culling
  const vpPad = 100;
  const vpLeft = -st.world.position.x / scale - vpPad;
  const vpTop = -st.world.position.y / scale - vpPad;
  const vpRight = vpLeft + st.width / scale + vpPad * 2;
  const vpBottom = vpTop + st.height / scale + vpPad * 2;

  for (const [id, sprite] of st.nodeSprites) {
    const node = sprite.node;
    if (node.x == null || node.y == null) continue;

    const activity = activeMap?.get(node.id);
    const isHot = !!activity || sprite.glow.alpha > 0.01 || sprite._fadeIn || sprite._fadeOut || node.id === hId;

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

    // Continuous activity breathing
    if (glowIntensity <= 0.1) {
      const wlf = st._workerLastFileRef?.current;
      const wcm = st._workerColorMapRef?.current;
      const heartbeats = storeState.workerHeartbeat || {};
      const thinkingWorkers = storeState.thinkingWorkers || {};
      const taskStore = storeState.tasks || {};
      const sessionsMap = storeState.sessions;

      if (wlf && wcm) {
        if (sessionsMap?.size > 0) {
          for (const [sId, session] of sessionsMap) {
            if (!(session as any).isActive) continue;
            const lastHB = heartbeats[sId] || 0;
            const isAlive = (now - lastHB) < 8000;
            const isThinking = thinkingWorkers[sId];
            if (!isAlive && !isThinking) continue;
            if (wlf.get(sId) === node.id) {
              const nodePhase = simpleHash(node.id);
              const period = isThinking ? 1200 : 2000;
              const raw = organicBreathe(now, period, nodePhase);
              const min = isThinking ? 0.35 : 0.25;
              const max = isThinking ? 0.85 : 0.65;
              glowIntensity = min + raw * (max - min);
              glowColor = wcm.get(sId) || (session as any).color || '#60a5fa';
              break;
            }
          }
        }
        if (glowIntensity <= 0.1) {
          for (const [wId, task] of Object.entries(taskStore)) {
            if ((task as any).state !== 'running') continue;
            const lastHB = heartbeats[wId] || 0;
            const isAlive = (now - lastHB) < 5000;
            const isThinking = thinkingWorkers[wId];
            if (!isAlive && !isThinking) continue;
            if (!wlf.has(wId) && st.nodeSprites && st.nodeSprites.size > 0) {
              let rootNode: string | null = null;
              for (const [nid, sp] of st.nodeSprites) {
                if (!sp.node.dir || sp.node.dir === '_root' || !sp.node.dir.includes('/')) { rootNode = nid; break; }
              }
              if (!rootNode) rootNode = st.nodeSprites.keys().next().value;
              if (rootNode) wlf.set(wId, rootNode);
            }
            if (wlf.get(wId) === node.id) {
              const nodePhase = simpleHash(node.id);
              const period = isThinking ? 1200 : 2000;
              const raw = organicBreathe(now, period, nodePhase);
              const min = isThinking ? 0.35 : 0.25;
              const max = isThinking ? 0.85 : 0.65;
              glowIntensity = min + raw * (max - min);
              glowColor = wcm.get(wId) || '#60a5fa';
              break;
            }
          }
        }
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

    // Session focus dimming
    if (hasFocusedSessions) {
      const actSid = activity?.sessionId || (activity?.taskId?.includes(':') ? activity.taskId.split(':')[0] : activity?.taskId);
      const belongsToFocused = (actSid && focusedSet!.has(actSid)) || (activity?.taskId && focusedSet!.has(activity.taskId));
      const targetAlpha = belongsToFocused ? 1.0 : 0.08;
      sprite.container.alpha += (targetAlpha - sprite.container.alpha) * 0.12;
    } else if (sprite.container.alpha < 0.99) {
      sprite.container.alpha += (1.0 - sprite.container.alpha) * 0.1;
    }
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

  // Traveling particles
  const nodeMap: Record<string, any> = {};
  for (const n of st.nodes) {
    if (n.x != null) nodeMap[n.id] = n;
  }
  for (const p of particleList) {
    const age = (now - p.startTime) / p.duration;
    if (age > 1) continue;
    const fromNode = nodeMap[p.fromId], toNode = nodeMap[p.toId];
    if (!fromNode || !toNode) continue;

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

function updateTrails(
  st: any, now: number, scale: number, storeState: any,
  hasFocusedSessions: boolean, focusedSet: Set<string> | undefined
) {
  if (!st.trailGfx || !st._workerTrailsRef?.current) return;
  st.trailGfx.clear();
  const trails = st._workerTrailsRef.current;
  const wcm = st._workerColorMapRef?.current;
  const tasks = storeState.tasks || {};
  const heartbeats = storeState.workerHeartbeat || {};
  const focTeamId = storeState.focusedTeam;

  for (const [taskId, trail] of trails) {
    if ((trail as any[]).length < 2) continue;
    const taskState = tasks[taskId]?.state;
    if (taskState === 'completed') continue;

    const sessionId = taskId.includes(':') ? taskId.split(':')[0] : taskId;
    const colorStr = wcm?.get(taskId) || wcm?.get(sessionId) || '#60a5fa';
    const color = cssColorToHex(colorStr);
    const segCount = (trail as any[]).length - 1;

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

    for (let i = 0; i < segCount; i++) {
      const fromEntry = (trail as any[])[i], toEntry = (trail as any[])[i + 1];
      const fromId = fromEntry.nodeId || fromEntry;
      const toId = toEntry.nodeId || toEntry;
      const fromSprite = st.nodeSprites.get(fromId);
      const toSprite = st.nodeSprites.get(toId);
      if (!fromSprite || !toSprite) continue;
      const fn = fromSprite.node, tn = toSprite.node;
      if (fn.x == null || tn.x == null) continue;

      const addedAt = toEntry.addedAt || 0;
      const drawProgress = Math.min(1.0, (now - addedAt) / 400);
      if (drawProgress <= 0) continue;

      const recency = (i + 1) / segCount;
      const segHash = simpleHash(fromId + toId);
      const breathe = isAlive ? organicBreathe(now, 2500, segHash) * 0.15 : 0;
      const baseAlpha = 0.15 + recency * 0.55;
      const alpha = Math.max(0.05, (baseAlpha + breathe) * focusMult);
      const rawWidth = 1.5 + recency * 2.0;
      const scaledWidth = rawWidth / Math.max(scale, 0.15);
      const width = Math.min(scaledWidth, rawWidth * 5);
      const glowWidth = Math.min((rawWidth + 2) / Math.max(scale, 0.15), (rawWidth + 2) * 5);

      const fullDx = tn.x - fn.x, fullDy = tn.y - fn.y;
      const endX = fn.x + fullDx * drawProgress;
      const endY = fn.y + fullDy * drawProgress;

      st.trailGfx.moveTo(fn.x, fn.y);
      st.trailGfx.lineTo(endX, endY);
      st.trailGfx.stroke({ width: glowWidth, color, alpha: alpha * 0.2 });
      st.trailGfx.moveTo(fn.x, fn.y);
      st.trailGfx.lineTo(endX, endY);
      st.trailGfx.stroke({ width, color, alpha });
    }

    // Head node marker
    const headEntry = (trail as any[])[(trail as any[]).length - 1];
    const headNodeId = headEntry?.nodeId || headEntry;
    const headSprite = st.nodeSprites.get(headNodeId);
    if (headSprite && isAlive && isFocusedTeam && headSprite.glow) {
      headSprite.glow.visible = true;
      headSprite.glow.tint = color;
      headSprite.glow.alpha = Math.max(headSprite.glow.alpha, 0.4);
      const headGlowScale = (headSprite.nodeR * 3 + 25) / (st.sharedTextures?.texSize || 64);
      headSprite.glow.scale.set(headGlowScale);
    }
  }
}
