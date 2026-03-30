/**
 * extension.ts — Monet Neural Map VSCode Extension entry point.
 *
 * Orchestrates:
 * 1. WebView panel (Neural Map rendering via PixiJS)
 * 2. Hook server (receives Claude Code PostToolUse events)
 * 3. JSONL watcher (fallback: watches session files directly)
 * 4. Graph builder (scans project files + import relationships)
 */

import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { HookServer } from './hook-server';
import { JsonlWatcher } from './jsonl-watcher';
import { buildProjectGraph } from './graph-builder';
import { ExtToWebMessage, WebToExtMessage, FileActivity, EditConflict, PermissionAlert } from './types';

let currentPanel: vscode.WebviewPanel | undefined;
let hookServer: HookServer | undefined;
let jsonlWatcher: JsonlWatcher | undefined;
let fileWatchers: vscode.Disposable[] = [];
// Module-level: tracks sessions registered with WebView (reset on WebView reload)
let knownSessions = new Set<string>();

// ── Phase 2: Edit Conflict tracking ──
// filePath → Map<sessionId, lastEditTimestamp>
const activeEdits = new Map<string, Map<string, number>>();
const EDIT_CONFLICT_DECAY_MS = 30_000;
let conflictCleanupTimer: ReturnType<typeof setInterval> | undefined;

// ── Phase 2: Permission Alert tracking ──
// toolUseId → PermissionAlert
const pendingPermissions = new Map<string, PermissionAlert>();
const PERMISSION_WAIT_MS = 5_000;

export function activate(context: vscode.ExtensionContext) {
  console.log('[Monet] Extension activating...');

  // Register command: Show Neural Map
  const showCmd = vscode.commands.registerCommand('monet.showNeuralMap', () => {
    showNeuralMap(context);
  });
  context.subscriptions.push(showCmd);

  // Register command: Setup Claude Code Hooks
  const setupCmd = vscode.commands.registerCommand('monet.setupHooks', () => {
    setupClaudeHooks();
  });
  context.subscriptions.push(setupCmd);

  // Auto-show if workspace has .claude/ directory (Claude Code is likely in use)
  const workspacePath = getWorkspacePath();
  if (workspacePath) {
    const claudeDir = path.join(workspacePath, '.claude');
    if (fs.existsSync(claudeDir)) {
      showNeuralMap(context);
    }
  }

  console.log('[Monet] Extension activated.');
}

export function deactivate() {
  // DO NOT call cleanupHooks() here — it removes hooks from settings.json,
  // which breaks external CLI sessions that cache hooks at startup.
  // Hooks are cleaned up and re-registered in autoRegisterHooks() instead.
  hookServer?.stop();
  jsonlWatcher?.stop();
  currentPanel?.dispose();
}

// ============================================================
// Neural Map WebView Panel
// ============================================================

function showNeuralMap(context: vscode.ExtensionContext) {
  if (currentPanel) {
    currentPanel.reveal(vscode.ViewColumn.Beside);
    return;
  }

  const iconUri = vscode.Uri.joinPath(context.extensionUri, 'monet_icon.png');

  currentPanel = vscode.window.createWebviewPanel(
    'monetNeuralMap',
    'Monet — Neural Map',
    vscode.ViewColumn.Beside,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [
        vscode.Uri.joinPath(context.extensionUri, 'media'),
      ],
    }
  );

  currentPanel.iconPath = {
    light: iconUri,
    dark: iconUri,
  };

  currentPanel.webview.html = getWebviewHtml(currentPanel.webview, context.extensionUri);

  // Handle messages from WebView
  currentPanel.webview.onDidReceiveMessage(
    (msg: WebToExtMessage) => handleWebViewMessage(msg, context),
    undefined,
    context.subscriptions
  );

  // Cleanup on dispose
  currentPanel.onDidDispose(() => {
    currentPanel = undefined;
    cleanupHooks();
    hookServer?.stop();
    jsonlWatcher?.stop();
    fileWatchers.forEach(w => w.dispose());
    fileWatchers = [];
  }, null, context.subscriptions);

  // Start data sources (graph sent when WebView reports 'ready')
  startDataSources(false);

  // ── Real-time file system monitoring ──
  setupFileWatchers(context);

  // ── Dev: auto-reload WebView when media/webview.js rebuilds ──
  watchWebviewBuild(context);
}

