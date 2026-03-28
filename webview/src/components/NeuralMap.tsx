import React, { useRef, useEffect, useState, useMemo } from 'react';
import { Application, Graphics, Container, Text, BitmapText, BitmapFont, Sprite, RenderTexture } from 'pixi.js';
import * as d3Force from 'd3-force';
import { useGraph } from '../stores/useGraph';
import { postToExtension, openFile } from '../lib/vscode-bridge';

// ── GitHub Linguist standard colors (by file extension) ──

const EXT_COLORS = {
  '.js': '#f1e05a', '.jsx': '#f1e05a', '.mjs': '#f1e05a', '.cjs': '#f1e05a',
  '.ts': '#3178c6', '.tsx': '#3178c6',
  '.py': '#3572A5',
  '.css': '#663399', '.scss': '#c6538c', '.less': '#1d365d',
  '.html': '#e34c26', '.htm': '#e34c26',
  '.vue': '#41b883', '.svelte': '#ff3e00',
  '.json': '#292929', '.yaml': '#cb171e', '.yml': '#cb171e', '.toml': '#9c4221',
  '.md': '#083fa1', '.txt': '#6e7681', '.rst': '#141414',
  '.sh': '#89e051', '.bash': '#89e051', '.zsh': '#89e051',
  '.go': '#00ADD8',
  '.rs': '#dea584',
  '.rb': '#701516',
  '.java': '#b07219',
  '.swift': '#F05138',
  '.kt': '#A97BFF',
  '.dart': '#00B4AB',
  '.c': '#555555', '.cpp': '#f34b7d', '.h': '#555555', '.hpp': '#f34b7d',
  // Extended coverage
  '.php': '#4F5D95', '.lua': '#000080', '.r': '#198CE7', '.R': '#198CE7',
  '.scala': '#c22d40', '.zig': '#ec915c', '.nim': '#ffc200',
  '.ex': '#6e4a7e', '.exs': '#6e4a7e', '.erl': '#B83998',
  '.cs': '#178600', '.fs': '#b845fc', '.fsx': '#b845fc',
  '.sql': '#e38c00', '.graphql': '#e10098', '.gql': '#e10098',
  '.proto': '#5a6f8a',
  '.tf': '#5C4EE5', '.hcl': '#5C4EE5',
  '.dockerfile': '#384d54', '.Dockerfile': '#384d54',
  '.xml': '#0060ac', '.svg': '#ff9900',
  '.wasm': '#654ff0',
  '.env': '#ecd53f', '.ini': '#d1dbe0', '.cfg': '#d1dbe0',
  '.lock': '#6e7681',
};

const TYPE_COLORS = {
  javascript: '#f1e05a', typescript: '#3178c6', python: '#3572A5',
  style: '#663399', markup: '#e34c26', config: '#6e7681',
  doc: '#083fa1', script: '#89e051', go: '#00ADD8', rust: '#dea584',
  ruby: '#701516', java: '#b07219', swift: '#F05138', kotlin: '#A97BFF',
  dart: '#00B4AB', c: '#555555', other: null,
};

// ── Theme-adaptive color utilities ──

// Read CSS custom property value (reactive to theme changes)
function getCssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

// Parse hex color to RGB
function hexToRgb(hex) {
  const c = hex.startsWith('#') ? hex.slice(1) : hex;
  const full = c.length === 3 ? c[0]+c[0]+c[1]+c[1]+c[2]+c[2] : c;
  const v = parseInt(full, 16);
  return { r: (v >> 16) & 255, g: (v >> 8) & 255, b: v & 255 };
}

// RGB to HSL
function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l };
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h;
  if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
  else if (max === g) h = ((b - r) / d + 2) / 6;
  else h = ((r - g) / d + 4) / 6;
  return { h, s, l };
}

// HSL to hex
function hslToHex(h, s, l) {
  const hue2rgb = (p, q, t) => {
    if (t < 0) t += 1; if (t > 1) t -= 1;
    if (t < 1/6) return p + (q - p) * 6 * t;
    if (t < 1/2) return q;
    if (t < 2/3) return p + (q - p) * (2/3 - t) * 6;
    return p;
  };
  let r, g, b;
  if (s === 0) { r = g = b = l; }
  else {
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    r = hue2rgb(p, q, h + 1/3);
    g = hue2rgb(p, q, h);
    b = hue2rgb(p, q, h - 1/3);
  }
  const toHex = v => Math.round(v * 255).toString(16).padStart(2, '0');
  return '#' + toHex(r) + toHex(g) + toHex(b);
}

// Detect if current theme is dark (cached, refreshed on theme change)
let _isDarkTheme = null;
let _bgLuminance = 0;
function isDarkTheme() {
  if (_isDarkTheme != null) return _isDarkTheme;
  refreshThemeState();
  return _isDarkTheme;
}

function refreshThemeState() {
  // Check VSCode body class first (most reliable)
  const bodyClass = document.body.className || '';
  if (bodyClass.includes('vscode-dark') || bodyClass.includes('vscode-high-contrast')) {
    _isDarkTheme = true;
  } else if (bodyClass.includes('vscode-light')) {
    _isDarkTheme = false;
  } else {
    // Fallback: compute from editor background
    const bg = getCssVar('--vscode-editor-background') || '#1e1e1e';
    const rgb = hexToRgb(bg);
    _bgLuminance = (0.299 * rgb.r + 0.587 * rgb.g + 0.114 * rgb.b) / 255;
    _isDarkTheme = _bgLuminance < 0.5;
  }
  const bg = getCssVar('--vscode-editor-background') || (_isDarkTheme ? '#1e1e1e' : '#ffffff');
  const rgb = hexToRgb(bg);
  _bgLuminance = (0.299 * rgb.r + 0.587 * rgb.g + 0.114 * rgb.b) / 255;
}

// Watch for theme changes
if (typeof MutationObserver !== 'undefined') {
  const _themeObserver = new MutationObserver(() => {
    _isDarkTheme = null; // invalidate cache
  });
  if (document.body) {
    _themeObserver.observe(document.body, { attributes: true, attributeFilter: ['class'] });
  }
}

// Ensure node color has enough contrast against the background
function ensureContrast(hexColor) {
  const rgb = hexToRgb(hexColor);
  const hsl = rgbToHsl(rgb.r, rgb.g, rgb.b);
  const dark = isDarkTheme();

  if (dark) {
    // Dark theme: clamp minimum lightness to 45%, boost saturation slightly
    if (hsl.l < 0.45) {
      hsl.l = 0.45 + (hsl.l * 0.2); // preserve relative ordering
      hsl.s = Math.min(1, hsl.s * 1.15);
    }
  } else {
    // Light theme: clamp maximum lightness to 60%
    if (hsl.l > 0.60) {
      hsl.l = 0.60 - ((1 - hsl.l) * 0.1);
      hsl.s = Math.min(1, hsl.s * 1.1);
    }
  }
  return hslToHex(hsl.h, hsl.s, hsl.l);
}

function getNodeFallbackColor() {
  return getCssVar('--graph-node-fallback') || (isDarkTheme() ? '#a1a1aa' : '#71717a');
}

function getNodeColor(node) {
  const raw = EXT_COLORS[node.ext] || TYPE_COLORS[node.type] || getNodeFallbackColor();
  return ensureContrast(raw);
}

const WORKER_COLORS = [
  '#3b82f6', '#8b5cf6', '#f59e0b', '#ef4444',
  '#10b981', '#ec4899', '#06b6d4', '#f97316',
];

const ACTION_COLORS = {
  read: '#3b82f6',    // blue — information gathering
  edit: '#f59e0b',    // orange — modification
  write: '#eab308',   // yellow — creation
  glob: '#06b6d4',    // cyan — scanning
  grep: '#06b6d4',    // cyan — searching
  bash: '#ef4444',    // red — shell execution
  persisted: '#10b981', // green — saved
  commit: '#d4af37',   // gold — committed
  'rival-review': '#8b5cf6', // purple — review
};

function hexAlpha(intensity) {
  return Math.round(Math.min(1, Math.max(0, intensity)) * 255)
    .toString(16).padStart(2, '0');
}

