/**
 * colors.ts — Color constants, theme detection, and color utilities for Neural Map.
 */

// ── GitHub Linguist standard colors (by file extension) ──

export const EXT_COLORS: Record<string, string> = {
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

export const TYPE_COLORS: Record<string, string | null> = {
  javascript: '#f1e05a', typescript: '#3178c6', python: '#3572A5',
  style: '#663399', markup: '#e34c26', config: '#6e7681',
  doc: '#083fa1', script: '#89e051', go: '#00ADD8', rust: '#dea584',
  ruby: '#701516', java: '#b07219', swift: '#F05138', kotlin: '#A97BFF',
  dart: '#00B4AB', c: '#555555', other: null,
};

export const WORKER_COLORS = [
  '#3b82f6', '#8b5cf6', '#f59e0b', '#ef4444',
  '#10b981', '#ec4899', '#06b6d4', '#f97316',
];

export const ACTION_COLORS: Record<string, string> = {
  read: '#3b82f6',
  edit: '#f59e0b',
  write: '#eab308',
  glob: '#06b6d4',
  grep: '#06b6d4',
  bash: '#ef4444',
  persisted: '#10b981',
  commit: '#d4af37',
  'rival-review': '#8b5cf6',
};

// ── Theme-adaptive color utilities ──

export function getCssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

export function hexToRgb(hex: string) {
  const c = hex.startsWith('#') ? hex.slice(1) : hex;
  const full = c.length === 3 ? c[0]+c[0]+c[1]+c[1]+c[2]+c[2] : c;
  const v = parseInt(full, 16);
  return { r: (v >> 16) & 255, g: (v >> 8) & 255, b: v & 255 };
}

export function rgbToHsl(r: number, g: number, b: number) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l };
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h: number;
  if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
  else if (max === g) h = ((b - r) / d + 2) / 6;
  else h = ((r - g) / d + 4) / 6;
  return { h, s, l };
}

export function hslToHex(h: number, s: number, l: number): string {
  const hue2rgb = (p: number, q: number, t: number) => {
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
  const toHex = (v: number) => Math.round(v * 255).toString(16).padStart(2, '0');
  return '#' + toHex(r) + toHex(g) + toHex(b);
}

let _isDarkTheme: boolean | null = null;
let _bgLuminance = 0;

export function isDarkTheme(): boolean {
  if (_isDarkTheme != null) return _isDarkTheme;
  refreshThemeState();
  return _isDarkTheme!;
}

export function refreshThemeState() {
  const bodyClass = document.body.className || '';
  if (bodyClass.includes('vscode-dark') || bodyClass.includes('vscode-high-contrast')) {
    _isDarkTheme = true;
  } else if (bodyClass.includes('vscode-light')) {
    _isDarkTheme = false;
  } else {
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
  const _themeObserver = new MutationObserver(() => { _isDarkTheme = null; });
  if (document.body) {
    _themeObserver.observe(document.body, { attributes: true, attributeFilter: ['class'] });
  }
}

export function ensureContrast(hexColor: string): string {
  const rgb = hexToRgb(hexColor);
  const hsl = rgbToHsl(rgb.r, rgb.g, rgb.b);
  const dark = isDarkTheme();
  if (dark) {
    if (hsl.l < 0.45) {
      hsl.l = 0.45 + (hsl.l * 0.2);
      hsl.s = Math.min(1, hsl.s * 1.15);
    }
  } else {
    if (hsl.l > 0.60) {
      hsl.l = 0.60 - ((1 - hsl.l) * 0.1);
      hsl.s = Math.min(1, hsl.s * 1.1);
    }
  }
  return hslToHex(hsl.h, hsl.s, hsl.l);
}

export function getNodeFallbackColor(): string {
  return getCssVar('--graph-node-fallback') || (isDarkTheme() ? '#a1a1aa' : '#71717a');
}

export function getNodeColor(node: any): string {
  const raw = EXT_COLORS[node.ext] || TYPE_COLORS[node.type] || getNodeFallbackColor();
  return ensureContrast(raw);
}

export function hexAlpha(intensity: number): string {
  return Math.round(Math.min(1, Math.max(0, intensity)) * 255)
    .toString(16).padStart(2, '0');
}

const _hexCache = new Map<string, number>();

export function cssColorToHex(css: string): number {
  if (!css || typeof css !== 'string') return 0xa1a1aa;
  const cached = _hexCache.get(css);
  if (cached !== undefined) return cached;

  let result: number;
  if (css.startsWith('#')) {
    const c = css.slice(1);
    const parsed = parseInt(c.length === 3
      ? c[0]+c[0]+c[1]+c[1]+c[2]+c[2]
      : c, 16);
    result = isNaN(parsed) ? 0xa1a1aa : parsed;
  } else {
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
      result = ((Math.round((r + m) * 255) << 16) | (Math.round((g + m) * 255) << 8) | Math.round((b + m) * 255));
    } else {
      const rgbMatch = css.match(/rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)/);
      if (rgbMatch) {
        result = (parseInt(rgbMatch[1]) << 16) | (parseInt(rgbMatch[2]) << 8) | parseInt(rgbMatch[3]);
      } else {
        const bare = parseInt(css, 16);
        result = isNaN(bare) ? 0xa1a1aa : bare;
      }
    }
  }

  _hexCache.set(css, result);
  return result;
}

export function getNodeRadius(node: any, multiplier = 1.0): number {
  return Math.max(4, Math.min(18, Math.sqrt((node.size || 100) / 50) + 3)) * multiplier;
}

// ── Organic breathing: asymmetric ease with per-node phase offset ──
export function organicBreathe(now: number, period: number, nodeHash: number): number {
  const phase = ((now / period) + (nodeHash || 0) * 0.618) % 1.0;
  if (phase < 0.3) {
    const t = phase / 0.3;
    return t * t;
  } else if (phase < 0.4) {
    return 1.0;
  } else {
    const t = (phase - 0.4) / 0.6;
    return 1.0 - t * t * t;
  }
}

export function simpleHash(str: string): number {
  let h = 0;
  for (let i = 0; i < (str?.length || 0); i++) h = ((h << 5) - h + str.charCodeAt(i)) | 0;
  return ((h & 0x7fffffff) % 1000) / 1000;
}

/** Hermite smoothstep: 0→1 over [edge0, edge1] */
export function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

export function getDominantColor(nodes: any[]): string {
  const counts: Record<string, number> = {};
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