// ============================================================
// Data Sources: Hooks + JSONL
// ============================================================

async function startDataSources(sendGraphImmediately = true) {
  const workspacePath = getWorkspacePath() || '';

  /** Filter: only accept events from sessions working in THIS project */
  function isThisProject(cwd?: string): boolean {
    if (!workspacePath) return true; // no workspace → accept all
    if (!cwd) return false; // no cwd info → reject (defer to first tool use with cwd)
    const norm = (p: string) => p.replace(/\/+$/, '');
    return norm(cwd).startsWith(norm(workspacePath));
  }

  /** Auto-register a session on first activity (catches pre-existing sessions) */
  function ensureSession(sessionId: string): void {
    // filesystem/editor are internal watchers, not Claude sessions
    if (sessionId === 'filesystem' || sessionId === 'editor') return;
    if (knownSessions.has(sessionId)) return;
    knownSessions.add(sessionId);
    postToWebView({ type: 'session-start', data: {
      id: sessionId, projectPath: workspacePath,
      startedAt: Date.now(), isActive: true, subAgents: [],
    }});
  }

  const onActivity = (activity: FileActivity) => {
    ensureSession(activity.sessionId);
    postToWebView({ type: 'file-activity', data: activity });
    // Edit conflict tracking
    if (activity.action === 'edit' || activity.action === 'write') {
      trackEditConflict(activity);
    }
  };

  // 1. Start hook server
  hookServer = new HookServer(
    (activity) => {
      onActivity(activity);
    },
    (event) => {
      if (event.type === 'start') {
        knownSessions.add(event.sessionId);
        postToWebView({ type: 'session-start', data: {
          id: event.sessionId, projectPath: workspacePath,
          startedAt: Date.now(), isActive: true, subAgents: [],
        }});
      } else if (event.type === 'end') {
        postToWebView({ type: 'session-end', data: { sessionId: event.sessionId } });
        jsonlWatcher?.endSession(event.sessionId);
        // Clean up edit conflicts for ended session
        cleanupSessionEdits(event.sessionId);
      } else if (event.type === 'thinking') {
        postToWebView({ type: 'thinking', data: { sessionId: event.sessionId } });
      }
    },
    // Permission tracking callback
    (event) => {
      if (event.type === 'pre') {
        const alert: PermissionAlert = {
          sessionId: event.sessionId,
          toolName: event.toolName,
          toolUseId: event.toolUseId,
          filePath: event.filePath,
          startedAt: Date.now(),
          resolved: false,
        };
        pendingPermissions.set(event.toolUseId, alert);
        // After PERMISSION_WAIT_MS, if still pending → notify WebView
        setTimeout(() => {
          const p = pendingPermissions.get(event.toolUseId);
          if (p && !p.resolved) {
            postToWebView({ type: 'permission-alert', data: p });
          }
        }, PERMISSION_WAIT_MS);
      } else if (event.type === 'post') {
        const p = pendingPermissions.get(event.toolUseId);
        if (p) {
          p.resolved = true;
          pendingPermissions.delete(event.toolUseId);
          postToWebView({ type: 'permission-alert', data: p });
        }
      }
    }
  );

  // Pass workspace path to hook server for project filtering
  hookServer.setProjectPath(workspacePath);

  const port = await hookServer.start();
  postToWebView({ type: 'config', data: { projectPath: workspacePath, hookPort: port } });

  // Auto-register hooks in ~/.claude/settings.json (updates port on every launch)
  autoRegisterHooks(port);

  // 2. Start JSONL watcher (enriches sessions with metadata from JSONL files)
  jsonlWatcher = new JsonlWatcher(
    onActivity,
    (session) => {
      ensureSession(session.id);
      postToWebView({ type: 'session-update', data: session });
    }
  );
  if (workspacePath) {
    jsonlWatcher.watchProject(workspacePath);
  }

  // 3. Send initial graph data (only if WebView is already ready)
  if (sendGraphImmediately) sendGraphData();
}

function sendGraphData() {
  const workspacePath = getWorkspacePath();
  if (!workspacePath) return;

  try {
    const graphData = buildProjectGraph(workspacePath);
    console.log(`[Monet] Graph built: ${graphData.nodes.length} nodes, ${graphData.edges.length} edges`);
    postToWebView({ type: 'graph-data', data: graphData });
  } catch (err) {
    console.error('[Monet] Graph build failed:', err);
  }
}