function cssColorToHex(css) {
  if (!css || typeof css !== 'string') return 0xa1a1aa;
  // #hex format
  if (css.startsWith('#')) {
    const c = css.slice(1);
    const parsed = parseInt(c.length === 3
      ? c[0]+c[0]+c[1]+c[1]+c[2]+c[2]
      : c, 16);
    return isNaN(parsed) ? 0xa1a1aa : parsed;
  }
  // hsl(h, s%, l%) format — legacy team colors or CSS vars
  const hslMatch = css.match(/hsl\(\s*([\d.]+)\s*,\s*([\d.]+)%?\s*,\s*([\d.]+)%?\s*\)/);
  if (hslMatch) {
    const h = parseFloat(hslMatch[1]), s = parseFloat(hslMatch[2]) / 100, l = parseFloat(hslMatch[3]) / 100;
    const c = (1 - Math.abs(2 * l - 1)) * s;
    const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    const m = l - c / 2;
    let r, g, b;
    if (h < 60)       { r = c; g = x; b = 0; }
    else if (h < 120) { r = x; g = c; b = 0; }
    else if (h < 180) { r = 0; g = c; b = x; }
    else if (h < 240) { r = 0; g = x; b = c; }
    else if (h < 300) { r = x; g = 0; b = c; }
    else              { r = c; g = 0; b = x; }
    return ((Math.round((r + m) * 255) << 16) | (Math.round((g + m) * 255) << 8) | Math.round((b + m) * 255));
  }
  // rgb(r, g, b) format
  const rgbMatch = css.match(/rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)/);
  if (rgbMatch) {
    return (parseInt(rgbMatch[1]) << 16) | (parseInt(rgbMatch[2]) << 8) | parseInt(rgbMatch[3]);
  }
  // Bare hex without # (unlikely but defensive)
  const bare = parseInt(css, 16);
  return isNaN(bare) ? 0xa1a1aa : bare;
}

function getNodeRadius(node, multiplier = 1.0) {
  return Math.max(4, Math.min(18, Math.sqrt((node.size || 100) / 50) + 3)) * multiplier;
}

// ── Organic breathing: asymmetric ease with per-node phase offset ──
// Returns 0-1 with fast rise, slow fall, brief hold at peak
function organicBreathe(now, period, nodeHash) {
  const phase = ((now / period) + (nodeHash || 0) * 0.618) % 1.0; // golden ratio offset
  // Asymmetric: fast rise (0-0.3), hold (0.3-0.4), slow fall (0.4-1.0)
  if (phase < 0.3) {
    const t = phase / 0.3;
    return t * t; // ease-in (accelerate up)
  } else if (phase < 0.4) {
    return 1.0; // hold at peak
  } else {
    const t = (phase - 0.4) / 0.6;
    return 1.0 - t * t * t; // ease-out cubic (slow descent)
  }
}

// Simple hash from string to 0-1 (for per-node phase offset)
function simpleHash(str) {
  let h = 0;
  for (let i = 0; i < (str?.length || 0); i++) h = ((h << 5) - h + str.charCodeAt(i)) | 0;
  return ((h & 0x7fffffff) % 1000) / 1000;
}

// ── Recursive cluster tree for hierarchical physics ──

function buildClusterTree(nodes) {
  const root = {
    dir: '_root', label: '(root)', depth: 0,
    parent: null, children: [], directNodes: [], allNodes: [],
    anchorX: 0, anchorY: 0, anchorRadius: 0,
  };
  const dirMap = new Map();
  dirMap.set('_root', root);

  function ensureDir(dirPath) {
    if (dirMap.has(dirPath)) return dirMap.get(dirPath);
    const parts = dirPath.split('/');
    const parentPath = parts.length > 1 ? parts.slice(0, -1).join('/') : '_root';
    const parent = ensureDir(parentPath);
    const cluster = {
      dir: dirPath,
      label: parts[parts.length - 1],
      depth: parts.length,
      parent,
      children: [],
      directNodes: [],
      allNodes: [],
      anchorX: 0, anchorY: 0, anchorRadius: 0,
    };
    parent.children.push(cluster);
    dirMap.set(dirPath, cluster);
    return cluster;
  }

  for (const node of nodes) {
    const dir = node.dir || '_root';
    const cluster = ensureDir(dir);
    cluster.directNodes.push(node);
  }

  function computeAllNodes(cluster) {
    cluster.allNodes = [...cluster.directNodes];
    for (const child of cluster.children) {
      computeAllNodes(child);
      cluster.allNodes.push(...child.allNodes);
    }
  }
  computeAllNodes(root);

  // Bottom-up collapse: clusters with < 2 total nodes merge into parent
  function collapseSmall(cluster) {
    for (const child of [...cluster.children]) collapseSmall(child);
    if (cluster.parent && cluster.allNodes.length < 2) {
      cluster.parent.directNodes.push(...cluster.directNodes);
      for (const child of cluster.children) {
        child.parent = cluster.parent;
        cluster.parent.children.push(child);
      }
      cluster.parent.children = cluster.parent.children.filter(c => c !== cluster);
      dirMap.delete(cluster.dir);
    }
  }
  collapseSmall(root);
  computeAllNodes(root);

  // Tag each node with its deepest cluster
  const nodeMap = new Map();
  function tagNodes(cluster) {
    for (const n of cluster.directNodes) {
      n._clusterDir = cluster.dir;
      n._clusterDepth = cluster.depth;
      nodeMap.set(n.id, cluster);
    }
    for (const child of cluster.children) tagNodes(child);
  }
  tagNodes(root);

  return { root, nodeMap, dirMap };
}

function computeRecursiveAnchors(cluster, cx, cy, budget) {
  cluster.anchorX = cx;
  cluster.anchorY = cy;
  cluster.anchorRadius = budget;

  const items = [];
  if (cluster.directNodes.length > 0) {
    items.push({ type: 'direct', weight: Math.sqrt(cluster.directNodes.length) });
  }
  for (const child of cluster.children) {
    items.push({ type: 'cluster', cluster: child, weight: Math.sqrt(child.allNodes.length) });
  }

  if (items.length === 0) return;
  if (items.length === 1 && items[0].type === 'cluster') {
    computeRecursiveAnchors(items[0].cluster, cx, cy, budget * 0.85);
    return;
  }

  const totalWeight = items.reduce((s, it) => s + it.weight, 0) || 1;
  const orbitRadius = Math.max(20, budget * 0.45);

  items.forEach((item, i) => {
    const angle = (2 * Math.PI * i) / items.length - Math.PI / 2;
    const itemCx = cx + Math.cos(angle) * orbitRadius;
    const itemCy = cy + Math.sin(angle) * orbitRadius;
    if (item.type === 'cluster') {
      const share = item.weight / totalWeight;
      const childBudget = Math.max(20, budget * 0.5 * share * items.length);
      computeRecursiveAnchors(item.cluster, itemCx, itemCy, childBudget);
    }
  });
}

function computeClusterGeo(cluster) {
  const nodes = cluster.allNodes;
  if (!nodes || nodes.length === 0) return { cx: 0, cy: 0, radius: 10, count: 0 };
  let sx = 0, sy = 0;
  for (const n of nodes) { sx += (n.x || 0); sy += (n.y || 0); }
  const cx = sx / nodes.length;
  const cy = sy / nodes.length;
  let maxDist = 0;
  for (const n of nodes) {
    const d = Math.sqrt(((n.x || 0) - cx) ** 2 + ((n.y || 0) - cy) ** 2);
    if (d > maxDist) maxDist = d;
  }
  return { cx, cy, radius: maxDist + 20, count: nodes.length };
}

