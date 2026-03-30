/**
 * clusters.ts — Cluster boundary rendering + label management.
 * Extracted from NeuralMap.tsx for modularity.
 */

import { Text } from 'pixi.js';
import {
  isDarkTheme, getCssVar, cssColorToHex, ensureContrast,
  getNodeColor, getNodeFallbackColor, smoothstep,
} from './colors';

// ── Draw helpers ──

export function drawSolidCircle(gfx: any, cx: number, cy: number, radius: number, color: number, alpha: number, lineWidth: number) {
  gfx.circle(cx, cy, radius);
  gfx.stroke({ width: lineWidth, color, alpha });
}

export function drawDashedLine(gfx: any, x1: number, y1: number, x2: number, y2: number, dashLen: number, gapLen: number, color: number, alpha: number, lineWidth: number) {
  const dx = x2 - x1, dy = y2 - y1;
  const len = Math.sqrt(dx * dx + dy * dy);
  if (len < 1) return;
  const ux = dx / len, uy = dy / len;
  const period = dashLen + gapLen;
  let d = 0;
  while (d < len) {
    const segEnd = Math.min(d + dashLen, len);
    gfx.moveTo(x1 + ux * d, y1 + uy * d);
    gfx.lineTo(x1 + ux * segEnd, y1 + uy * segEnd);
    d += period;
  }
  gfx.stroke({ width: lineWidth, color, alpha });
}

export function drawDashedCircle(gfx: any, cx: number, cy: number, radius: number, color: number, alpha: number, lineWidth: number, dashLen: number) {
  const circumference = 2 * Math.PI * radius;
  const segments = Math.max(8, Math.floor(circumference / (dashLen * 2)));
  const angleStep = (2 * Math.PI) / segments;

  for (let i = 0; i < segments; i++) {
    const a1 = i * angleStep;
    const a2 = a1 + angleStep * 0.5;
    gfx.moveTo(cx + Math.cos(a1) * radius, cy + Math.sin(a1) * radius);
    const steps = 4;
    for (let s = 1; s <= steps; s++) {
      const a = a1 + (a2 - a1) * (s / steps);
      gfx.lineTo(cx + Math.cos(a) * radius, cy + Math.sin(a) * radius);
    }
  }
  gfx.stroke({ width: lineWidth, color, alpha });
}

// ── Get dominant file-type color for a group of nodes ──

function getDominantColorLocal(nodes: any[]): string {
  const counts: Record<string, number> = {};
  for (const n of nodes) {
    const c = getNodeColor(n);
    counts[c] = (counts[c] || 0) + 1;
  }
  let maxColor = getNodeFallbackColor(), maxCount = 0;
  for (const [c, count] of Object.entries(counts)) {
    if (count > maxCount) { maxColor = c; maxCount = count as number; }
  }
  return maxColor;
}

// ── Cluster boundary drawing ──