// ============================================================
// WebView ↔ Extension Communication
// ============================================================

function postToWebView(message: ExtToWebMessage): void {
  currentPanel?.webview.postMessage(message);
}

function handleWebViewMessage(msg: WebToExtMessage, context: vscode.ExtensionContext): void {
  switch (msg.type) {
    case 'ready':
      console.log('[Monet] WebView ready — sending graph data');
      // Reset session tracking — WebView store is fresh after reload
      knownSessions = new Set<string>();
      sendGraphData();
      break;
    case 'request-graph':
      console.log('[Monet] Graph data requested');
      sendGraphData();
      break;
    case 'open-file':
      if (msg.filePath) {
        const workspacePath = getWorkspacePath();
        if (workspacePath) {
          const uri = vscode.Uri.file(path.join(workspacePath, msg.filePath));
          vscode.window.showTextDocument(uri, { preview: true });
        }
      }
      break;
    case 'request-file-content':
      handleFileContentRequest(msg.filePath);
      break;
    case 'request-file-history':
      handleFileHistoryRequest(msg.filePath);
      break;
    case 'request-replay':
      handleReplayRequest(msg.sessionId);
      break;
  }
}

// ============================================================
// Phase 2: File content / history / replay handlers
// ============================================================

function handleFileContentRequest(filePath: string) {
  const workspacePath = getWorkspacePath();
  if (!workspacePath || !filePath) return;
  try {
    // Path traversal protection: ensure resolved path stays within workspace
    const fullPath = path.resolve(workspacePath, filePath);
    if (!fullPath.startsWith(workspacePath + path.sep) && fullPath !== workspacePath) {
      console.warn('[Monet] Rejected path traversal attempt:', filePath);
      return;
    }
    const stat = fs.statSync(fullPath);
    const ext = path.extname(filePath).replace('.', '');

    // Skip binary/large files — send empty content as signal
    const binaryExts = new Set(['png','jpg','jpeg','gif','ico','svg','woff','woff2','ttf','eot','mp3','mp4','wav','zip','tar','gz','pdf','exe','dll','so','dylib','wasm','lock']);
    if (binaryExts.has(ext) || stat.size > 500_000) {
      postToWebView({ type: 'file-content', data: { filePath, content: '', language: ext, editRanges: [] } });
      return;
    }

    const raw = fs.readFileSync(fullPath, 'utf-8');
    const content = raw.slice(0, 5000); // first 5KB
    // Compute edit ranges from JSONL history
    const editRanges: Array<{ startLine: number; endLine: number; sessionId: string }> = [];
    if (jsonlWatcher) {
      const history = jsonlWatcher.getFileHistory(filePath);
      for (const entry of history) {
        if (entry.editInfo?.newString) {
          const idx = raw.indexOf(entry.editInfo.newString);
          if (idx >= 0) {
            const startLine = raw.slice(0, idx).split('\n').length;
            const endLine = startLine + entry.editInfo.newString.split('\n').length - 1;
            editRanges.push({ startLine, endLine, sessionId: entry.sessionId });
          }
        }
      }
    }
    postToWebView({ type: 'file-content', data: { filePath, content, language: ext, editRanges } });
  } catch (err) {
    console.error('[Monet] file-content error:', filePath, err);
  }
}

async function handleFileHistoryRequest(filePath: string) {
  if (!filePath) return;
  const workspacePath = getWorkspacePath() || '';

  // Try live cache first
  let entries = jsonlWatcher?.getFileHistory(filePath) || [];

  // If empty, scan JSONL files for historical data (async, project-scoped)
  if (entries.length === 0 && workspacePath) {
    entries = await scanJsonlForFileHistory(filePath, workspacePath);
  }

  postToWebView({ type: 'file-history', data: { filePath, entries } });
}

/** Scan JSONL files for a specific file's activity history.
 *  Scoped to current project directory only (not all projects). */