export default function NeuralMap() {
  const graphData = useGraph(s => s.graphData);
  const fileActivity = useGraph(s => s.fileActivity);
  const tasks = useGraph(s => s.tasks);
  const teams = useGraph(s => s.teams);
  const sessions = useGraph(s => s.sessions);

  const containerRef = useRef(null);
  const [selectedNode, setSelectedNode] = useState(null);
  const [tooltip, setTooltip] = useState(null);
  const [contextMenu, setContextMenu] = useState(null);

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

  // ── File activity processing — unified matching ──
  // Resolves files to actual graph node IDs via:
  //   1. Exact file match (Read, Edit)
  //   2. Directory expansion — all children (Grep on directory)
  //   3. Parent directory fallback — nearest existing nodes (Write new file)
  //   4. workerLastFile fallback (Bash, thinking, empty files)
  useEffect(() => {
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
          if (st.nodeLayer) addNodeSprite(st, newNode, st.nodeLayer);

          // Start invisible, fade in
          const newSprite = st.nodeSprites.get(f);
          if (newSprite) {
            newSprite.container.alpha = 0;
            newSprite._fadeIn = Date.now();
          }

          // Add directory link to nearest sibling
          if (siblings.length > 0) {
            st.links.push({ source: siblings[0].id, target: newNode, _type: 'directory' });
          }

          // Pin existing nodes so only the new node moves, then unpin after settling
          const pinned = [];
          for (const n of st.nodes) {
            if (n !== newNode && n.fx == null) {
              n.fx = n.x;
              n.fy = n.y;
              pinned.push(n);
            }
          }
          if (st.simulation) {
            st.simulation.nodes(st.nodes);
            st.simulation.force('link')?.links(st.links);
            st.simulation.alpha(0.15).restart();
          }
          // Unpin after short settle (30 frames ~ 500ms)
          setTimeout(() => {
            for (const n of pinned) { n.fx = null; n.fy = null; }
          }, 500);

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

          activeNodes.current.set(nodeId, {
            color,
            intensity: effectiveIntensity,
            timestamp: nowMs,
            lastSeenAt: nowMs,
            taskId: activity.taskId,
            sessionId: activity.sessionId,
            taskName: activity.taskName,
            action: activity.action,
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
  }, [fileActivity]);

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
        st._clustersDirty = true; // redraw clusters with zoom-proportional alpha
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
          // Start node drag
          st._draggingNode = hitNode;
          st._dragStarted = false;
          // Low alpha = only connected nodes react, not the whole graph
          if (st.simulation) st.simulation.alphaTarget(0.05).restart();
          hitNode.fx = hitNode.x;
          hitNode.fy = hitNode.y;
        } else {
          // Start pan
          isPanning = true;
          panStart = { x: e.clientX, y: e.clientY };
          worldStart = { x: world.position.x, y: world.position.y };
        }
      });

      app.canvas.addEventListener('pointermove', (e) => {
        const cRect = app.canvas.getBoundingClientRect();
        const mx = e.clientX - cRect.left;
        const my = e.clientY - cRect.top;

        if (st._draggingNode) {
          // Drag node
          st._dragStarted = true;
          const worldPos = world.toLocal({ x: mx, y: my });
          st._draggingNode.fx = worldPos.x;
          st._draggingNode.fy = worldPos.y;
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
        } else {
          setTooltip(null);
          app.canvas.style.cursor = 'default';
        }

        if (prevHovered !== hoveredNodeId.current) {
          updateHoverState(st);
        }
      });

      const handlePointerUp = () => {
        if (st._draggingNode) {
          if (st.simulation) st.simulation.alphaTarget(0);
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
        isPanning = false;
      };

      app.canvas.addEventListener('pointerup', handlePointerUp);
      app.canvas.addEventListener('pointerleave', handlePointerUp);

      // ── Click detection (for empty space click to deselect) ──
      app.canvas.addEventListener('click', (e) => {
        if (st._dragStarted) return;
        const cRect = app.canvas.getBoundingClientRect();
        const mx = e.clientX - cRect.left;
        const my = e.clientY - cRect.top;
        const worldPos = world.toLocal({ x: mx, y: my });
        const node = findNodeAt(st, worldPos.x, worldPos.y, 15);
        if (!node) {
          setSelectedNode(null);
          setContextMenu(null);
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

      // ── Right-click: context menu ──
      app.canvas.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        const cRect = app.canvas.getBoundingClientRect();
        const mx = e.clientX - cRect.left;
        const my = e.clientY - cRect.top;
        const worldPos = world.toLocal({ x: mx, y: my });
        const node = findNodeAt(st, worldPos.x, worldPos.y, 15);
        if (node) {
          setContextMenu({ node, x: mx, y: my });
        } else {
          setContextMenu(null);
        }
      });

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

          // Simulation-driven entrance: tick the simulation each frame so physics
          // rules (hierarchy, containment, repulsion) shape the layout from the start
          if (st.simulation) {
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

        const simActive = st.simulation && st.simulation.alpha() > 0.001;
        const hasTrails = workerTrails.current.size > 0;
        const hasEffects = activeNodes.current.size > 0 || ripples.current.length > 0 || travelingParticles.current.length > 0 || hasTrails;

        if (simActive && !st._entranceActive) {
          // Node positions: every frame (Sprite property, cheap)
          for (const [, sprite] of st.nodeSprites) {
            sprite.container.position.set(sprite.node.x, sprite.node.y);
            // Smooth fade-in for newly inserted nodes
            if (sprite._fadeIn) {
              const fadeAge = (Date.now() - sprite._fadeIn) / 600; // 600ms fade
              if (fadeAge >= 1) {
                sprite.container.alpha = 1;
                delete sprite._fadeIn;
              } else {
                sprite.container.alpha = fadeAge * fadeAge; // ease-in quadratic
              }
            }
            // Smooth fade-out for deleted nodes
            if (sprite._fadeOut) {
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
          // Process pending removals
          if (st._pendingRemovals?.length > 0) {
            for (const id of st._pendingRemovals) {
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
            }
            if (st.simulation) {
              st.simulation.nodes(st.nodes);
              st.simulation.force('link')?.links(st.links);
            }
            st._pendingRemovals = [];
            st._linksDirty = true;
            st._clustersDirty = true;
          }
          // Links + cluster boundaries: throttled unless dragging (drag needs instant feedback)
          const isDragging = !!st._draggingNode;
          if (isDragging || tickCount % 5 === 0) {
            st._linksDirty = true;
            st._clustersDirty = true;
          }
        }

        // Flush dirty links (entrance, sim, or any other source)
        if (st._linksDirty) {
          updateLinkPositions(st);
        }

        // Activate hover animation when session is focused (from SessionCards hover)
        // Single getState() snapshot per tick — cached on st for updateFrame + updateHoverState
        st._storeSnapshot = useGraph.getState();
        const hasFocused = !!st._storeSnapshot.focusedSession;
        if (hasFocused && !hoverAnimating) hoverAnimating = true;

        if (hoverAnimating) {
          updateHoverState(st);
        }
        if (simActive || hasEffects || hoverAnimating || st._entranceActive || st._clustersDirty || st._linksDirty) {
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
      if (st._visibilityHandler) document.removeEventListener('visibilitychange', st._visibilityHandler);
      if (st._ro) st._ro.disconnect();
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

    if (st.simulation) st.simulation.stop();

    const graphRadius = Math.min(st.width, st.height) * 0.3;

    // ── Build recursive cluster tree ──
    const clusterTree = buildClusterTree(st.nodes);
    st.clusterTree = clusterTree;
    computeRecursiveAnchors(clusterTree.root, 0, 0, graphRadius);

    // Populate dirGroups from cluster tree (for boundary drawing + labels)
    const clusterGroups = {};
    (function populateGroups(cluster) {
      if (cluster.allNodes.length >= 2) {
        clusterGroups[cluster.dir] = { nodes: cluster.allNodes, depth: cluster.depth };
      }
      for (const child of cluster.children) populateGroups(child);
    })(clusterTree.root);
    dirGroups.current = clusterGroups;

    // Pre-position nodes near their cluster anchor
    for (const n of st.nodes) {
      if (n.x != null && n.y != null) continue;
      const cluster = clusterTree.nodeMap.get(n.id);
      if (cluster) {
        n.x = cluster.anchorX + (Math.random() - 0.5) * 30;
        n.y = cluster.anchorY + (Math.random() - 0.5) * 30;
      } else {
        n.x = (Math.random() - 0.5) * graphRadius;
        n.y = (Math.random() - 0.5) * graphRadius;
      }
    }

    // ── Unified hierarchy force: gravity + sibling repulsion + containment ──
    function forceHierarchy(alpha) {
      const geoCache = new Map();
      function getGeo(cluster) {
        if (geoCache.has(cluster.dir)) return geoCache.get(cluster.dir);
        const geo = computeClusterGeo(cluster);
        geoCache.set(cluster.dir, geo);
        return geo;
      }

      // 1. Cluster gravity: pull nodes toward their deepest cluster anchor
      const kGrav = alpha * 0.25;
      for (const n of st.nodes) {
        if (n.x == null) continue;
        const cluster = clusterTree.nodeMap.get(n.id);
        if (!cluster) continue;
        n.vx += (cluster.anchorX - n.x) * kGrav;
        n.vy += (cluster.anchorY - n.y) * kGrav;
      }

      // 2. Tree walk: sibling repulsion + containment + parent expansion
      function processCluster(cluster) {
        const siblings = cluster.children;

        // Sibling repulsion: same-parent clusters push apart (no overlap)
        if (siblings.length >= 2) {
          const kRepel = alpha * 0.4;
          for (let i = 0; i < siblings.length; i++) {
            for (let j = i + 1; j < siblings.length; j++) {
              const ga = getGeo(siblings[i]);
              const gb = getGeo(siblings[j]);
              if (ga.count < 2 || gb.count < 2) continue;
              const dx = gb.cx - ga.cx;
              const dy = gb.cy - ga.cy;
              const dist = Math.sqrt(dx * dx + dy * dy) || 1;
              const minDist = ga.radius + gb.radius + 25;
              if (dist >= minDist) continue;
              const force = (minDist - dist) * kRepel / dist;
              const fx = dx * force;
              const fy = dy * force;
              for (const n of siblings[i].allNodes) { n.vx -= fx; n.vy -= fy; }
              for (const n of siblings[j].allNodes) { n.vx += fx; n.vy += fy; }
            }
          }
        }

        // Containment: children must stay inside parent boundary
        // If exceeded: 70% pull child inward + 30% push parent outward (expansion)
        if (cluster.parent && cluster.allNodes.length >= 2) {
          const parentGeo = getGeo(cluster.parent);
          const childGeo = getGeo(cluster);
          const dx = childGeo.cx - parentGeo.cx;
          const dy = childGeo.cy - parentGeo.cy;
          const dist = Math.sqrt(dx * dx + dy * dy) || 0.001;
          const maxDist = Math.max(0, parentGeo.radius - childGeo.radius - 10);

          if (dist > maxDist) {
            const overshoot = dist - maxDist;
            const kContain = alpha * 0.6;
            const pull = overshoot * kContain / dist;
            const prefix = cluster.dir + '/';

            for (const n of cluster.allNodes) {
              n.vx -= dx * pull * 0.7;
              n.vy -= dy * pull * 0.7;
            }

            for (const n of cluster.parent.allNodes) {
              if (n._clusterDir !== cluster.dir && !(n._clusterDir || '').startsWith(prefix)) {
                n.vx += dx * pull * 0.3;
                n.vy += dy * pull * 0.3;
              }
            }
          }
        }

        for (const child of cluster.children) processCluster(child);
      }

      processCluster(clusterTree.root);
    }

    // Cache import edge count
    st.importEdgeCount = st.links.filter(l => l._type === 'import').length;

    // Build adjacency map for hover highlighting (import links only — matches visible edges)
    const adj = {};
    const showDirEdges = st.importEdgeCount === 0;
    for (const l of st.links) {
      // Only include links that are actually rendered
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

    // Links are drawn via Graphics dirty-flag (drawLinks), not Sprites

    st._clustersDirty = true;

    // Hub threshold: nodes with inDegree >= 4 act as gravitational centers
    const HUB_THRESHOLD = 4;

    st.simulation = d3Force.forceSimulation(st.nodes)
      .force('charge', d3Force.forceManyBody().strength(-80).distanceMax(300))
      .force('link', d3Force.forceLink(st.links).id(d => d.id)
        .distance(l => {
          if (l._type === 'directory') return 25;
          // Hub gravity: links to hub nodes are shorter → satellites cluster around the sun
          const targetDeg = l.target?.inDegree || l.target?.inDegree === 0 ? l.target.inDegree : 0;
          if (targetDeg >= HUB_THRESHOLD) {
            return Math.max(30, 80 - targetDeg * 5); // 80 → 30 as inDegree grows
          }
          return 80;
        })
        .strength(l => {
          if (l._type === 'directory') return 0.5;
          // Hub gravity: stronger bonds to hub nodes
          const targetDeg = l.target?.inDegree || 0;
          if (targetDeg >= HUB_THRESHOLD) {
            return Math.min(0.4, 0.1 + targetDeg * 0.03); // 0.1 → 0.4
          }
          return 0.1;
        }))
      .force('collision', d3Force.forceCollide()
        .radius(n => {
          const textW = (n.name || '').length * 3.5 + 10;
          const nodeR = getNodeRadius(n);
          return Math.max(nodeR + 12, textW / 2 + 8);
        })
        .strength(1.0).iterations(3))
      .force('hierarchy', forceHierarchy)
      .force('radial', d3Force.forceRadial(graphRadius, 0, 0).strength(0.05))
      .force('center', d3Force.forceCenter(0, 0).strength(0.02))
      .alphaDecay(0.03)
      .velocityDecay(0.4)
      .stop(); // Don't auto-run — we'll tick manually below

    // Run a short synchronous warm-up to get rough positions for zoom-to-fit
    for (let i = 0; i < 80; i++) {
      st.simulation.tick();
    }

    // Compute zoom-to-fit from warm-up positions (camera ready before animation)
    zoomToFit(st);

    // Reset positions near cluster anchors (tight start for physics-driven entrance)
    for (const n of st.nodes) {
      const cluster = clusterTree.nodeMap.get(n.id);
      if (cluster) {
        n.x = cluster.anchorX + (Math.random() - 0.5) * 15;
        n.y = cluster.anchorY + (Math.random() - 0.5) * 15;
      } else {
        n.x = (Math.random() - 0.5) * 20;
        n.y = (Math.random() - 0.5) * 20;
      }
      n.vx = 0;
      n.vy = 0;
    }

    // Position sprites at starting positions, invisible
    for (const [, sprite] of st.nodeSprites) {
      sprite.container.position.set(sprite.node.x, sprite.node.y);
      sprite.container.alpha = 0;
    }

    // Start entrance animation — simulation runs LIVE with physics rules
    st._entranceProgress = 0;
    st._entranceActive = true;
    st._clustersDirty = true;
    st._linksDirty = true;

    // Restart simulation with full alpha — forces drive the entrance animation
    st.simulation
      .alpha(1)
      .alphaTarget(0)
      .alphaDecay(0.015)
      .restart();
  }, [graphInput]);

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
      {tooltip && (
        <div className="node-tooltip-card" style={{
          position: 'absolute',
          left: tooltip.x,
          top: tooltip.y,
          pointerEvents: 'none',
          zIndex: 100,
        }}>
          {/* Header: colored accent + filename */}
          <div className="node-tooltip-accent" style={{ background: getNodeColor(tooltip.node) }} />
          <div className="node-tooltip-header">
            <span className="node-tooltip-dot" style={{ color: getNodeColor(tooltip.node) }}>{'\u25cf'}</span>
            <span className="node-tooltip-name">{tooltip.node.name}</span>
            <span className="node-tooltip-ext">{tooltip.node.ext}</span>
          </div>

          {/* Path */}
          <div className="node-tooltip-path">{tooltip.node.dir || '(root)'}</div>

          {/* Meta row: size + lines + git status */}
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

          {/* Image/SVG type indicator */}
          {['.png','.jpg','.jpeg','.gif','.webp','.bmp','.ico'].includes(tooltip.node.ext) && (
            <div className="node-tooltip-preview-badge">Image</div>
          )}
          {tooltip.node.ext === '.svg' && (
            <div className="node-tooltip-preview-badge">SVG</div>
          )}

          {/* Session activity on this node */}
          {(() => {
            // Collect all sessions that touched this file
            const activities = [];
            if (activeNodes.current) {
              const act = activeNodes.current.get(tooltip.node.id);
              if (act) activities.push(act);
            }
            // Also check recent fileActivity for historical touches
            const recentActs = [];
            const seen = new Set();
            for (let i = fileActivity.length - 1; i >= 0 && recentActs.length < 5; i--) {
              const a = fileActivity[i];
              if (a.files?.includes(tooltip.node.id) && !seen.has(a.sessionId)) {
                seen.add(a.sessionId);
                recentActs.push(a);
              }
            }
            if (recentActs.length === 0 && activities.length === 0) return null;
            const actionLabels = {
              read: 'read', edit: 'edited', write: 'wrote',
              glob: 'scanned', grep: 'searched', persisted: 'saved', commit: 'committed',
            };
            const allActs = recentActs.length > 0 ? recentActs : activities;
            return (
              <div className="node-tooltip-sessions">
                {allActs.map((act, i) => {
                  const wcm = workerColorMap.current;
                  const c = wcm?.get(act.taskId || act.sessionId) || wcm?.get(act.sessionId) || act.color || '#60a5fa';
                  return (
                    <div key={i} className="node-tooltip-session-row">
                      <span className="node-tooltip-session-dot" style={{ color: c }}>{'\u25cf'}</span>
                      <span className="node-tooltip-session-name">{act.taskName || `Claude (${(act.sessionId || '').slice(0, 6)})`}</span>
                      <span className="node-tooltip-session-action">{actionLabels[act.action] || act.action}</span>
                    </div>
                  );
                })}
              </div>
            );
          })()}
        </div>
      )}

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
    </div>
  );
}

// ── Create shared RenderTextures (once per app) ──
function createSharedTextures(app) {
  const texSize = 64; // Larger base texture for sharp rendering at high zoom
  const texRes = 4;   // 4x resolution → 256x256 actual pixels (sharp up to 8x zoom)

  // White circle texture — tint to any color
  const circleGfx = new Graphics();
  circleGfx.circle(texSize / 2, texSize / 2, texSize / 2 - 1);
  circleGfx.fill(0xffffff);
  const circleTexture = app.renderer.generateTexture({ target: circleGfx, resolution: texRes });
  circleGfx.destroy();

  // Glow texture — soft radial gradient (smooth edge, no hard boundary)
  const glowGfx = new Graphics();
  // Draw concentric circles with decreasing alpha for gradient effect
  const steps = 8;
  for (let i = steps; i > 0; i--) {
    const r = (texSize / 2 - 1) * (i / steps);
    const a = 0.35 * (1 - (i / steps) * (i / steps)); // quadratic falloff
    glowGfx.circle(texSize / 2, texSize / 2, r);
    glowGfx.fill({ color: 0xffffff, alpha: a });
  }
  const glowTexture = app.renderer.generateTexture({ target: glowGfx, resolution: texRes });
  glowGfx.destroy();

  // Ring texture — crisp border
  const ringGfx = new Graphics();
  ringGfx.circle(texSize / 2, texSize / 2, texSize / 2 - 3);
  ringGfx.stroke({ width: 2.5, color: 0xffffff });
  const ringTexture = app.renderer.generateTexture({ target: ringGfx, resolution: texRes });
  ringGfx.destroy();

  // Line texture
  const lineGfx = new Graphics();
  lineGfx.rect(0, 0, 4, 4);
  lineGfx.fill(0xffffff);
  const lineTexture = app.renderer.generateTexture({ target: lineGfx, resolution: 2 });
  lineGfx.destroy();

  return { circleTexture, glowTexture, ringTexture, lineTexture, texSize };
}

// ── Build PIXI sprite objects for each node ──
// ── Create a single node sprite and register it ──
function addNodeSprite(st, node, nodeLayer) {
  const { circleTexture, glowTexture, ringTexture, texSize } = st.sharedTextures;
  {
    const nodeR = getNodeRadius(node);
    const spriteScale = (nodeR * 2) / texSize;
    const container = new Container();

    // Glow sprite (behind node, invisible by default)
    const glow = new Sprite(glowTexture);
    glow.anchor.set(0.5);
    glow.scale.set(spriteScale * 2.5); // glow is larger than node
    glow.tint = 0x3b82f6;
    glow.alpha = 0;
    glow.visible = false;
    container.addChild(glow);

    // Team ownership ring (was gitRing — repurposed for team color border)
    const teamRing = new Sprite(ringTexture);
    teamRing.anchor.set(0.5);
    teamRing.scale.set(spriteScale * 1.3);
    teamRing.visible = false;
    container.addChild(teamRing);

    // Rival warning ring sprite
    const rivalRing = new Sprite(ringTexture);
    rivalRing.anchor.set(0.5);
    rivalRing.scale.set(spriteScale * 1.5);
    rivalRing.visible = false;
    container.addChild(rivalRing);

    // Committed border sprite
    const commitRing = new Sprite(ringTexture);
    commitRing.anchor.set(0.5);
    commitRing.scale.set(spriteScale * 1.2);
    commitRing.tint = 0x34d399;
    commitRing.alpha = 0.5;
    commitRing.visible = false;
    container.addChild(commitRing);

    // Node circle sprite (shared white texture, tinted to file color)
    const circle = new Sprite(circleTexture);
    circle.anchor.set(0.5);
    circle.scale.set(spriteScale);
    circle.tint = cssColorToHex(getNodeColor(node));
    container.addChild(circle);

    // Git status center text (M=modified, A=added, D=deleted, U=untracked, ?=unknown)
    const GIT_ABBR = { modified: 'M', staged: 'A', added: 'A', deleted: 'D', untracked: '?', renamed: 'R' };
    let gitLabel = null;
    if (node.gitStatus && node.gitStatus !== 'clean') {
      gitLabel = new BitmapText({
        text: GIT_ABBR[node.gitStatus] || '',
        style: { fontFamily: 'NodeLabel', fontSize: 48 },
      });
      gitLabel.anchor.set(0.5, 0.5);
      // Fit text cleanly inside node circle (small, crisp)
      const gitScale = Math.max(0.1, (nodeR * 0.6) / 48);
      gitLabel.scale.set(gitScale);
      gitLabel.tint = 0xffffff;
      gitLabel.alpha = 0.85;
      gitLabel.position.set(0, 0);
      container.addChild(gitLabel);
    }

    // Label — BitmapText from pre-rasterized atlas (no per-text texture, sharp at zoom)
    const label = new BitmapText({
      text: node.name || '',
      style: { fontFamily: 'NodeLabel', fontSize: 48 },
    });
    label.anchor.set(0.5, 0);
    label.scale.set(10 / 48);
    label.tint = cssColorToHex(getCssVar('--graph-label') || '#e4e4e7');
    label.position.set(0, nodeR + 4);
    container.addChild(label);

    // Detail + activity labels created lazily on zoom-in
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
}

function buildNodeSprites(st, nodes, nodeLayer) {
  st.nodeSprites.clear();
  if (!st.sharedTextures) {
    st.sharedTextures = createSharedTextures(st.app);
  }
  for (const node of nodes) {
    addNodeSprite(st, node, nodeLayer);
  }
}

// ── Find node near world-space coordinates ──
function findNodeAt(st, wx, wy, radius) {
  let closest = null;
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

// ── Update LOD visibility based on zoom scale ──
let lastLodBucket = -2;
function updateLOD(st) {
  const scale = st.world ? st.world.scale.x : 1;

  const bucket = scale < 0.12 ? -1 : scale < 0.4 ? 0 : scale < 0.7 ? 1 : scale < 1.5 ? 2 : scale < 2.5 ? 3 : 4;
  if (bucket === lastLodBucket) return;
  lastLodBucket = bucket;

  // Ultra-wide view: dots only, minimal labels
  const labelAlpha = scale < 0.12 ? 0 : Math.max(0, Math.min(1, (scale - 0.4) / 0.3));
  const showDetail = scale > 1.5;
  const dotScale = scale < 0.12 ? 0.25 : Math.max(0.5, Math.min(1.0, (scale - 0.3) / 0.4));

  for (const [, sprite] of st.nodeSprites) {
    sprite.circle.scale.set(dotScale * sprite._baseScale);
    sprite.label.alpha = Math.max(0.001, labelAlpha);

    // Lazy create/destroy detail labels to save GPU memory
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

// ── Update hover dimming state (smooth lerp) ──
let hoverAnimating = false;
function updateHoverState(st) {
  const hId = st._hoveredRef?.current;
  const neighbors = hId && st.adjacency?.[hId] ? st.adjacency[hId] : null;
  const hoverStore = st._storeSnapshot || useGraph.getState();
  const currentFocused = hoverStore.focusedSession;
  // Asymmetric easing: appearing = fast (0.15), disappearing = slow (0.05)
  let needsMore = false;

  // Find hovered node's directory for cluster highlighting
  const hoveredDir = hId ? st.nodeSprites.get(hId)?.node?.dir : null;

  // ── Session focus dimming: when a session card is hovered and no node is hovered ──
  if (currentFocused && !hId) {
    // Collect all nodes touched by this session (active nodes + last file + trails)
    const sessionNodeIds = new Set();
    if (st._activeNodesRef?.current) {
      for (const [nodeId, act] of st._activeNodesRef.current) {
        const actSid = act.sessionId || (act.taskId?.includes(':') ? act.taskId.split(':')[0] : act.taskId);
        if (actSid === currentFocused || act.taskId === currentFocused
            || act.taskId?.startsWith(currentFocused + ':')) {
          sessionNodeIds.add(nodeId);
        }
      }
    }
    if (st._workerLastFileRef?.current) {
      // Check all worker entries that belong to the focused session
      for (const [wId, nodeId] of st._workerLastFileRef.current) {
        const wSid = wId.includes(':') ? wId.split(':')[0] : wId;
        if (wSid === currentFocused) sessionNodeIds.add(nodeId);
      }
    }
    if (st._workerTrailsRef?.current) {
      for (const [wId, trail] of st._workerTrailsRef.current) {
        const wSid = wId.includes(':') ? wId.split(':')[0] : wId;
        if (wSid === currentFocused) {
          for (const entry of trail) sessionNodeIds.add(entry.nodeId || entry);
        }
      }
    }

    const sessionInfo = hoverStore.sessions?.get?.(currentFocused);
    const sessionColor = sessionInfo?.color || '#60a5fa';

    for (const [id, sprite] of st.nodeSprites) {
      const isSessionNode = sessionNodeIds.has(id);
      const targetAlpha = isSessionNode ? 1.0 : 0.008;
      const diff = targetAlpha - sprite.container.alpha;
      if (Math.abs(diff) > 0.005) {
        const speed = diff > 0 ? 0.15 : 0.05;
        sprite.container.alpha += diff * speed;
        needsMore = true;
      } else {
        sprite.container.alpha = targetAlpha;
      }
      // Boost glow on session nodes during hover
      if (isSessionNode && sprite.glow) {
        sprite.glow.visible = true;
        sprite.glow.tint = cssColorToHex(sessionColor);
        sprite.glow.alpha = Math.max(sprite.glow.alpha, 0.25);
        const boostScale = (sprite.nodeR * 2 + 20) / (st.sharedTextures?.texSize || 64);
        sprite.glow.scale.set(boostScale);
      }
    }

    // Dim edges during session focus
    if (st.linkGfx) {
      const targetLinkAlpha = 0.05;
      const edgeDiff = targetLinkAlpha - st.linkGfx.alpha;
      if (Math.abs(edgeDiff) > 0.005) {
        st.linkGfx.alpha += edgeDiff * 0.12;
        needsMore = true;
      }
    }
  } else {
    // No session focus — node hover dimming or restore to normal
    for (const [id, sprite] of st.nodeSprites) {
      let targetAlpha;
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
        const speed = diff > 0 ? 0.15 : 0.05;
        sprite.container.alpha += diff * speed;
        needsMore = true;
      } else {
        sprite.container.alpha = targetAlpha;
      }
    }

    // Restore edge alpha when no focus and no hover
    if (!hId && st.linkGfx) {
      const edgeDiff = 1.0 - st.linkGfx.alpha;
      if (Math.abs(edgeDiff) > 0.005) {
        st.linkGfx.alpha += edgeDiff * 0.04;
        needsMore = true;
      } else {
        st.linkGfx.alpha = 1.0;
      }
    }
  }

  // Highlight cluster labels: hovered node's cluster stays bright, others dim
  if (st.clusterLabels) {
    for (const [dir, lbl] of st.clusterLabels) {
      let targetLblAlpha;
      if (!hId && !currentFocused) {
        targetLblAlpha = lbl._baseAlpha || (isDarkTheme() ? 0.50 : 0.40); // restore natural
      } else if (currentFocused && !hId) {
        targetLblAlpha = 0.05; // dim during session focus
      } else if (hoveredDir && (dir === hoveredDir || hoveredDir.startsWith(dir + '/'))) {
        targetLblAlpha = 0.7; // Strong highlight for hovered cluster
      } else {
        targetLblAlpha = 0.03; // Nearly invisible
      }
      // Store base alpha for restoration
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

  // Mark whether hover animation needs to continue (ticker handles the loop)
  hoverAnimating = needsMore;
}

// ── Build link Sprites (one Sprite per link — no per-frame Graphics) ──
// ── Draw links using Graphics (dirty-flag: only when positions change) ──
function drawLinks(st) {
  if (!st.linkLayer) return; // Setup not done yet
  if (!st.linkGfx) {
    st.linkGfx = new Graphics();
    st.linkLayer.addChild(st.linkGfx);
  }
  st.linkGfx.clear();

  const showDirEdges = st.importEdgeCount === 0;
  const dark = isDarkTheme();
  const alpha = showDirEdges ? (dark ? 0.40 : 0.30) : (dark ? 0.50 : 0.40);

  for (const link of st.links) {
    if (link._type === 'directory' && !showDirEdges) continue;
    if (link._type === 'import' && showDirEdges) continue;
    const s = link.source, t = link.target;
    if (s.x == null || t.x == null) continue;
    st.linkGfx.moveTo(s.x, s.y);
    st.linkGfx.lineTo(t.x, t.y);
  }
  const edgeColor = cssColorToHex(getCssVar('--graph-edge-hex') || (dark ? '#a1a1aa' : '#71717a'));
  st.linkGfx.stroke({ width: 1.0, color: edgeColor, alpha });
}

function updateLinkPositions(st) {
  // Only redraw links when simulation is active (dirty flag)
  if (st._linksDirty) {
    st._linksDirty = false;
    drawLinks(st);
  }
}

// ── Main per-frame update ──
let _cleanupCounter = 0;
function updateFrame(st) {
  if (!st.world || !st.app || !st.nodes.length || st.destroyed) return;
  const now = Date.now();
  const scale = st.world.scale.x;
  const storeState = st._storeSnapshot || useGraph.getState();
  const currentFocused = storeState.focusedSession || storeState.focusedWorkerId;
  const showDirEdges = st.importEdgeCount === 0;
  const activeMap = st._activeNodesRef?.current;
  const dirGroupMap = st._dirGroupsRef?.current || {};
  const rippleList = st._ripplesRef?.current || [];
  const particleList = st._travelingParticlesRef?.current || [];
  const hId = st._hoveredRef?.current;

  // Batch cleanup of expired activeNodes every ~2 seconds (120 frames at 60fps)
  if (activeMap && ++_cleanupCounter >= 120) {
    _cleanupCounter = 0;
    for (const [nodeId, act] of activeMap) {
      const idleTime = (now - (act.lastSeenAt || act.timestamp)) / 1000;
      if (idleTime > 60) activeMap.delete(nodeId);
    }
  }

  // ── Update node positions from simulation ──
  for (const [id, sprite] of st.nodeSprites) {
    const node = sprite.node;
    if (node.x == null || node.y == null) continue;
    sprite.container.position.set(node.x, node.y);

    // Activity state
    const activity = activeMap?.get(node.id);
    let glowIntensity = 0;
    let glowColor = getNodeColor(node);
    let isCommitted = false;
    let rivalSeverity = null;

    if (activity) {
      // Rule 2: Decay based on idle time (since last event), not age since first event
      const idle = (now - (activity.lastSeenAt || activity.timestamp)) / 1000;
      // LIVE team color lookup
      const wcm = st._workerColorMapRef?.current;
      const sid = activity.sessionId || (activity.taskId?.includes(':') ? activity.taskId.split(':')[0] : activity.taskId);
      const liveTeamColor = wcm ? (wcm.get(activity.taskId) || wcm.get(sid)) : null;
      const workerColor = liveTeamColor || activity.color || '#60a5fa';
      const SYSTEM_ACTIONS = { 'rival-review': true, 'commit': true };
      const actColor = SYSTEM_ACTIONS[activity.action]
        ? (ACTION_COLORS[activity.action] || workerColor)
        : workerColor;
      // Scans: visible sweep, gradual fade
      const isScanAction = activity.action === 'glob' || activity.action === 'grep';
      const holdDuration = isScanAction ? 3 : 3;   // hold at full intensity
      const fadeDuration = isScanAction ? 8 : 12;   // smooth fade
      const residualDuration = isScanAction ? 20 : 60; // linger

      if (idle < holdDuration) {
        // Events still arriving (or just stopped) — hold full intensity
        glowIntensity = activity.intensity;
        glowColor = actColor;
      } else if (idle < holdDuration + fadeDuration) {
        // Fading after events stopped
        glowIntensity = Math.max(0.03, activity.intensity * (1 - (idle - holdDuration) / fadeDuration));
        glowColor = actColor;
      } else if (idle < residualDuration) {
        glowIntensity = 0.03 * (1 - (idle - holdDuration - fadeDuration) / (residualDuration - holdDuration - fadeDuration));
        glowColor = actColor;
      } else {
        activeMap.delete(node.id);
      }
      if (glowIntensity > 0 && currentFocused) {
        // Match: taskId is sessionId or sessionId:agentId — both belong to the focused session
        const belongsToFocused = activity.taskId === currentFocused
          || activity.taskId?.startsWith(currentFocused + ':')
          || activity.sessionId === currentFocused;
        if (!belongsToFocused) glowIntensity *= 0.15;
      }
      if (activity.action === 'commit') isCommitted = true;
      if (activity.rivalSeverity) rivalSeverity = activity.rivalSeverity;
    }

    // Continuous activity breathing — any running worker/session with heartbeat glows on its head node
    // Covers: thinking, text generation, tool result processing, gap between tools
    if (glowIntensity <= 0.1) {
      const wlf = st._workerLastFileRef?.current;
      const wcm = st._workerColorMapRef?.current;
      const heartbeats = storeState.workerHeartbeat || {};
      const thinkingWorkers = storeState.thinkingWorkers || {};
      const taskStore = storeState.tasks || {};
      const sessionsMap = storeState.sessions;

      if (wlf && wcm) {
        // Check active sessions (Extension mode)
        if (sessionsMap?.size > 0) {
          for (const [sId, session] of sessionsMap) {
            if (!session.isActive) continue;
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
              glowColor = wcm.get(sId) || session.color || '#60a5fa';
              break;
            }
          }
        }
        // Legacy: check monet_core tasks
        if (glowIntensity <= 0.1) {
          for (const [wId, task] of Object.entries(taskStore)) {
            if (task.state !== 'running') continue;
            const lastHB = heartbeats[wId] || 0;
            const isAlive = (now - lastHB) < 5000;
            const isThinking = thinkingWorkers[wId];
            if (!isAlive && !isThinking) continue;

            if (!wlf.has(wId) && st.nodeSprites && st.nodeSprites.size > 0) {
              let rootNode = null;
              for (const [nid, sp] of st.nodeSprites) {
                if (!sp.node.dir || sp.node.dir === '_root' || !sp.node.dir.includes('/')) {
                  rootNode = nid;
                  break;
                }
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

    // Glow effect — tiered intensity based on action type
    if (glowIntensity > 0) {
      sprite.glow.visible = true;
      sprite.glow.tint = cssColorToHex(glowColor);

      const isMutation = activity && (activity.action === 'edit' || activity.action === 'write');
      const isPersisted = activity && activity.action === 'persisted';
      const isRead = activity && activity.action === 'read';
      const isScanGlow = activity && (activity.action === 'glob' || activity.action === 'grep');

      // Tier 1: Edit/Write — strongest: large glow + node scale pulse
      // Tier 2: Read/Scan — medium: visible glow (scan = brief bright flash)
      // Tier 3: Heartbeat/residual — soft glow
      let alphaMultiplier, sizeBonus, nodePulse;
      const nHash = simpleHash(node.id);
      if (isMutation || isPersisted) {
        // Tier 1: organic pulse — fast swell, slow release
        const pulse = organicBreathe(now, 800, nHash);
        alphaMultiplier = 0.5 + pulse * 0.25;
        sizeBonus = 30;
        nodePulse = 1.0 + pulse * 0.3; // 1.0→1.3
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
      const targetGlowScale = (sprite.nodeR * 3 + sizeBonus + glowIntensity * 20) / (st.sharedTextures?.texSize || 64);
      // Smooth lerp for glow alpha and scale (prevents pop-in/pop-out)
      const glowLerp = 0.1;
      sprite.glow.alpha += (targetAlphaGlow - sprite.glow.alpha) * glowLerp;
      const curGS = sprite.glow.scale.x;
      sprite.glow.scale.set(curGS + (targetGlowScale - curGS) * glowLerp);
      // Node circle: scale pulse for mutations, lerped
      const currentDotScale = Math.max(0.5, Math.min(1.0, (scale - 0.3) / 0.4));
      const targetCircleScale = currentDotScale * sprite._baseScale * nodePulse;
      const curCS = sprite.circle.scale.x;
      sprite.circle.scale.set(curCS + (targetCircleScale - curCS) * glowLerp);
    } else {
      // Smooth fade out (not instant hide)
      if (sprite.glow.alpha > 0.01) {
        sprite.glow.alpha *= 0.9; // decay toward 0
        sprite.glow.scale.set(sprite.glow.scale.x * 0.95);
      } else {
        sprite.glow.visible = false;
        sprite.glow.alpha = 0;
      }
    }
    // Circle always shows file extension color
    sprite.circle.tint = cssColorToHex(getNodeColor(node));

    // ── Session/team ownership ring — colored circle around files being worked on ──
    {
      const wcm = st._workerColorMapRef?.current;
      const conflict = storeState.scopeConflicts?.[node.id];

      // Determine session/team color(s) for this node
      let teamColors = [];
      if (activity && activity.taskId && wcm) {
        // Get session color (taskId may be sessionId or sessionId:agentId)
        const sessionId = activity.taskId.includes(':') ? activity.taskId.split(':')[0] : activity.taskId;
        const c = wcm.get(activity.taskId) || wcm.get(sessionId);
        if (c) teamColors.push(c);
      }
      // Check if multiple sessions/teams touched this node (scope conflict)
      if (conflict && conflict.workers?.length >= 2 && wcm) {
        teamColors = conflict.workers.map(wId => wcm.get(wId) || '#60a5fa');
      }

      if (teamColors.length > 0 && glowIntensity > 0.05) {
        sprite.teamRing.visible = true;
        const ringScale = (sprite.nodeR * 2 + 8) / (st.sharedTextures?.texSize || 64);
        sprite.teamRing.scale.set(ringScale);

        if (teamColors.length >= 2) {
          // Multi-session conflict: alternate colors with organic pulse
          const phase = Math.floor(now / 400) % teamColors.length;
          sprite.teamRing.tint = cssColorToHex(teamColors[phase]);
          sprite.teamRing.alpha = 0.5 + organicBreathe(now, 600, simpleHash(node.id)) * 0.35;
        } else {
          // Single session: steady ring, alpha follows glow intensity
          sprite.teamRing.tint = cssColorToHex(teamColors[0]);
          sprite.teamRing.alpha = Math.min(0.7, glowIntensity * 0.8);
        }
      } else {
        // Smooth fade out for ring
        if (sprite.teamRing.alpha > 0.01) {
          sprite.teamRing.alpha *= 0.92;
        } else {
          sprite.teamRing.visible = false;
        }
      }
    }

    // Rival warning ring (pulsing)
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

    // Committed state border
    sprite.commitRing.visible = isCommitted;

    // Activity detail text (high zoom)
    if (scale > 2.0 && activity && glowIntensity > 0.1) {
      const actionLabels = {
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

    // Hovered node enlargement (relative to current LOD scale)
    const isHovered = node.id === hId;
    const hoverScale = isHovered ? 1.2 : 1.0;
    const currentDotScale = Math.max(0.5, Math.min(1.0, (scale - 0.3) / 0.4));
    sprite.circle.scale.set(currentDotScale * sprite._baseScale * hoverScale);

    // ── Session focus: dim entire node (circle + label) when another session is focused ──
    if (currentFocused) {
      const actSid = activity?.sessionId || activity?.taskId;
      const belongsToFocused = actSid === currentFocused
        || actSid?.startsWith(currentFocused + ':');
      const targetAlpha = belongsToFocused ? 1.0 : 0.08;
      // Smooth lerp
      sprite.container.alpha += (targetAlpha - sprite.container.alpha) * 0.12;
    } else if (sprite.container.alpha < 0.99) {
      // Restore: smooth fade back to full
      sprite.container.alpha += (1.0 - sprite.container.alpha) * 0.1;
    }
  }

  // ── Links are Sprite-based — positions updated via updateLinkPositions() in ticker ──

  // ── Draw cluster boundaries — recursive depth-aware (single pass) ──
  const clusterGfx = st.clusterGfx;
  if (clusterGfx && st._clustersDirty) {
    st._clustersDirty = false;
    clusterGfx.clear();
    for (const [dir, group] of Object.entries(dirGroupMap)) {
      if (group.nodes.length < 2) continue;
      let cx = 0, cy = 0, count = 0;
      for (const n of group.nodes) {
        if (n.x != null && n.y != null) { cx += n.x; cy += n.y; count++; }
      }
      if (count === 0) continue;
      cx /= count; cy /= count;
      let maxDist = 0;
      for (const n of group.nodes) {
        if (n.x != null && n.y != null) {
          const d = Math.sqrt((n.x - cx) ** 2 + (n.y - cy) ** 2);
          if (d > maxDist) maxDist = d;
        }
      }
      const depth = group.depth || 0;
      const padding = Math.max(15, 30 - depth * 3);
      const r = maxDist + padding;

      const clusterColor = cssColorToHex(ensureContrast(getDominantColor(group.nodes)));
      const baseAlpha = isDarkTheme() ? 0.35 : 0.30;
      // Zoom-proportional: deep clusters become more visible when zoomed in
      const zoomBoost = Math.max(0, Math.min(0.25, (scale - 0.5) * depth * 0.08));
      const clusterAlpha = Math.max(0.08, baseAlpha - depth * 0.05 + zoomBoost);
      const lineWidth = Math.max(0.5, 1.5 - depth * 0.15 + zoomBoost * 2) / scale;
      const dashLen = (4 + depth) / scale;
      drawDashedCircle(clusterGfx, cx, cy, r, clusterColor, clusterAlpha, lineWidth, dashLen);
    }
  }

  // ── Update cluster labels (recursive depth — WoW map-style size hierarchy) ──
  if (st.clusterLabelContainer) {
    const usedLabels = new Set();
    const baseLblAlpha = isDarkTheme() ? 0.50 : 0.40;

    // dirGroupMap already contains all hierarchy levels (populated from cluster tree)
    for (const [dir, group] of Object.entries(dirGroupMap)) {
      if (group.nodes.length < 2) continue;
      let cx = 0, cy = 0, count = 0;
      for (const n of group.nodes) {
        if (n.x != null && n.y != null) { cx += n.x; cy += n.y; count++; }
      }
      if (count === 0) continue;
      cx /= count; cy /= count;

      const labelText = dir === '_root' ? '(root)' : dir.split('/').pop();
      usedLabels.add(dir);

      // Recursive depth: exponential scale decay (continent → region → town → street)
      const depth = group.depth != null ? group.depth : (dir === '_root' ? 0 : dir.split('/').length - 1);
      const depthScale = Math.max(0.35, 2.5 * Math.pow(0.55, depth));
      const lblScale = (42 / 48) * depthScale;

      // Alpha: exponential decay with depth + zoom-proportional boost for deep clusters
      const depthDecay = Math.max(0.25, 1.4 * Math.pow(0.7, depth));
      const zoomLblBoost = depth > 0 ? Math.max(0, Math.min(0.6, (scale - 0.6) * depth * 0.12)) : 0;
      const depthAlpha = baseLblAlpha * Math.min(1.0, depthDecay + zoomLblBoost);
      const labelAlpha = Math.max(0, Math.min(depthAlpha, depthAlpha * (1 - Math.max(0, (0.5 - scale)) / 0.5)));

      // Color: top-level = theme color, deeper = dominant file color
      const isTopLevel = depth === 0 || dir === '_root';
      const clusterFill = isTopLevel
        ? (getCssVar('--graph-cluster-label') || '#a1a1aa')
        : ensureContrast(getDominantColor(group.nodes));

      let lbl = st.clusterLabels.get(dir);
      if (!lbl) {
        lbl = new BitmapText({
          text: labelText,
          style: { fontFamily: 'NodeLabel', fontSize: 48 },
        });
        lbl.tint = cssColorToHex(clusterFill);
        lbl.scale.set(lblScale);
        lbl.anchor.set(0.5, 0.5);
        lbl._dir = dir;
        lbl._depth = depth;
        st.clusterLabelContainer.addChild(lbl);
        st.clusterLabels.set(dir, lbl);
      } else {
        lbl.tint = cssColorToHex(clusterFill);
        lbl.scale.set(lblScale);
      }

      // Top-level labels offset above to avoid overlap with children
      const hasChildren = Object.keys(dirGroupMap).some(d => d !== dir && d.startsWith(dir + '/'));
      const yOffset = (depth === 0 && hasChildren) ? -(group.nodes.length > 5 ? 30 : 15) : 0;
      lbl.position.set(cx, cy + yOffset);
      lbl._baseAlpha = labelAlpha;
      if (!st._hoveredRef?.current) {
        // Smooth lerp toward target alpha (prevents jarring pop on zoom)
        const diff = labelAlpha - lbl.alpha;
        if (Math.abs(diff) > 0.005) {
          lbl.alpha += diff * 0.12;
        } else {
          lbl.alpha = labelAlpha;
        }
      }
      lbl.visible = lbl.alpha > 0.01 || (st._hoveredRef?.current != null);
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

  // ── Effects: ripples + traveling particles via Sprite pool (zero Graphics calls) ──
  if (st.effectPool && st.effectPool.length > 0) {
    // Reset all effect sprites
    for (const s of st.effectPool) s.visible = false;
    let poolIdx = 0;
    const texSize = (st.sharedTextures?.texSize || 64);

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
    const nodeMap = {};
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

      // Trail sprites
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

    // Cleanup expired + cap active count to prevent pool exhaustion
    if (st._ripplesRef?.current) {
      let r = st._ripplesRef.current.filter(r => (now - r.startTime) < 1500);
      if (r.length > 20) r = r.slice(-20); // keep newest
      st._ripplesRef.current = r;
    }
    if (st._travelingParticlesRef?.current) {
      let p = st._travelingParticlesRef.current.filter(p => (now - p.startTime) / p.duration <= 1);
      if (p.length > 10) p = p.slice(-10); // keep newest
      st._travelingParticlesRef.current = p;
    }
  }

  // ── Worker trail lines — PRIMARY visualization: trajectory + dash flow ──
  if (st.trailGfx && st._workerTrailsRef?.current) {
    st.trailGfx.clear();
    const trails = st._workerTrailsRef.current;
    const wcm = st._workerColorMapRef?.current;
    const tasks = storeState.tasks || {};
    const heartbeats = storeState.workerHeartbeat || {};
    const focTeamId = storeState.focusedTeam;

    for (const [taskId, trail] of trails) {
      if (trail.length < 2) continue;
      const taskState = tasks[taskId]?.state;
      // Completed = fully dismissed → skip (disband deletes trail entirely)
      if (taskState === 'completed') continue;

      const sessionId = taskId.includes(':') ? taskId.split(':')[0] : taskId;
      const colorStr = wcm?.get(taskId) || wcm?.get(sessionId) || '#60a5fa';
      const color = cssColorToHex(colorStr);
      const segCount = trail.length - 1;

      // Is this worker/session alive? (heartbeat within 5s, running task, or active session)
      const lastHB = heartbeats[taskId] || 0;
      const sessionInfo = storeState.sessions?.get?.(sessionId);
      const isAlive = (now - lastHB) < 5000 || taskState === 'running' || sessionInfo?.isActive;
      // Is this worker's team/session focused?
      const focusedSession = storeState.focusedSession;
      let isFocusedTeam = !focTeamId && !focusedSession; // no focus = all visible
      if (focusedSession) {
        isFocusedTeam = sessionId === focusedSession;
      } else if (focTeamId) {
        const focTeam = storeState.teams?.[focTeamId];
        isFocusedTeam = focTeam?.workers?.includes(taskId) || false;
      }
      const focusMult = isFocusedTeam ? 1.0 : 0.03; // nearly invisible non-focused trails

      for (let i = 0; i < segCount; i++) {
        const fromEntry = trail[i], toEntry = trail[i + 1];
        const fromId = fromEntry.nodeId || fromEntry;  // backward compat
        const toId = toEntry.nodeId || toEntry;
        const fromSprite = st.nodeSprites.get(fromId);
        const toSprite = st.nodeSprites.get(toId);
        if (!fromSprite || !toSprite) continue;
        const fn = fromSprite.node, tn = toSprite.node;
        if (fn.x == null || tn.x == null) continue;

        // Progressive reveal: new segments draw progressively over 400ms
        const addedAt = toEntry.addedAt || 0;
        const drawProgress = Math.min(1.0, (now - addedAt) / 400);
        if (drawProgress <= 0) continue;

        // Recency: newest segments are brighter and thicker
        const recency = (i + 1) / segCount;
        const segHash = simpleHash(fromId + toId);
        const breathe = isAlive ? organicBreathe(now, 2500, segHash) * 0.15 : 0;
        const baseAlpha = 0.15 + recency * 0.55;
        const alpha = Math.max(0.05, (baseAlpha + breathe) * focusMult);
        const width = 1.5 + recency * 2.5;

        // Interpolated endpoint for progressive drawing
        const fullDx = tn.x - fn.x, fullDy = tn.y - fn.y;
        const endX = fn.x + fullDx * drawProgress;
        const endY = fn.y + fullDy * drawProgress;

        // Solid glowing line (distinct from dashed cluster boundaries and thin node edges)
        // Outer glow pass (wider, more transparent)
        st.trailGfx.moveTo(fn.x, fn.y);
        st.trailGfx.lineTo(endX, endY);
        st.trailGfx.stroke({ width: width + 3, color, alpha: alpha * 0.2 });
        // Core line (solid, bright)
        st.trailGfx.moveTo(fn.x, fn.y);
        st.trailGfx.lineTo(endX, endY);
        st.trailGfx.stroke({ width, color, alpha });
      }

      // Head node marker: boost glow on trail's current position (never override circle color)
      const headEntry = trail[trail.length - 1];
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
}

// ── Get dominant file-type color for a group of nodes ──
function getDominantColor(nodes) {
  const counts = {};
  for (const n of nodes) {
    const c = getNodeColor(n);
    counts[c] = (counts[c] || 0) + 1;
  }
  let maxColor = getNodeFallbackColor(), maxCount = 0;
  for (const [c, count] of Object.entries(counts)) {
    if (count > maxCount) { maxColor = c; maxCount = count; }
  }
  return maxColor;
}

// ── Draw a dashed circle using line segments ──
function drawDashedCircle(gfx, cx, cy, radius, color, alpha, lineWidth, dashLen) {
  const circumference = 2 * Math.PI * radius;
  const segments = Math.max(8, Math.floor(circumference / (dashLen * 2)));
  const angleStep = (2 * Math.PI) / segments;

  for (let i = 0; i < segments; i++) {
    const a1 = i * angleStep;
    const a2 = a1 + angleStep * 0.5; // draw half, skip half
    gfx.moveTo(cx + Math.cos(a1) * radius, cy + Math.sin(a1) * radius);
    // Draw arc approximation with small line
    const steps = 4;
    for (let s = 1; s <= steps; s++) {
      const a = a1 + (a2 - a1) * (s / steps);
      gfx.lineTo(cx + Math.cos(a) * radius, cy + Math.sin(a) * radius);
    }
  }
  gfx.stroke({ width: lineWidth, color, alpha });
}

// ── Programmatic zoom-to-fit ──
function zoomToFit(st) {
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
  updateLOD(st);
}
