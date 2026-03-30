/**
 * hook-server.ts — HTTP server that receives Claude Code hook events.
 *
 * Claude Code hooks (PostToolUse, PreToolUse, etc.) POST JSON to this server.
 * Events are normalized into FileActivity and forwarded to the WebView.
 */

import * as http from 'http';
import { HookEvent, FileActivity } from './types';

export type HookEventHandler = (activity: FileActivity) => void;
export type SessionEventHandler = (event: { type: 'start' | 'end' | 'thinking'; sessionId: string; agentId?: string }) => void;
export type PermissionEventHandler = (event: { type: 'pre' | 'post'; sessionId: string; toolName: string; toolUseId: string; filePath?: string }) => void;

// Map tool names to action types
const TOOL_ACTION_MAP: Record<string, FileActivity['action']> = {
  Read: 'read',
  Edit: 'edit',
  Write: 'write',
  Bash: 'bash',
  Glob: 'glob',
  Grep: 'grep',
};

// Bash commands that access files
const BASH_FILE_PATTERNS: Array<{ re: RegExp; action: FileActivity['action'] }> = [
  { re: /^(?:cat|head|tail|less|more)\s+(.+)/,   action: 'read' },
  { re: /^(?:ls|tree|find|du)\s+(.+)/,           action: 'read' },
  { re: /^(?:mv|cp|rm|mkdir|touch|chmod)\s+(.+)/, action: 'write' },
];

const GIT_COMMAND_RE = /^git\s+(.+)/;

function extractFiles(hookEvent: HookEvent, projectPath?: string): string[] {
  const input = hookEvent.tool_input;
  if (!input) return [];

  const files: string[] = [];
  const toolName = hookEvent.tool_name || '';

  if (typeof input.file_path === 'string') {
    files.push(input.file_path);
  }
  if (typeof input.path === 'string' && input.path !== '.') {
    files.push(input.path);
  }
  if (typeof input.pattern === 'string' && !input.path) {
    // For Glob: extract directory prefix from pattern (e.g. "src/**/*.ts" → "src")
    if (toolName === 'Glob') {
      const globDir = input.pattern.replace(/[*?{}\[\]]+.*$/, '').replace(/\/+$/, '');
      if (globDir) files.push(globDir);
    }
  }

  // Grep/Glob with tool_response containing matched files
  if (hookEvent.tool_response) {
    const resp = hookEvent.tool_response;
    if (Array.isArray(resp.filePaths)) {
      files.push(...resp.filePaths.slice(0, 20));
    }
  }

  const cwd = hookEvent.cwd || '';
  const projPrefix = projectPath ? projectPath.replace(/\/+$/, '') + '/' : '';
  return files.map(f => {
    // Prefer project path for relativization (handles external CLI sessions)
    if (projPrefix && f.startsWith(projPrefix)) {
      return f.slice(projPrefix.length);
    }
    // Fallback: strip cwd (local sessions)
    if (cwd && f.startsWith(cwd)) {
      f = f.slice(cwd.length);
    }
    return f.replace(/^[/\\]+/, '');
  }).filter(Boolean);
}

/** Parse Bash command for file access or git operations */
function parseBashCommand(cmd: string, cwd: string, projectPath?: string): { action: FileActivity['action']; files: string[] } | null {
  const trimmed = cmd.trim();

  // Git commands → 'git' action
  const gitMatch = GIT_COMMAND_RE.exec(trimmed);
  if (gitMatch) {
    const gitArgs = gitMatch[1];
    const files: string[] = [];
    const pathMatch = gitArgs.match(/--\s+(.+)$/);
    if (pathMatch) {
      files.push(...pathMatch[1].split(/\s+/).filter(Boolean));
    }
    return { action: 'git', files: normalizePaths(files, cwd, projectPath) };
  }

  // File access commands
  for (const { re, action } of BASH_FILE_PATTERNS) {
    const match = re.exec(trimmed);
    if (match) {
      const args = match[1].split(/\s+/).filter(a => !a.startsWith('-'));
      return { action, files: normalizePaths(args.slice(0, 5), cwd, projectPath) };
    }
  }

  return null;
}

function normalizePaths(paths: string[], cwd: string, projectPath?: string): string[] {
  const projPrefix = projectPath ? projectPath.replace(/\/+$/, '') + '/' : '';
  return paths.map(f => {
    if (projPrefix && f.startsWith(projPrefix)) return f.slice(projPrefix.length);
    if (cwd && f.startsWith(cwd)) f = f.slice(cwd.length);
    return f.replace(/^[/\\]+/, '');
  }).filter(Boolean);
}