async function scanJsonlForFileHistory(filePath: string, workspacePath: string): Promise<any[]> {
  const CLAUDE_DIR = path.join(os.homedir(), '.claude', 'projects');
  const entries: any[] = [];

  // Only scan the current project's JSONL directory — NOT all projects.
  // Encoding: Claude Code replaces / with - (some versions also replace _ with -)
  const primary = workspacePath.replace(/\//g, '-');
  const alt = workspacePath.replace(/[/_]/g, '-');
  let projectDir = '';
  for (const candidate of [primary, alt]) {
    const d = path.join(CLAUDE_DIR, candidate);
    try { if ((await fs.promises.stat(d)).isDirectory()) { projectDir = d; break; } } catch {}
  }
  if (!projectDir) return entries;

  try {
    const files = await fs.promises.readdir(projectDir);
    for (const file of files) {
      if (!file.endsWith('.jsonl')) continue;
      const sessionId = file.replace('.jsonl', '');
      const fp = path.join(projectDir, file);
      try {
        const content = await fs.promises.readFile(fp, 'utf-8');
        for (const line of content.split('\n')) {
          if (!line) continue;
          try {
            const ev = JSON.parse(line);
            if (ev.type !== 'assistant' || !Array.isArray(ev.message?.content)) continue;
            const ts = ev.timestamp ? new Date(ev.timestamp).getTime() : 0;
            for (const block of ev.message.content) {
              if (block.type !== 'tool_use') continue;
              const input = block.input || {};
              const rawPath = input.file_path ? String(input.file_path) : input.path ? String(input.path) : '';
              const projPrefix = workspacePath.replace(/\/+$/, '') + '/';
              const rel = rawPath.startsWith(projPrefix) ? rawPath.slice(projPrefix.length) : rawPath.replace(/^\/+/, '');
              if (rel === filePath) {
                const TOOL_MAP: Record<string, string> = { Read: 'read', Edit: 'edit', Write: 'write', Bash: 'bash', Glob: 'glob', Grep: 'grep' };
                const action = TOOL_MAP[block.name];
                if (!action) continue;
                const editInfo = block.name === 'Edit' ? { oldString: String(input.old_string || ''), newString: String(input.new_string || '') } : undefined;
                entries.push({ sessionId, action, toolName: block.name, timestamp: ts, editInfo });
              }
            }
          } catch {}
        }
      } catch {}
    }
  } catch {}
  entries.sort((a: any, b: any) => a.timestamp - b.timestamp);
  return entries.slice(-50);
}

function handleReplayRequest(sessionId: string) {
  if (!jsonlWatcher || !sessionId) {
    console.log('[Monet] Replay: no watcher or sessionId', { sessionId, hasWatcher: !!jsonlWatcher });
    return;
  }
  console.log('[Monet] Replay requested for session:', sessionId);
  const data = jsonlWatcher.getReplayData(sessionId);
  if (data) {
    console.log(`[Monet] Replay data: ${data.events.length} events, duration=${data.totalDuration}ms`);
    for (const ev of data.events.slice(0, 5)) {
      console.log(`[Monet]   event: ${ev.toolName} → ${ev.files.join(', ') || '(no files)'} @${ev.playbackTime}ms`);
    }
    postToWebView({ type: 'replay-data', data });
  } else {
    console.log('[Monet] Replay: no data found for session', sessionId);
  }
}

// ============================================================
// Phase 2: Edit Conflict Detection
// ============================================================

function trackEditConflict(activity: FileActivity) {
  const now = Date.now();
  for (const filePath of activity.files) {
    if (!filePath) continue;
    let sessions = activeEdits.get(filePath);
    if (!sessions) { sessions = new Map(); activeEdits.set(filePath, sessions); }
    sessions.set(activity.sessionId, now);
    // Check for conflict
    if (sessions.size >= 2) {
      emitConflicts();
    }
  }
  // Start cleanup timer if not running
  if (!conflictCleanupTimer) {
    conflictCleanupTimer = setInterval(cleanupStaleEdits, 10_000);
  }
}

function cleanupStaleEdits() {
  const now = Date.now();
  let changed = false;
  for (const [filePath, sessions] of activeEdits) {
    for (const [sid, ts] of sessions) {
      if (now - ts > EDIT_CONFLICT_DECAY_MS) {
        sessions.delete(sid);
        changed = true;
      }
    }
    if (sessions.size === 0) activeEdits.delete(filePath);
  }
  if (changed) emitConflicts();
}

function cleanupSessionEdits(sessionId: string) {
  for (const [, sessions] of activeEdits) {
    sessions.delete(sessionId);
  }
  emitConflicts();
}

function emitConflicts() {
  const conflicts: EditConflict[] = [];
  for (const [filePath, sessions] of activeEdits) {
    if (sessions.size >= 2) {
      conflicts.push({
        filePath,
        sessions: Array.from(sessions.keys()),
        severity: sessions.size >= 3 ? 'critical' : 'warning',
        detectedAt: Date.now(),
      });
    }
  }
  postToWebView({ type: 'edit-conflicts', data: conflicts });
}

// ============================================================
// Claude Code Hooks Setup Helper
// ============================================================

async function setupClaudeHooks() {
  const port = hookServer?.port || 0;
  if (!port) {
    vscode.window.showErrorMessage('Monet hook server not running. Open Neural Map first.');
    return;
  }

  const hookConfig = {
    hooks: {
      PostToolUse: [{
        matcher: '.*',
        hooks: [{
          type: 'http',
          url: `http://localhost:${port}/hook`,
          timeout: 5,
        }],
      }],
      PreToolUse: [{
        matcher: '.*',
        hooks: [{
          type: 'http',
          url: `http://localhost:${port}/hook`,
          timeout: 5,
        }],
      }],
      SessionStart: [{
        hooks: [{
          type: 'http',
          url: `http://localhost:${port}/hook`,
          timeout: 5,
        }],
      }],
      SessionEnd: [{
        hooks: [{
          type: 'http',
          url: `http://localhost:${port}/hook`,
          timeout: 5,
        }],
      }],
    },
  };

  // Determine target: project or global
  const choice = await vscode.window.showQuickPick(
    [
      { label: 'This project', description: '.claude/settings.json', target: 'project' },
      { label: 'All projects (global)', description: '~/.claude/settings.json', target: 'global' },
    ],
    { placeHolder: 'Where to configure Claude Code hooks?' }
  );

  if (!choice) return;

  let settingsPath: string;
  if (choice.target === 'project') {
    const workspacePath = getWorkspacePath();
    if (!workspacePath) {
      vscode.window.showErrorMessage('No workspace folder open.');
      return;
    }
    settingsPath = path.join(workspacePath, '.claude', 'settings.json');
  } else {
    settingsPath = path.join(os.homedir(), '.claude', 'settings.json');
  }

  try {
    // Ensure directory exists
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });

    // Read existing settings or create new
    let existing: Record<string, unknown> = {};
    if (fs.existsSync(settingsPath)) {
      existing = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
    }

    // Merge hooks (don't overwrite other settings)
    existing.hooks = { ...(existing.hooks as Record<string, unknown> || {}), ...hookConfig.hooks };

    fs.writeFileSync(settingsPath, JSON.stringify(existing, null, 2));
    vscode.window.showInformationMessage(`Monet hooks configured at ${settingsPath}. Port: ${port}`);
  } catch (err) {
    vscode.window.showErrorMessage(`Failed to write hooks config: ${err}`);
  }
}

