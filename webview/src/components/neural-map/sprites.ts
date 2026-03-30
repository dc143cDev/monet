/**
 * sprites.ts — Node sprite creation, shared textures, LOD management, hit testing.
 * Extracted from NeuralMap.tsx for modularity.
 */

import { Graphics, Container, BitmapText, Sprite, RenderTexture } from 'pixi.js';
import { getCssVar, cssColorToHex, getNodeColor, getNodeRadius } from './colors';

// ── Shared RenderTextures (once per app) ──

export function createSharedTextures(app: any) {
  const texSize = 64;
  const texRes = 4;

  const circleGfx = new Graphics();
  circleGfx.circle(texSize / 2, texSize / 2, texSize / 2 - 1);
  circleGfx.fill(0xffffff);
  const circleTexture = app.renderer.generateTexture({ target: circleGfx, resolution: texRes });
  circleGfx.destroy();

  const glowGfx = new Graphics();
  const steps = 8;
  for (let i = steps; i > 0; i--) {
    const r = (texSize / 2 - 1) * (i / steps);
    const a = 0.35 * (1 - (i / steps) * (i / steps));
    glowGfx.circle(texSize / 2, texSize / 2, r);
    glowGfx.fill({ color: 0xffffff, alpha: a });
  }
  const glowTexture = app.renderer.generateTexture({ target: glowGfx, resolution: texRes });
  glowGfx.destroy();

  const ringGfx = new Graphics();
  ringGfx.circle(texSize / 2, texSize / 2, texSize / 2 - 3);
  ringGfx.stroke({ width: 2.5, color: 0xffffff });
  const ringTexture = app.renderer.generateTexture({ target: ringGfx, resolution: texRes });
  ringGfx.destroy();

  const lineGfx = new Graphics();
  lineGfx.rect(0, 0, 4, 4);
  lineGfx.fill(0xffffff);
  const lineTexture = app.renderer.generateTexture({ target: lineGfx, resolution: 2 });
  lineGfx.destroy();

  return { circleTexture, glowTexture, ringTexture, lineTexture, texSize };
}

// ── Create a single node sprite and register it ──

export function addNodeSprite(st: any, node: any, nodeLayer: any) {
  const { circleTexture, glowTexture, ringTexture, texSize } = st.sharedTextures;
  const nodeR = getNodeRadius(node);
  const spriteScale = (nodeR * 2) / texSize;
  const container = new Container();

  // Glow sprite (behind node, invisible by default)
  const glow = new Sprite(glowTexture);
  glow.anchor.set(0.5);
  glow.scale.set(spriteScale * 2.5);
  glow.tint = 0x3b82f6;
  glow.alpha = 0;
  glow.visible = false;
  container.addChild(glow);

  // Team ownership ring
  const teamRing = new Sprite(ringTexture);
  teamRing.anchor.set(0.5);
  teamRing.scale.set(spriteScale * 1.3);
  teamRing.visible = false;
  container.addChild(teamRing);

  // Rival warning ring
  const rivalRing = new Sprite(ringTexture);
  rivalRing.anchor.set(0.5);
  rivalRing.scale.set(spriteScale * 1.5);
  rivalRing.visible = false;
  container.addChild(rivalRing);

  // Committed border
  const commitRing = new Sprite(ringTexture);
  commitRing.anchor.set(0.5);
  commitRing.scale.set(spriteScale * 1.2);
  commitRing.tint = 0x34d399;
  commitRing.alpha = 0.5;
  commitRing.visible = false;
  container.addChild(commitRing);

  // Node circle (shared white texture, tinted to file color)
  const circle = new Sprite(circleTexture);
  circle.anchor.set(0.5);
  circle.scale.set(spriteScale);
  circle.tint = cssColorToHex(getNodeColor(node));
  container.addChild(circle);

  // Git status label
  const GIT_ABBR: Record<string, string> = { modified: 'M', staged: 'A', added: 'A', deleted: 'D', untracked: '?', renamed: 'R' };
  let gitLabel: any = null;
  if (node.gitStatus && node.gitStatus !== 'clean') {
    gitLabel = new BitmapText({
      text: GIT_ABBR[node.gitStatus] || '',
      style: { fontFamily: 'NodeLabel', fontSize: 48 },
    });
    gitLabel.anchor.set(0.5, 0.5);
    const gitScale = Math.max(0.1, (nodeR * 0.6) / 48);
    gitLabel.scale.set(gitScale);
    gitLabel.tint = 0xffffff;
    gitLabel.alpha = 0.85;
    gitLabel.position.set(0, 0);
    container.addChild(gitLabel);
  }

  // Label
  const label = new BitmapText({
    text: node.name || '',
    style: { fontFamily: 'NodeLabel', fontSize: 48 },
  });
  label.anchor.set(0.5, 0);
  label.scale.set(10 / 48);
  label.tint = cssColorToHex(getCssVar('--graph-label') || '#e4e4e7');
  label.position.set(0, nodeR + 4);
  container.addChild(label);

  const detail = null;
  const activityLabel = null;

  container.position.set(node.x || 0, node.y || 0);
  container.cullable = true;
  nodeLayer.addChild(container);

  st.nodeSprites.set(node.id, {
    container, circle, glow, label, detail, activityLabel, gitLabel,
    teamRing, rivalRing, commitRing, node, nodeR,
    _baseScale: spriteScale,
  });
}