function normalizeHookEvent(hookEvent: HookEvent, projectPath?: string): FileActivity | null {
  const toolName = hookEvent.tool_name;
  if (!toolName) return null;

  const sessionId = hookEvent.session_id || 'unknown';
  const cwd = hookEvent.cwd || '';
  const agentId = hookEvent.agent_id || undefined;
  // Sub-agents get their own taskId for independent animation tracking
  const taskId = agentId ? `${sessionId}:${agentId}` : sessionId;

  // Special handling for Bash: detect git commands and file access
  if (toolName === 'Bash') {
    const cmd = typeof hookEvent.tool_input?.command === 'string'
      ? hookEvent.tool_input.command : '';
    const bashResult = parseBashCommand(cmd, cwd, projectPath);
    if (bashResult) {
      return {
        sessionId,
        taskId,
        taskName: `Claude (${sessionId.slice(0, 8)})`,
        toolName,
        action: bashResult.action,
        files: bashResult.files,
        toolInput: cmd.slice(0, 200),
        timestamp: Date.now(),
        agentId,
      };
    }
  }

  // For unmapped tools (Agent, TodoWrite, WebSearch, etc.): use 'read' as fallback.
  // Important for external CLI sessions where Agent tool reports sub-agent activity.
  const action = TOOL_ACTION_MAP[toolName] || 'read';

  const files = extractFiles(hookEvent, projectPath);

  // For Glob/Grep with no resolved files: use tool_input.path as directory hint
  if (files.length === 0 && (toolName === 'Glob' || toolName === 'Grep')) {
    const inputPath = hookEvent.tool_input?.path;
    if (typeof inputPath === 'string') {
      if (inputPath === '.' || inputPath === './') {
        files.push('_root');
      } else {
        // Relativize against projectPath first, then cwd
        const projPrefix = projectPath ? projectPath.replace(/\/+$/, '') + '/' : '';
        let rel = inputPath;
        if (projPrefix && inputPath.startsWith(projPrefix)) {
          rel = inputPath.slice(projPrefix.length);
        } else if (inputPath.startsWith(cwd)) {
          rel = inputPath.slice(cwd.length).replace(/^\/+/, '');
        }
        if (rel) files.push(rel);
      }
    } else {
      files.push('_root');
    }
  }

  return {
    sessionId,
    taskId,
    taskName: `Claude (${sessionId.slice(0, 8)})`,
    toolName,
    action,
    files,
    toolInput: summarizeInput(toolName, hookEvent.tool_input),
    timestamp: Date.now(),
    agentId,
  };
}

function summarizeInput(tool: string, input?: Record<string, unknown>): string {
  if (!input) return '';
  switch (tool) {
    case 'Read': return String(input.file_path || '');
    case 'Edit': return String(input.file_path || '');
    case 'Write': return String(input.file_path || '');
    case 'Bash': return String(input.command || '').slice(0, 200);
    case 'Glob': return String(input.pattern || '');
    case 'Grep': return `${input.pattern || ''} ${input.path || ''}`.trim();
    default: return '';
  }
}

export class HookServer {
  private server: http.Server | null = null;
  private _port = 0;
  private onActivity: HookEventHandler;
  private onSession: SessionEventHandler;
  private onPermission: PermissionEventHandler | null;
  private projectPath = '';
  private _externalSessions = new Set<string>(); // sessions launched elsewhere but touching our files

  constructor(onActivity: HookEventHandler, onSession: SessionEventHandler, onPermission?: PermissionEventHandler) {
    this.onActivity = onActivity;
    this.onSession = onSession;
    this.onPermission = onPermission || null;
  }

  /** Set workspace path for project filtering */
  setProjectPath(path: string): void {
    this.projectPath = path.replace(/\/+$/, '');
  }

  /** Check if event cwd matches this project */
  private isThisProject(cwd?: string): boolean {
    if (!this.projectPath || !cwd) return true;
    return cwd.replace(/\/+$/, '').startsWith(this.projectPath);
  }