// ============================================================
// Auto-register / cleanup Claude Code Hooks
// ============================================================

function cleanupHooks() {
  const settingsPath = path.join(os.homedir(), '.claude', 'settings.json');
  try {
    if (!fs.existsSync(settingsPath)) return;
    const existing = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
    if (!existing.hooks) return;
    // Remove Monet hook entries (any localhost hook)
    // Also clean up legacy PreToolUse hooks from previous versions
    for (const key of ['PostToolUse', 'PreToolUse', 'SessionStart', 'SessionEnd']) {
      if (existing.hooks[key]) {
        existing.hooks[key] = existing.hooks[key].filter((entry: any) =>
          !entry.hooks?.some((h: any) => h.url?.includes('localhost'))
        );
        if (existing.hooks[key].length === 0) delete existing.hooks[key];
      }
    }
    if (Object.keys(existing.hooks).length === 0) delete existing.hooks;
    fs.writeFileSync(settingsPath, JSON.stringify(existing, null, 2));
    console.log('[Monet] Hooks cleaned up');
  } catch {}
}

function autoRegisterHooks(port: number) {
  const settingsPath = path.join(os.homedir(), '.claude', 'settings.json');
  try {
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });

    let existing: Record<string, any> = {};
    if (fs.existsSync(settingsPath)) {
      existing = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
    }

    const hookUrl = `http://localhost:${port}/hook`;

    // Check if hooks already point to current port
    const existingHooks = existing.hooks || {};
    const postToolUse = existingHooks.PostToolUse || [];
    const alreadyRegistered = postToolUse.some((entry: any) =>
      entry.hooks?.some((h: any) => h.url?.includes(`localhost:${port}`))
    );

    if (alreadyRegistered) {
      console.log(`[Monet] Hooks already registered on port ${port}`);
      return;
    }

    // Remove only Monet's own stale hooks (old ports), preserve everything else
    for (const key of ['PostToolUse', 'PreToolUse', 'SessionStart', 'SessionEnd']) {
      if (existingHooks[key]) {
        existingHooks[key] = existingHooks[key].filter((entry: any) =>
          !entry.hooks?.some((h: any) =>
            (h.url && h.url.includes('localhost')) ||
            (h.command && h.command.includes('localhost') && h.command.includes('/hook'))
          )
        );
        if (existingHooks[key].length === 0) delete existingHooks[key];
      }
    }

    // Register both HTTP hook (VSCode Extension) and command hook (CLI).
    // Claude Code CLI passes hook data via stdin (not $HOOK_DATA env var),
    // so the command hook reads stdin with `cat` and pipes to curl.
    const httpHook = { type: 'http' as const, url: hookUrl, timeout: 1 };
    const cmdHook = { type: 'command' as const, command: `curl -sS -X POST ${hookUrl} -H 'Content-Type: application/json' -d @- > /dev/null 2>&1 || true`, timeout: 1 };
    const hooks = [httpHook, cmdHook];

    existing.hooks = {
      ...existingHooks,
      PostToolUse: [{ matcher: '.*', hooks }],
      SessionStart: [{ hooks }],
      SessionEnd: [{ hooks }],
    };

    fs.writeFileSync(settingsPath, JSON.stringify(existing, null, 2));
    console.log(`[Monet] Hooks registered in ${settingsPath} (port: ${port})`);
  } catch (err) {
    console.error('[Monet] Failed to auto-register hooks:', err);
  }
}