export function updateClusterBoundaries(
  st: any, scale: number, storeState: any,
  hId: string | null, dirGroupMap: Record<string, any>
) {
  const clusterGfx = st.clusterGfx;
  if (!clusterGfx || !st._clustersDirty) return;
  st._clustersDirty = false;
  clusterGfx.clear();
  clusterGfx.alpha = 1.0;

  const activeMap = st._activeNodesRef?.current;
  const focusedSessionSet: Set<string> | undefined = storeState.focusedSessions;
  const hasFocusedForCluster = focusedSessionSet && focusedSessionSet.size > 0;
  const isHoverOrFocus = !!hId || hasFocusedForCluster;

  // Collect active directories for cluster highlighting
  const activeDirs = new Set<string>();
  const hoveredDir = hId ? st.nodeSprites.get(hId)?.node?.dir : null;

  function addDirWithParents(dir: string) {
    activeDirs.add(dir);
    const parts = dir.split('/');
    for (let i = 1; i < parts.length; i++) activeDirs.add(parts.slice(0, i).join('/'));
  }

  if (hoveredDir) addDirWithParents(hoveredDir);

  // When session(s) are focused: collect dirs from their active nodes + trails
  if (hasFocusedForCluster) {
    if (activeMap) {
      for (const [nodeId, act] of activeMap) {
        const sid = act.sessionId || (act.taskId?.includes(':') ? act.taskId.split(':')[0] : act.taskId);
        if (focusedSessionSet!.has(sid) || focusedSessionSet!.has(act.taskId)) {
          const sprite = st.nodeSprites.get(nodeId);
          if (sprite?.node?.dir) addDirWithParents(sprite.node.dir);
        }
      }
    }
    if (st._workerTrailsRef?.current) {
      for (const [wId, trail] of st._workerTrailsRef.current) {
        const wSid = wId.includes(':') ? wId.split(':')[0] : wId;
        if (focusedSessionSet!.has(wSid)) {
          for (const entry of trail) {
            const nodeId = entry.nodeId || entry;
            const sprite = st.nodeSprites.get(nodeId);
            if (sprite?.node?.dir) addDirWithParents(sprite.node.dir);
          }
        }
      }
    }
    if (st._workerLastFileRef?.current) {
      for (const [wId, nodeId] of st._workerLastFileRef.current) {
        const wSid = wId.includes(':') ? wId.split(':')[0] : wId;
        if (focusedSessionSet!.has(wSid)) {
          const sprite = st.nodeSprites.get(nodeId);
          if (sprite?.node?.dir) addDirWithParents(sprite.node.dir);
        }
      }
    }
    const fAct = storeState.fileActivity || [];
    for (let i = fAct.length - 1; i >= 0; i--) {
      const a = fAct[i];
      const aSid = a.sessionId || (a.taskId?.includes(':') ? a.taskId.split(':')[0] : a.taskId);
      if (focusedSessionSet!.has(aSid)) {
        for (const f of a.files) {
          const sprite = st.nodeSprites.get(f);
          if (sprite?.node?.dir) addDirWithParents(sprite.node.dir);
        }
      }
    }
  } else if (hId && activeMap) {
    for (const [nodeId] of activeMap) {
      const sprite = st.nodeSprites.get(nodeId);
      if (sprite?.node?.dir) addDirWithParents(sprite.node.dir);
    }
  }

  for (const [dir, group] of Object.entries(dirGroupMap)) {
    if ((group as any).nodes.length < 2) continue;
    let cx = 0, cy = 0, count = 0;
    for (const n of (group as any).nodes) {
      if (n.x != null && n.y != null) { cx += n.x; cy += n.y; count++; }
    }
    if (count === 0) continue;
    cx /= count; cy /= count;
    let maxDist = 0;
    for (const n of (group as any).nodes) {
      if (n.x != null && n.y != null) {
        const d = Math.sqrt((n.x - cx) ** 2 + (n.y - cy) ** 2);
        if (d > maxDist) maxDist = d;
      }
    }
    const depth = (group as any).depth || 0;
    const padding = Math.max(15, 30 - depth * 3);
    const r = maxDist + padding;

    const clusterColor = cssColorToHex(ensureContrast(getDominantColorLocal((group as any).nodes)));
    const screenRadius = r * scale;
    const fadeIn = smoothstep(15, 40, screenRadius);
    const fadeOut = 1 - smoothstep(400, 600, screenRadius);
    const ringVis = fadeIn * fadeOut;
    const baseAlpha = isDarkTheme() ? 0.50 : 0.42;
    let clusterAlpha = baseAlpha * ringVis * ringVis;

    if (isHoverOrFocus) {
      const isActiveCluster = activeDirs.has(dir) || activeDirs.has('_root');
      clusterAlpha *= isActiveCluster ? 1.2 : 0.06;
    }

    if (clusterAlpha < 0.003) continue;
    const lineWidth = Math.max(0.4, 1.2 * ringVis) / scale;
    drawSolidCircle(clusterGfx, cx, cy, r, clusterColor, clusterAlpha, lineWidth);
  }
}

// ── Cluster label management ──