  /** Check if any file paths in tool_input reference this project.
   *  Catches CLI-launched sessions working on project files from a different cwd. */
  private hasProjectFiles(event: HookEvent): boolean {
    if (!this.projectPath) return false;
    const pp = this.projectPath;
    // Check tool_input fields (file_path, path, command, prompt, pattern, description)
    if (event.tool_input) {
      const input = event.tool_input;
      for (const key of ['file_path', 'path', 'command', 'prompt', 'pattern', 'description']) {
        const val = input[key];
        if (typeof val === 'string' && val.includes(pp)) return true;
      }
    }
    // Check tool_response for file paths
    if (event.tool_response) {
      const resp = event.tool_response;
      if (typeof resp === 'object') {
        const str = JSON.stringify(resp).slice(0, 2000);
        if (str.includes(pp)) return true;
      }
    }
    // Check transcript_path (contains project encoding)
    if (event.transcript_path && typeof event.transcript_path === 'string') {
      // transcript_path: ~/.claude/projects/{encoded-path}/{session}.jsonl
      // encoded path replaces / with - in the project path
      const encoded = pp.replace(/\//g, '-');
      if (event.transcript_path.includes(encoded)) return true;
    }
    return false;
  }

  get port(): number {
    return this._port;
  }

  async start(): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

        if (req.method === 'OPTIONS') {
          res.writeHead(200);
          res.end();
          return;
        }

        if (req.method === 'POST' && req.url === '/hook') {
          let body = '';
          req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
          req.on('end', () => {
            try {
              const hookEvent: HookEvent = JSON.parse(body);
              this.handleHookEvent(hookEvent);
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end('{}');
            } catch {
              res.writeHead(400);
              res.end('Invalid JSON');
            }
          });
          return;
        }

        if (req.method === 'GET' && req.url === '/health') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, port: this._port }));
          return;
        }

        res.writeHead(404);
        res.end('Not Found');
      });

      // Use a fixed port so that external CLI sessions (which cache the hook URL
      // at launch) continue to reach us after Reload Window. Falls back to random
      // port if the preferred port is occupied by another process.
      const PREFERRED_PORT = 48957;
      this.server.listen(PREFERRED_PORT, '127.0.0.1', () => {
        const addr = this.server!.address();
        this._port = typeof addr === 'object' && addr ? addr.port : 0;
        console.log(`[Monet] Hook server listening on 127.0.0.1:${this._port}`);
        resolve(this._port);
      });

      this.server.on('error', (err: any) => {
        if (err.code === 'EADDRINUSE') {
          // Preferred port busy — fall back to random port
          console.log(`[Monet] Port ${PREFERRED_PORT} busy, using random port`);
          this.server!.listen(0, '127.0.0.1', () => {
            const addr = this.server!.address();
            this._port = typeof addr === 'object' && addr ? addr.port : 0;
            console.log(`[Monet] Hook server listening on 127.0.0.1:${this._port} (fallback)`);
            resolve(this._port);
          });
        } else {
          reject(err);
        }
      });
    });
  }

  private handleHookEvent(event: HookEvent): void {
    const eventName = event.hook_event_name;

    // Filter: accept events that match this project by cwd OR by file paths.
    // This catches CLI sessions launched elsewhere but working on project files.
    const cwdMatch = !event.cwd || this.isThisProject(event.cwd);
    const fileMatch = this.hasProjectFiles(event);
    // Track which external sessions have touched our project files
    if (!cwdMatch && fileMatch) {
      this._externalSessions.add(event.session_id);
    }
    const isKnownExternal = this._externalSessions.has(event.session_id);

    // Debug: log ALL events to file with full context
    const _fs = require('fs');
    _fs.appendFileSync('/tmp/monet-activity.log',
      `${new Date().toISOString()} [HOOK] ${eventName} tool=${event.tool_name||'-'} cwdMatch=${cwdMatch} fileMatch=${fileMatch} isKnown=${isKnownExternal} sid=${event.session_id.slice(0,8)} cwd=${event.cwd||'NONE'} projPath=${this.projectPath||'NONE'} file_path=${event.tool_input?.file_path||'-'}\n`);

    if (eventName === 'SessionStart') {
      // Accept if cwd matches (local session)
      if (cwdMatch && event.cwd) {
        this.onSession({ type: 'start', sessionId: event.session_id, agentId: event.agent_id });
      }
      // External sessions get auto-registered on first file-activity via ensureSession
      return;
    }
    if (eventName === 'SessionEnd' || eventName === 'Stop') {
      if (cwdMatch || isKnownExternal) {
        this.onSession({ type: 'end', sessionId: event.session_id });
        this._externalSessions.delete(event.session_id);
      }
      return;
    }

    // PostToolUse/PreToolUse: accept if cwd matches OR file paths reference this project
    if (!cwdMatch && !fileMatch && !isKnownExternal) return;

    if (eventName === 'PostToolUse') {
      const activity = normalizeHookEvent(event, this.projectPath);
      if (activity) {
        if (!cwdMatch) {
          console.log(`[Monet] External activity: ${activity.action} files=[${activity.files.join(',')}] session=${activity.sessionId.slice(0, 8)}`);
        }
        this.onActivity(activity);
      } else if (!cwdMatch) {
        console.log(`[Monet] External event DROPPED by normalizeHookEvent: tool=${event.tool_name}`);
      }
      // Permission tracking: resolve pending PreToolUse
      if (this.onPermission && event.tool_use_id) {
        this.onPermission({ type: 'post', sessionId: event.session_id, toolName: event.tool_name || '', toolUseId: event.tool_use_id });
      }
    }

    if (eventName === 'PreToolUse') {
      // Permission tracking: signal that a tool is waiting for approval
      const toolName = event.tool_name || '';
      if (this.onPermission && event.tool_use_id) {
        const filePath = typeof event.tool_input?.file_path === 'string' ? event.tool_input.file_path : undefined;
        this.onPermission({ type: 'pre', sessionId: event.session_id, toolName, toolUseId: event.tool_use_id, filePath });
      }
    }

    if (eventName === 'FileChanged') {
      const sid = event.session_id || 'unknown';
      this.onActivity({
        sessionId: sid,
        taskId: sid,
        taskName: `Claude (${sid.slice(0, 8)})`,
        toolName: 'persisted',
        action: 'persisted',
        files: extractFiles(event, this.projectPath),
        timestamp: Date.now(),
      });
    }
  }

  stop(): void {
    if (this.server) {
      this.server.close();
      this.server = null;
      this._port = 0;
    }
  }
}