// ============================================================
// Real-time File System Monitoring
// ============================================================

function setupFileWatchers(context: vscode.ExtensionContext) {
  const workspacePath = getWorkspacePath();
  if (!workspacePath) return;

  // Watch for file changes in workspace
  const watcher = vscode.workspace.createFileSystemWatcher('**/*');

  // File saved/changed → send as activity + debounced graph rebuild
  const onFileChange = (uri: vscode.Uri) => {
    const relativePath = path.relative(workspacePath, uri.fsPath);
    // Skip node_modules, .git, dist, etc.
    if (relativePath.startsWith('node_modules') || relativePath.startsWith('.git/') ||
        relativePath.startsWith('dist/') || relativePath.startsWith('build/')) return;

    const ext = path.extname(uri.fsPath);
    const action = 'edit'; // filesystem watcher can't distinguish read vs write

    postToWebView({
      type: 'file-activity',
      data: {
        sessionId: 'filesystem',
        taskId: 'filesystem',
        taskName: 'File System',
        toolName: 'fs-watcher',
        action,
        files: [relativePath],
        timestamp: Date.now(),
      }
    });
    // No graph rebuild on file change — only on create/delete
  };

  const onFileCreate = (uri: vscode.Uri) => {
    const relativePath = path.relative(workspacePath, uri.fsPath);
    if (relativePath.startsWith('node_modules') || relativePath.startsWith('.git/')) return;

    postToWebView({
      type: 'file-activity',
      data: {
        sessionId: 'filesystem',
        taskId: 'filesystem',
        taskName: 'File System',
        toolName: 'fs-watcher',
        action: 'write',
        files: [relativePath],
        timestamp: Date.now(),
      }
    });
    // No graph rebuild — graph is built once on initial load.
    // New files appear when user explicitly requests refresh or reopens Neural Map.
  };

  const onFileDelete = (uri: vscode.Uri) => {
    const relativePath = path.relative(workspacePath, uri.fsPath);
    if (relativePath.startsWith('node_modules') || relativePath.startsWith('.git/')) return;

    postToWebView({
      type: 'file-activity',
      data: {
        sessionId: 'filesystem',
        taskId: 'filesystem',
        taskName: 'File System',
        toolName: 'fs-watcher',
        action: 'delete',
        files: [relativePath],
        timestamp: Date.now(),
      }
    });
  };

  fileWatchers.push(
    watcher.onDidChange(onFileChange),
    watcher.onDidCreate(onFileCreate),
    watcher.onDidDelete(onFileDelete),
    watcher,
  );

  // Also watch for editor document changes (more granular — catches unsaved edits)
  fileWatchers.push(
    vscode.workspace.onDidSaveTextDocument((doc) => {
      const relativePath = path.relative(workspacePath, doc.uri.fsPath);
      if (relativePath.startsWith('node_modules') || relativePath.startsWith('.git/')) return;

      postToWebView({
        type: 'file-activity',
        data: {
          sessionId: 'editor',
          taskId: 'editor',
          taskName: 'Editor',
          toolName: 'save',
          action: 'persisted',
          files: [relativePath],
          timestamp: Date.now(),
        }
      });
    })
  );

  console.log('[Monet] File watchers active');
}

