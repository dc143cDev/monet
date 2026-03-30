/**
 * interactions.ts — Hover state management, zoom-to-fit.
 * Extracted from NeuralMap.tsx for modularity.
 */

import { isDarkTheme, cssColorToHex } from './colors';
import { useGraph } from '../../stores/useGraph';

// ── Hover animation state (shared between updateHoverState + ticker) ──
let _hoverAnimating = false;
export function isHoverAnimating(): boolean { return _hoverAnimating; }

// Dirty set: only iterate nodes that haven't converged yet
const _hoverDirtyNodes = new Set<string>();
let _prevHoverId: string | null | undefined = undefined;
let _prevFocusedSet: Set<string> | undefined = undefined;

// ── Update hover dimming state (smooth lerp) ──

export function updateHoverState(st: any) {
  const hId = st._hoveredRef?.current;
  const neighbors = hId && st.adjacency?.[hId] ? st.adjacency[hId] : null;
  const hoverStore = st._storeSnapshot || useGraph.getState();
  const focusedSet: Set<string> | undefined = hoverStore.focusedSessions;
  const hasFocused = focusedSet && focusedSet.size > 0;
  let needsMore = false;

  const hoveredDir = hId ? st.nodeSprites.get(hId)?.node?.dir : null;

  function isFocusedId(id: string | undefined): boolean {
    if (!id || !focusedSet) return false;
    if (focusedSet.has(id)) return true;
    const colonIdx = id.indexOf(':');
    if (colonIdx > 0 && focusedSet.has(id.slice(0, colonIdx))) return true;
    return false;
  }

  // Detect state changes that require marking all nodes dirty
  const focusChanged = focusedSet !== _prevFocusedSet;
  if (hId !== _prevHoverId || focusChanged) {
    // State changed — mark all nodes dirty
    for (const [id] of st.nodeSprites) _hoverDirtyNodes.add(id);
    _prevHoverId = hId;
    _prevFocusedSet = focusedSet;
  }

  // If no dirty nodes, skip heavy iteration
  if (_hoverDirtyNodes.size === 0) {
    // Still need to handle link alpha recovery
    if (!hId && st.linkGfx && Math.abs(1.0 - st.linkGfx.alpha) > 0.005) {
      st.linkGfx.alpha += (1.0 - st.linkGfx.alpha) * 0.04;
      needsMore = true;
    }
    _hoverAnimating = needsMore;
    // Still update cluster labels below
  } else {

  // ── Session focus dimming ──
  if (hasFocused && !hId) {
    const sessionNodeIds = new Set<string>();
    if (st._activeNodesRef?.current) {
      for (const [nodeId, act] of st._activeNodesRef.current) {
        const actSid = act.sessionId || (act.taskId?.includes(':') ? act.taskId.split(':')[0] : act.taskId);
        if (isFocusedId(actSid) || isFocusedId(act.taskId)) {
          sessionNodeIds.add(nodeId);
        }
      }
    }
    if (st._workerLastFileRef?.current) {
      for (const [wId, nodeId] of st._workerLastFileRef.current) {
        const wSid = wId.includes(':') ? wId.split(':')[0] : wId;
        if (isFocusedId(wSid)) sessionNodeIds.add(nodeId as string);
      }
    }
    if (st._workerTrailsRef?.current) {
      for (const [wId, trail] of st._workerTrailsRef.current) {
        const wSid = wId.includes(':') ? wId.split(':')[0] : wId;
        if (isFocusedId(wSid)) {
          for (const entry of (trail as any[])) sessionNodeIds.add(entry.nodeId || entry);
        }
      }
    }
    const storeFileActivity = hoverStore.fileActivity || [];
    for (let i = storeFileActivity.length - 1; i >= 0; i--) {
      const a = storeFileActivity[i];
      const aSid = a.sessionId || (a.taskId?.includes(':') ? a.taskId.split(':')[0] : a.taskId);
      if (isFocusedId(aSid) || isFocusedId(a.taskId)) {
        for (const f of a.files) {
          if (f && st.nodeSprites.has(f)) sessionNodeIds.add(f);
        }
      }
    }

    for (const id of _hoverDirtyNodes) {
      const sprite = st.nodeSprites.get(id);
      if (!sprite) { _hoverDirtyNodes.delete(id); continue; }
      const isSessionNode = sessionNodeIds.has(id);
      const targetAlpha = isSessionNode ? 1.0 : 0.008;
      const diff = targetAlpha - sprite.container.alpha;
      if (Math.abs(diff) > 0.005) {
        sprite.container.alpha += diff * (diff > 0 ? 0.15 : 0.05);
        needsMore = true;
      } else {
        sprite.container.alpha = targetAlpha;
        _hoverDirtyNodes.delete(id);
      }
      if (isSessionNode && sprite.glow) {
        let glowColor = '#60a5fa';
        const act = st._activeNodesRef?.current?.get(id);
        if (act) {
          const sid = act.sessionId || (act.taskId?.includes(':') ? act.taskId.split(':')[0] : act.taskId);
          const sInfo = hoverStore.sessions?.get?.(sid);
          if (sInfo?.color) glowColor = sInfo.color;
        }
        sprite.glow.visible = true;
        sprite.glow.tint = cssColorToHex(glowColor);
        sprite.glow.alpha = Math.max(sprite.glow.alpha, 0.25);
        const boostScale = (sprite.nodeR * 2 + 20) / (st.sharedTextures?.texSize || 64);
        sprite.glow.scale.set(boostScale);
      }
    }

    if (st.linkGfx) {
      const targetLinkAlpha = 0.05;
      const edgeDiff = targetLinkAlpha - st.linkGfx.alpha;
      if (Math.abs(edgeDiff) > 0.005) {
        st.linkGfx.alpha += edgeDiff * 0.12;
        needsMore = true;
      }
    }
    st._clustersDirty = true;
  } else {
    for (const id of _hoverDirtyNodes) {
      const sprite = st.nodeSprites.get(id);
      if (!sprite) { _hoverDirtyNodes.delete(id); continue; }
      let targetAlpha: number;
      if (!hId) {
        targetAlpha = 1.0;
      } else if (id === hId) {
        targetAlpha = 1.0;
      } else if (neighbors && neighbors.has(id)) {
        targetAlpha = 0.7;
      } else {
        targetAlpha = 0.008;
      }
      const diff = targetAlpha - sprite.container.alpha;
      if (Math.abs(diff) > 0.005) {
        sprite.container.alpha += diff * (diff > 0 ? 0.15 : 0.05);
        needsMore = true;
      } else {
        sprite.container.alpha = targetAlpha;
        _hoverDirtyNodes.delete(id);
      }
    }

    if (!hId) {
      if (st.linkGfx) {
        const edgeDiff = 1.0 - st.linkGfx.alpha;
        if (Math.abs(edgeDiff) > 0.005) {
          st.linkGfx.alpha += edgeDiff * 0.04;
          needsMore = true;
        } else { st.linkGfx.alpha = 1.0; }
      }
    }
    st._clustersDirty = true;
  }

  } // end dirty-set gate

  // Highlight cluster labels
  if (st.clusterLabels) {
    for (const [dir, lbl] of st.clusterLabels) {
      let targetLblAlpha: number;
      if (!hId && !hasFocused) {
        targetLblAlpha = lbl._baseAlpha || (isDarkTheme() ? 0.50 : 0.40);
      } else if (hasFocused && !hId) {
        targetLblAlpha = 0.05;
      } else if (hoveredDir && (dir === hoveredDir || hoveredDir.startsWith(dir + '/'))) {
        targetLblAlpha = 0.7;
      } else {
        targetLblAlpha = 0.03;
      }
      if (lbl._baseAlpha == null) lbl._baseAlpha = lbl.alpha;
      const lblDiff = targetLblAlpha - lbl.alpha;
      if (Math.abs(lblDiff) > 0.005) {
        lbl.alpha += lblDiff * (lblDiff > 0 ? 0.12 : 0.04);
        needsMore = true;
      } else {
        lbl.alpha = targetLblAlpha;
      }
    }
  }

  _hoverAnimating = needsMore;
}

// ── Programmatic zoom-to-fit ──

export function zoomToFit(st: any) {
  if (!st.world || !st.nodes.length) return;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const n of st.nodes) {
    if (n.x == null) continue;
    if (n.x < minX) minX = n.x;
    if (n.x > maxX) maxX = n.x;
    if (n.y < minY) minY = n.y;
    if (n.y > maxY) maxY = n.y;
  }
  if (!isFinite(minX)) return;
  const graphW = maxX - minX || 1;
  const graphH = maxY - minY || 1;
  const padding = 60;
  const fitScale = Math.min(
    (st.width - padding * 2) / graphW,
    (st.height - padding * 2) / graphH,
    4,
  );
  const k = Math.max(0.05, Math.min(fitScale, 2));
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  st.world.scale.set(k);
  st.world.position.set(
    st.width / 2 - cx * k,
    st.height / 2 - cy * k,
  );
}