export function updateClusterLabels(
  st: any, scale: number,
  hId: string | null, dirGroupMap: Record<string, any>
) {
  if (!st.clusterLabelContainer) return;
  const usedLabels = new Set<string>();

  for (const [dir, group] of Object.entries(dirGroupMap)) {
    if ((group as any).nodes.length < 2) continue;
    let cx = 0, cy = 0, count = 0;
    for (const n of (group as any).nodes) {
      if (n.x != null && n.y != null) { cx += n.x; cy += n.y; count++; }
    }
    if (count === 0) continue;
    cx /= count; cy /= count;

    const labelText = dir === '_root' ? '(root)' : dir.split('/').pop()!;
    usedLabels.add(dir);

    const depth = (group as any).depth != null ? (group as any).depth : (dir === '_root' ? 0 : dir.split('/').length - 1);
    let maxDist2 = 0;
    for (const n of (group as any).nodes) {
      if (n.x != null && n.y != null) {
        const d = Math.sqrt((n.x - cx) ** 2 + (n.y - cy) ** 2);
        if (d > maxDist2) maxDist2 = d;
      }
    }
    const ringRadius = maxDist2 + 20;
    const LABEL_FONT_SIZE = 64;
    const targetWorldSize = Math.max(8, ringRadius * 0.12);
    const lblScale = targetWorldSize / LABEL_FONT_SIZE;
    const charCount = Math.max(1, (labelText || '').length);
    const estWidth = charCount * LABEL_FONT_SIZE * 0.55 * lblScale;
    const maxWidth = ringRadius * 1.6;
    const finalLblScale = estWidth > maxWidth ? lblScale * (maxWidth / estWidth) : lblScale;

    const screenRadius = ringRadius * scale;
    const fadeIn = smoothstep(50, 80, screenRadius);
    const fadeOut = 1 - smoothstep(250, 350, screenRadius);
    const combined = fadeIn * fadeOut;
    const labelAlpha = combined * combined * combined;

    const isTopLevel = depth === 0 || dir === '_root';
    const clusterFill = isTopLevel
      ? (getCssVar('--graph-cluster-label') || '#a1a1aa')
      : ensureContrast(getDominantColorLocal((group as any).nodes));

    let lbl = st.clusterLabels.get(dir);
    if (!lbl) {
      lbl = new Text({
        text: labelText,
        style: {
          fontFamily: 'Inter, system-ui, sans-serif',
          fontSize: LABEL_FONT_SIZE,
          fill: cssColorToHex(clusterFill),
          fontWeight: '600',
        },
        resolution: 2,
      });
      lbl.scale.set(finalLblScale);
      lbl.anchor.set(0.5, 0.5);
      lbl._dir = dir;
      lbl._depth = depth;
      st.clusterLabelContainer.addChild(lbl);
      st.clusterLabels.set(dir, lbl);
    } else {
      lbl.style.fill = cssColorToHex(clusterFill);
      lbl.scale.set(finalLblScale);
    }

    const hasChildren = Object.keys(dirGroupMap).some(d => d !== dir && d.startsWith(dir + '/'));
    const yOffset = (depth === 0 && hasChildren) ? -((group as any).nodes.length > 5 ? 30 : 15) : 0;
    lbl.position.set(cx, cy + yOffset);
    lbl._baseAlpha = labelAlpha;
    if (!st._hoveredRef?.current) {
      const diff = labelAlpha - lbl.alpha;
      if (Math.abs(diff) > 0.005) {
        const speed = diff < 0 ? 0.25 : 0.12;
        lbl.alpha += diff * speed;
      } else {
        lbl.alpha = labelAlpha;
      }
    }
    if (labelAlpha < 0.01 && lbl.alpha < 0.03) lbl.alpha = 0;
    lbl.visible = lbl.alpha > 0.005 || (st._hoveredRef?.current != null);
  }

  // Remove stale labels
  for (const [dir, lbl] of st.clusterLabels) {
    if (!usedLabels.has(dir)) {
      st.clusterLabelContainer.removeChild(lbl);
      lbl.destroy();
      st.clusterLabels.delete(dir);
    }
  }
}

// ── Lightweight label-only update during zoom ──

export function updateLabelsOnly(st: any) {
  if (!st.clusterLabelContainer || !st.clusterLabels || !st.world) return;
  const scale = st.world.scale.x;
  const dirGroupMap = st._dirGroupsRef?.current || {};

  for (const [dir, lbl] of st.clusterLabels) {
    const group = dirGroupMap[dir];
    if (!group || group.nodes.length < 2) continue;
    let maxDist = 0, cx = 0, cy = 0, count = 0;
    for (const n of group.nodes) {
      if (n.x != null && n.y != null) { cx += n.x; cy += n.y; count++; }
    }
    if (count === 0) continue;
    cx /= count; cy /= count;
    for (const n of group.nodes) {
      if (n.x != null && n.y != null) {
        const d = Math.sqrt((n.x - cx) ** 2 + (n.y - cy) ** 2);
        if (d > maxDist) maxDist = d;
      }
    }
    const ringRadius = maxDist + 20;
    const screenRadius = ringRadius * scale;
    const fadeIn = smoothstep(50, 80, screenRadius);
    const fadeOut = 1 - smoothstep(250, 350, screenRadius);
    const combined = fadeIn * fadeOut;
    const targetAlpha = combined * combined * combined;

    const diff = targetAlpha - lbl.alpha;
    if (Math.abs(diff) > 0.01) {
      lbl.alpha += diff * (diff < 0 ? 0.3 : 0.15);
    } else {
      lbl.alpha = targetAlpha;
    }
    if (targetAlpha < 0.01 && lbl.alpha < 0.03) lbl.alpha = 0;
    lbl.visible = lbl.alpha > 0.005;
  }
}