// ============================================================
// Dev: auto-reload WebView on build
// ============================================================

function watchWebviewBuild(context: vscode.ExtensionContext) {
  const webviewJs = path.join(context.extensionUri.fsPath, 'media', 'webview.js');
  if (!fs.existsSync(webviewJs)) return;

  let debounce: ReturnType<typeof setTimeout> | undefined;
  const watcher = fs.watch(webviewJs, () => {
    if (debounce) clearTimeout(debounce);
    debounce = setTimeout(() => {
      if (!currentPanel) return;
      console.log('[Monet] WebView rebuild detected — reloading');
      currentPanel.webview.html = getWebviewHtml(currentPanel.webview, context.extensionUri);
    }, 500);
  });

  context.subscriptions.push({ dispose: () => watcher.close() });
}

// ============================================================
// Utilities
// ============================================================

function getWorkspacePath(): string | undefined {
  // Primary: VSCode workspace folder
  const wsFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (wsFolder) return wsFolder;

  // Fallback: if no workspace is open, try to infer from open editors
  const activeEditor = vscode.window.activeTextEditor;
  if (activeEditor) {
    return path.dirname(activeEditor.document.uri.fsPath);
  }

  // Last resort: use cwd (works in debug mode)
  return process.cwd() !== '/' ? process.cwd() : undefined;
}

function getWebviewHtml(webview: vscode.Webview, extensionUri: vscode.Uri): string {
  const mediaUri = vscode.Uri.joinPath(extensionUri, 'media');

  // DEV MODE: If Vite dev server is running, use iframe for HMR (no reload needed)
  const devMode = process.env.MONET_DEV === '1';
  if (devMode) {
    const devPort = process.env.MONET_DEV_PORT || '5173';
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy"
    content="default-src 'none'; frame-src http://localhost:${devPort}; style-src 'unsafe-inline';">
  <style>
    html, body, iframe { margin: 0; padding: 0; width: 100%; height: 100%; border: none; overflow: hidden; }
  </style>
</head>
<body>
  <iframe src="http://localhost:${devPort}"></iframe>
</body>
</html>`;
  }

  // PRODUCTION: Read the Vite-built index.html and rewrite asset paths
  const indexPath = path.join(extensionUri.fsPath, 'media', 'index.html');
  if (fs.existsSync(indexPath)) {
    let html = fs.readFileSync(indexPath, 'utf-8');
    html = html.replace(/(href|src)="\.?\/?([^"]+)"/g, (_, attr: string, file: string) => {
      const fileUri = webview.asWebviewUri(vscode.Uri.joinPath(mediaUri, file));
      return `${attr}="${fileUri}"`;
    });
    html = html.replace(/ crossorigin/g, '');
    // Note: 'unsafe-eval' required by PixiJS v8 WebGL shader compilation (new Function()).
    // If removed, WebGL context creation may fail silently. Test after any CSP change.
    const csp = `default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src ${webview.cspSource} 'unsafe-eval'; img-src ${webview.cspSource} data: blob:; font-src ${webview.cspSource}; worker-src ${webview.cspSource} blob:;`;
    html = html.replace('<head>', `<head>\n  <meta http-equiv="Content-Security-Policy" content="${csp}">`);
    return html;
  }

  // Fallback
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy"
    content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src ${webview.cspSource} 'unsafe-eval'; img-src ${webview.cspSource} data: blob:;">
  <title>Monet — Neural Map</title>
</head>
<body>
  <div id="root"></div>
  <p style="color: #888; text-align: center; margin-top: 40px;">Build webview first: npm run build:webview</p>
</body>
</html>`;
}

function getNonce(): string {
  let text = '';
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < 32; i++) {
    text += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return text;
}
