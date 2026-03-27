/**
 * graph-builder.ts — Project file graph data generator.
 *
 * Scans project files (respecting .gitignore), parses import/require
 * relationships, and builds a graph structure for the Neural Map.
 *
 * Ported from monet-core lib/project-graph.js → TypeScript, no external deps.
 */

import * as fs from 'fs';
import * as path from 'path';
import { execSync } from 'child_process';
import { GraphData, GraphNode, GraphEdge, GraphCluster } from './types';

// ── Default ignore patterns ──

const DEFAULT_IGNORE = [
  'node_modules', '.git', '.monet', '.claude', 'dist', 'build', '.build',
  '.next', '.nuxt', '.svelte-kit', '__pycache__', '.pytest_cache',
  'venv', '.venv', 'target', 'Pods',
  '.DS_Store', 'Thumbs.db', '.idea',
  'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml',
];

// ── Import patterns by language ──

const IMPORT_PATTERNS: Record<string, RegExp[]> = {
  js: [
    /import\s+(?:[\w{}\s*,]+\s+from\s+)?['"](.+?)['"]/g,
    /require\s*\(\s*['"](.+?)['"]\s*\)/g,
    /export\s+.*?\s+from\s+['"](.+?)['"]/g,
  ],
  ts: [
    /import\s+(?:[\w{}\s*,]+\s+from\s+)?['"](.+?)['"]/g,
    /require\s*\(\s*['"](.+?)['"]\s*\)/g,
    /export\s+.*?\s+from\s+['"](.+?)['"]/g,
  ],
  py: [
    /from\s+(\S+)\s+import/g,
    /import\s+(\S+)/g,
  ],
  css: [
    /@import\s+['"](.+?)['"]/g,
    /@import\s+url\(['"](.+?)['"]\)/g,
  ],
};

// ── File type classification ──

const FILE_TYPES: Record<string, string> = {
  '.js': 'javascript', '.jsx': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript',
  '.ts': 'typescript', '.tsx': 'typescript',
  '.py': 'python',
  '.css': 'style', '.scss': 'style', '.less': 'style',
  '.html': 'markup', '.htm': 'markup', '.vue': 'markup', '.svelte': 'markup',
  '.json': 'config', '.yaml': 'config', '.yml': 'config', '.toml': 'config',
  '.ini': 'config', '.cfg': 'config', '.env': 'config',
  '.tf': 'config', '.hcl': 'config', '.proto': 'config',
  '.md': 'doc', '.txt': 'doc', '.rst': 'doc',
  '.sh': 'script', '.bash': 'script', '.zsh': 'script',
  '.go': 'go', '.rs': 'rust', '.rb': 'ruby', '.java': 'java',
  '.swift': 'swift', '.kt': 'kotlin', '.dart': 'dart',
  '.c': 'c', '.cpp': 'c', '.h': 'c', '.hpp': 'c',
  '.php': 'php', '.lua': 'lua', '.r': 'r', '.R': 'r',
  '.scala': 'scala', '.zig': 'zig', '.nim': 'nim',
  '.ex': 'elixir', '.exs': 'elixir', '.erl': 'erlang',
  '.cs': 'csharp', '.fs': 'fsharp', '.fsx': 'fsharp',
  '.sql': 'sql', '.graphql': 'graphql', '.gql': 'graphql',
  '.xml': 'markup', '.svg': 'markup',
  '.dockerfile': 'config', '.Dockerfile': 'config',
  '.lock': 'config', '.wasm': 'wasm',
};

// ── .gitignore parser ──

interface GitignoreRule {
  test: (relPath: string) => boolean;
  negated: boolean;
}

function parseGitignore(gitignorePath: string): GitignoreRule[] {
  if (!fs.existsSync(gitignorePath)) return [];
  try {
    const lines = fs.readFileSync(gitignorePath, 'utf-8')
      .split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#'));

    return lines.map(pattern => {
      const isNegated = pattern.startsWith('!');
      const isDir = pattern.endsWith('/');
      let p = isNegated ? pattern.slice(1) : pattern;
      if (isDir) p = p.slice(0, -1);

      let regex = p
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*\*/g, '{{GLOBSTAR}}')
        .replace(/\*/g, '[^/]*')
        .replace(/\?/g, '[^/]')
        .replace(/\{\{GLOBSTAR\}\}/g, '.*');

      if (!p.includes('/')) {
        regex = `(^|/)${regex}(${isDir ? '/' : '($|/)'})`;
      } else {
        regex = `^${regex}`;
      }

      const re = new RegExp(regex);
      return { test: (relPath: string) => re.test(relPath), negated: isNegated };
    });
  } catch { return []; }
}

function isIgnored(relativePath: string, rules: GitignoreRule[]): boolean {
  const parts = relativePath.split('/');
  for (const part of parts) {
    if (DEFAULT_IGNORE.includes(part)) return true;
    if (part.startsWith('.') && part !== '.') return true;
  }
  let ignored = false;
  for (const rule of rules) {
    if (rule.test(relativePath)) ignored = !rule.negated;
  }
  return ignored;
}

// ── File scanner ──

interface ScannedFile {
  path: string;
  name: string;
  dir: string;
  ext: string;
  size: number;
  type: string;
  lineCount?: number;
}

function scanProjectFiles(projectPath: string, maxFiles = 5000, maxDepth = 10): { files: ScannedFile[]; dirs: string[] } {
  const rules = parseGitignore(path.join(projectPath, '.gitignore'));
  const files: ScannedFile[] = [];
  const dirs = new Set<string>();
  let count = 0;

  function walk(dir: string, depth: number): void {
    if (depth > maxDepth || count >= maxFiles) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }

    for (const entry of entries) {
      if (count >= maxFiles) break;
      const fullPath = path.join(dir, entry.name);
      const relPath = path.relative(projectPath, fullPath);
      if (isIgnored(relPath, rules)) continue;

      if (entry.isDirectory()) {
        dirs.add(relPath);
        walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        let size = 0;
        try { size = fs.statSync(fullPath).size; } catch {}
        // Count lines for text files (skip binary/large files)
        let lineCount: number | undefined;
        const textTypes = ['javascript','typescript','python','style','markup','config','doc','script',
          'go','rust','ruby','java','swift','kotlin','dart','c','php','lua','r','scala','zig','nim',
          'elixir','erlang','csharp','fsharp','sql','graphql'];
        const fileType = FILE_TYPES[ext] || 'other';
        if (textTypes.includes(fileType) && size < 500_000) {
          try {
            const content = fs.readFileSync(fullPath, 'utf-8');
            lineCount = content.split('\n').length;
          } catch {}
        }
        files.push({
          path: relPath, name: entry.name,
          dir: path.dirname(relPath) === '.' ? '' : path.dirname(relPath),
          ext, size, type: fileType, lineCount,
        });
        count++;
      }
    }
  }

  walk(projectPath, 0);
  return { files, dirs: [...dirs] };
}

// ── Import parser ──

function parseImports(filePath: string, projectPath: string): string[] {
  const ext = path.extname(filePath).toLowerCase();
  let lang: string | null = null;
  if (['.js', '.jsx', '.mjs', '.cjs'].includes(ext)) lang = 'js';
  else if (['.ts', '.tsx'].includes(ext)) lang = 'ts';
  else if (ext === '.py') lang = 'py';
  else if (['.css', '.scss', '.less'].includes(ext)) lang = 'css';
  else return [];

  const patterns = IMPORT_PATTERNS[lang];
  if (!patterns) return [];

  let content: string;
  try { content = fs.readFileSync(filePath, 'utf-8'); } catch { return []; }

  const imports = new Set<string>();
  const fileDir = path.dirname(filePath);

  for (const pattern of patterns) {
    const regex = new RegExp(pattern.source, pattern.flags);
    let match: RegExpExecArray | null;
    while ((match = regex.exec(content)) !== null) {
      const importPath = match[1];
      if (!importPath) continue;

      if ((lang === 'js' || lang === 'ts') && !importPath.startsWith('.') && !importPath.startsWith('/')) continue;
      if (lang === 'py' && !importPath.startsWith('.')) continue;

      const resolved = resolveImportPath(importPath, fileDir, projectPath, lang);
      if (resolved) imports.add(resolved);
    }
  }
  return [...imports];
}

function resolveImportPath(importPath: string, fileDir: string, projectPath: string, lang: string): string | null {
  if (lang === 'py') {
    const pyPath = importPath.replace(/\./g, '/');
    for (const c of [pyPath + '.py', path.join(pyPath, '__init__.py')]) {
      const abs = path.resolve(fileDir, c);
      if (fs.existsSync(abs)) return path.relative(projectPath, abs);
    }
    return null;
  }

  const candidates = [
    importPath, importPath + '.js', importPath + '.jsx',
    importPath + '.ts', importPath + '.tsx', importPath + '.mjs',
    importPath + '.css', importPath + '.scss',
    path.join(importPath, 'index.js'), path.join(importPath, 'index.jsx'),
    path.join(importPath, 'index.ts'), path.join(importPath, 'index.tsx'),
  ];

  for (const c of candidates) {
    const abs = path.resolve(fileDir, c);
    if (fs.existsSync(abs)) return path.relative(projectPath, abs);
  }
  return null;
}

// ── Git status ──

function getGitStatus(projectPath: string): Record<string, string> {
  try {
    const output = execSync('git status --porcelain', {
      cwd: projectPath, encoding: 'utf-8', timeout: 5000,
    });
    const status: Record<string, string> = {};
    for (const line of output.split('\n')) {
      if (!line.trim()) continue;
      const code = line.substring(0, 2);
      const filePath = line.substring(3).trim();
      const actualPath = filePath.includes(' -> ') ? filePath.split(' -> ')[1] : filePath;
      if (code === '??') status[actualPath] = 'untracked';
      else if ('MADR'.includes(code[0])) status[actualPath] = 'staged';
      else if ('MD'.includes(code[1])) status[actualPath] = 'modified';
    }
    return status;
  } catch { return {}; }
}

// ── Main: build graph ──

export function buildProjectGraph(projectPath: string): GraphData {
  const { files } = scanProjectFiles(projectPath);
  const fileSet = new Set(files.map(f => f.path));

  const nodes: GraphNode[] = files.map(f => ({
    id: f.path, name: f.name,
    dir: f.dir, ext: f.ext, size: f.size, type: f.type,
    lineCount: f.lineCount,
  }));

  const edges: GraphEdge[] = [];
  const edgeSet = new Set<string>();

  for (const file of files) {
    const absPath = path.join(projectPath, file.path);
    const imports = parseImports(absPath, projectPath);
    for (const imp of imports) {
      if (fileSet.has(imp) && imp !== file.path) {
        const key = `${file.path}→${imp}`;
        if (!edgeSet.has(key)) {
          edgeSet.add(key);
          edges.push({ source: file.path, target: imp, type: 'import' });
        }
      }
    }
  }

  // Compute inDegree (how many files import this file)
  const inDegreeMap = new Map<string, number>();
  for (const edge of edges) {
    inDegreeMap.set(edge.target, (inDegreeMap.get(edge.target) || 0) + 1);
  }
  for (const node of nodes) {
    (node as any).inDegree = inDegreeMap.get(node.id) || 0;
  }

  const clusterMap = new Map<string, GraphCluster>();
  for (const file of files) {
    const dir = file.dir || '(root)';
    if (!clusterMap.has(dir)) {
      clusterMap.set(dir, { id: dir, dir: file.dir, label: dir, fileCount: 0 });
    }
    clusterMap.get(dir)!.fileCount++;
  }

  // Annotate with git status
  const gitStatus = getGitStatus(projectPath);
  for (const node of nodes) {
    (node as any).gitStatus = gitStatus[node.id] || 'clean';
  }

  return { nodes, edges, clusters: [...clusterMap.values()] };
}