export function buildNodeSprites(st: any, nodes: any[], nodeLayer: any) {
  st.nodeSprites.clear();
  if (!st.sharedTextures) {
    st.sharedTextures = createSharedTextures(st.app);
  }
  for (const node of nodes) {
    addNodeSprite(st, node, nodeLayer);
  }
}

// ── Find node near world-space coordinates ──

export function findNodeAt(st: any, wx: number, wy: number, radius: number) {
  let closest: any = null;
  let closestDist = radius * radius;
  for (const n of st.nodes) {
    if (n.x == null || n.y == null) continue;
    const dx = n.x - wx;
    const dy = n.y - wy;
    const d2 = dx * dx + dy * dy;
    if (d2 < closestDist) {
      closestDist = d2;
      closest = n;
    }
  }
  return closest;
}

// ── LOD visibility based on zoom scale ──

let lastLodBucket = -2;

export function updateLOD(st: any) {
  const scale = st.world ? st.world.scale.x : 1;

  const bucket = scale < 0.12 ? -1 : scale < 0.4 ? 0 : scale < 0.7 ? 1 : scale < 1.5 ? 2 : scale < 2.5 ? 3 : 4;
  if (bucket === lastLodBucket) return;
  lastLodBucket = bucket;

  const labelAlpha = scale < 0.12 ? 0 : Math.max(0, Math.min(1, (scale - 0.4) / 0.3));
  const showDetail = scale > 1.5;
  const dotScale = scale < 0.12 ? 0.25 : Math.max(0.5, Math.min(1.0, (scale - 0.3) / 0.4));

  for (const [, sprite] of st.nodeSprites) {
    sprite.circle.scale.set(dotScale * sprite._baseScale);
    sprite.label.alpha = Math.max(0.001, labelAlpha);

    if (showDetail && !sprite.detail) {
      const d = new BitmapText({
        text: sprite.node.dir ? `${sprite.node.dir}/` : '',
        style: { fontFamily: 'NodeLabelMono', fontSize: 36 },
      });
      d.anchor.set(0.5, 0);
      d.scale.set(9 / 36);
      d.tint = cssColorToHex(getCssVar('--text-secondary') || '#a1a1aa');
      d.position.set(0, sprite.nodeR + 18);
      sprite.container.addChild(d);
      sprite.detail = d;
    } else if (!showDetail && sprite.detail) {
      sprite.container.removeChild(sprite.detail);
      sprite.detail.destroy(true);
      sprite.detail = null;
    }
  }
}

export function resetLodBucket() {
  lastLodBucket = -2;
}
