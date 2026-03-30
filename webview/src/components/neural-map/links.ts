/**
 * links.ts — Link rendering (import edges + directory edges).
 * Extracted from NeuralMap.tsx for modularity.
 */

import { Graphics } from 'pixi.js';
import { isDarkTheme, getCssVar, cssColorToHex } from './colors';

// ── Draw links using Graphics (dirty-flag: only when positions change) ──

export function drawLinks(st: any) {
  if (!st.linkLayer) return;
  if (!st.linkGfx) {
    st.linkGfx = new Graphics();
    st.linkLayer.addChild(st.linkGfx);
  }
  st.linkGfx.clear();

  const showDirEdges = st.importEdgeCount === 0;
  const dark = isDarkTheme();
  const edgeColor = cssColorToHex(getCssVar('--graph-edge-hex') || (dark ? '#a1a1aa' : '#71717a'));
  const alpha = showDirEdges ? (dark ? 0.40 : 0.30) : (dark ? 0.50 : 0.40);
  const scale = st.world ? st.world.scale.x : 1;

  // Collect active node IDs for 1-hop highlight
  const activeMap = st._activeNodesRef?.current;
  const wcm = st._workerColorMapRef?.current;

  // Build node lookup for resolving string IDs (Worker doesn't convert to object refs)
  const nodeById = st._nodeById || new Map();
  if (nodeById.size === 0) {
    for (const n of st.nodes) nodeById.set(n.id, n);
    st._nodeById = nodeById;
  }

  // Viewport culling bounds
  const vpPad = 50;
  const vpLeft = -((st.world?.position?.x || 0)) / scale - vpPad;
  const vpTop = -((st.world?.position?.y || 0)) / scale - vpPad;
  const vpRight = vpLeft + (st.width || 800) / scale + vpPad * 2;
  const vpBottom = vpTop + (st.height || 600) / scale + vpPad * 2;

  for (const link of st.links) {
    if (link._type === 'directory' && !showDirEdges) continue;
    if (link._type === 'import' && showDirEdges) continue;
    const s = typeof link.source === 'object' ? link.source : nodeById.get(link.source);
    const t = typeof link.target === 'object' ? link.target : nodeById.get(link.target);
    if (!s || !t || s.x == null || t.x == null) continue;

    // Viewport culling: skip links where both endpoints are outside the same edge
    const sx = s.x, sy = s.y, tx = t.x, ty = t.y;
    const bothOutside = (sx < vpLeft && tx < vpLeft) || (sx > vpRight && tx > vpRight) ||
                        (sy < vpTop && ty < vpTop) || (sy > vpBottom && ty > vpBottom);
    if (bothOutside) continue;

    const sid = s.id || link.source;
    const tid = t.id || link.target;

    // 1-hop highlight: if either endpoint is active, draw glowing session-colored line
    const sActive = activeMap?.get(sid);
    const tActive = activeMap?.get(tid);
    const highlight = sActive || tActive;

    if (highlight) {
      const act = sActive || tActive;
      const sessId = act.sessionId || act.taskId;
      const sessionColor = cssColorToHex(wcm?.get(act.taskId) || wcm?.get(sessId) || act.color || '#60a5fa');
      st.linkGfx.moveTo(s.x, s.y);
      st.linkGfx.lineTo(t.x, t.y);
      st.linkGfx.stroke({ width: 3.0 / scale, color: sessionColor, alpha: 0.25 });
      st.linkGfx.moveTo(s.x, s.y);
      st.linkGfx.lineTo(t.x, t.y);
      st.linkGfx.stroke({ width: 1.2 / scale, color: sessionColor, alpha: 0.7 });
    } else {
      st.linkGfx.moveTo(s.x, s.y);
      st.linkGfx.lineTo(t.x, t.y);
    }
  }
  // Single batch stroke for all normal (non-highlighted) links
  st.linkGfx.stroke({ width: 0.8, color: edgeColor, alpha });
}

export function updateLinkPositions(st: any) {
  if (st._linksDirty) {
    st._linksDirty = false;
    drawLinks(st);
  }
}
