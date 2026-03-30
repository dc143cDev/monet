/**
 * jsonl-watcher.ts — Watch Claude Code JSONL session files for real-time activity.
 *
 * Two responsibilities:
 * 1. File activity tracking (tool_use blocks → FileActivity events)
 * 2. Session metadata extraction (model, first prompt, sub-agents, permissionMode)
 *
 * Watches ~/.claude/projects/{encoded-path}/{session-id}.jsonl
 * Each line is a JSON event appended in real-time during a session.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { FileActivity, SessionInfo, SubAgentInfo, TokenUsage, FileHistoryEntry, ReplayEvent, SessionReplayData } from './types';
import { computeCost } from './pricing';

export type JsonlActivityHandler = (activity: FileActivity) => void;
export type JsonlSessionHandler = (session: SessionInfo) => void;

const CLAUDE_DIR = path.join(os.homedir(), '.claude', 'projects');

// Map tool names from JSONL format
const TOOL_MAP: Record<string, FileActivity['action']> = {
  Read: 'read', Edit: 'edit', Write: 'write',
  Bash: 'bash', Glob: 'glob', Grep: 'grep',
};

// Bash commands that access files in ways we want to visualize
const BASH_FILE_PATTERNS: Array<{ re: RegExp; action: FileActivity['action'] }> = [
  { re: /^(?:cat|head|tail|less|more)\s+(.+)/,   action: 'read' },
  { re: /^(?:ls|tree|find|du)\s+(.+)/,           action: 'read' },
  { re: /^(?:mv|cp|rm|mkdir|touch|chmod)\s+(.+)/, action: 'write' },
];

// Git commands get their own action type
const GIT_COMMAND_RE = /^git\s+(.+)/;

/** Per-session metadata accumulator */
interface SessionMeta {
  id: string;
  model?: string;
  firstPrompt?: string;
  permissionMode?: string;
  subAgents: Map<string, SubAgentInfo>;
  startedAt: number;
  lastActivity: number;
  dirty: boolean;  // needs to be sent to WebView
  tokenUsage: TokenUsage;
  isAnswering: boolean; // true when generating final answer (end_turn with text, no tool_use)
}

export class JsonlWatcher {
  private watchers = new Map<string, fs.FSWatcher>();
  private filePositions = new Map<string, number>();
  private onActivity: JsonlActivityHandler;
  private onSession: JsonlSessionHandler | null = null;
  private dirWatcher: fs.FSWatcher | null = null;
  private sessionMeta = new Map<string, SessionMeta>();
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Per-file activity history (populated from JSONL tool_use blocks) */
  private fileHistory = new Map<string, FileHistoryEntry[]>();
  private projectPath = '';

  constructor(onActivity: JsonlActivityHandler, onSession?: JsonlSessionHandler) {
    this.onActivity = onActivity;
    this.onSession = onSession || null;

    // Periodically flush dirty session metadata to WebView
    this.flushTimer = setInterval(() => this.flushDirtySessions(), 2000);
  }

  setProjectPath(projectPath: string): void {
    this.projectPath = projectPath;
  }

  watchProject(projectPath: string): void {
    this.projectPath = projectPath;
    const encoded = this.encodeProjectPath(projectPath);
    const projectDir = path.join(CLAUDE_DIR, encoded);

    if (!fs.existsSync(projectDir)) {
      this.watchForProjectDir(projectDir);
    } else {
      this.watchDirectory(projectDir);
    }

    // Also watch for external sessions (other project dirs) that reference our files
    this.watchExternalSessions();
  }

  /**
   * Watch ALL project directories for sessions that reference this project's files.
   * Lightweight approach: only checks recently modified JSONL files, reads only first 4KB
   * to detect project path references. Does NOT do full-file scanning.
   * This catches pre-existing CLI sessions started before Monet, from any cwd.
   */
  private watchExternalSessions(): void {
    if (!this.projectPath || !fs.existsSync(CLAUDE_DIR)) return;
    const ownEncoded = this.encodeProjectPath(this.projectPath);

    const scanExternalDir = (dirName: string) => {
      if (dirName === ownEncoded) return; // skip own project (already watched)
      const dir = path.join(CLAUDE_DIR, dirName);
      const cutoff = Date.now() - 10 * 60 * 1000; // last 10 minutes

      try {
        // Only scan top-level JSONL files — skip subagents/ directories
        // (subagent sessions are tracked via their parent session's metadata)
        const files = fs.readdirSync(dir).filter(f => f.endsWith('.jsonl'));
        for (const file of files) {
          const filePath = path.join(dir, file);
          try {
            const stat = fs.statSync(filePath);
            if (stat.mtimeMs < cutoff) continue; // not recent
            if (stat.size === 0) continue;

            // Read first 4KB — enough to check if session references our project
            const fd = fs.openSync(filePath, 'r');
            const buf = Buffer.alloc(Math.min(4096, stat.size));
            fs.readSync(fd, buf, 0, buf.length, 0);
            fs.closeSync(fd);

            if (buf.toString('utf-8').includes(this.projectPath)) {
              // This session references our project — watch it
              console.log(`[Monet] External session detected: ${file.replace('.jsonl','')} in ${dirName}`);
              this.watchFile(filePath);
            }
          } catch { /* skip individual file errors */ }
        }
      } catch { /* skip directory errors */ }
    };

    // Initial scan of all existing project directories
    try {
      const entries = fs.readdirSync(CLAUDE_DIR, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory()) {
          scanExternalDir(entry.name);
        }
      }
    } catch { /* CLAUDE_DIR may not exist */ }

    // Watch for new project directories (new CLI sessions from other cwds)
    if (!this.dirWatcher) {
      try {
        this.dirWatcher = fs.watch(CLAUDE_DIR, (eventType, filename) => {
          if (!filename) return;
          const dirPath = path.join(CLAUDE_DIR, filename);
          try {
            if (fs.existsSync(dirPath) && fs.statSync(dirPath).isDirectory()) {
              // New project directory — check after a short delay (files may still be written)
              setTimeout(() => scanExternalDir(filename!), 2000);
            }
          } catch {}
        });
      } catch {}
    }
  }

  /** @deprecated Use watchProject() instead — it now includes external session detection */
  watchAll(): void {
    if (!fs.existsSync(CLAUDE_DIR)) return;
    try {
      const entries = fs.readdirSync(CLAUDE_DIR, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory()) {
          this.watchDirectory(path.join(CLAUDE_DIR, entry.name));
        }
      }
    } catch {}
  }

  /** Get current session metadata (for WebView initialization) */
  getActiveSessions(): SessionInfo[] {
    const sessions: SessionInfo[] = [];
    for (const meta of this.sessionMeta.values()) {
      sessions.push(this.metaToSessionInfo(meta));
    }
    return sessions;
  }

  private watchDirectory(dir: string): void {
    if (this.watchers.has(dir)) return;

    try {
      // Only watch RECENTLY modified files (last 10 minutes), not all history
      const cutoff = Date.now() - 10 * 60 * 1000;
      const files = fs.readdirSync(dir).filter(f => f.endsWith('.jsonl'));
      for (const file of files) {
        const filePath = path.join(dir, file);
        try {
          const stat = fs.statSync(filePath);
          if (stat.mtimeMs > cutoff) {
            this.watchFile(filePath);
          }
        } catch { /* skip */ }
      }

      // NOTE: Do NOT scan subagents/ directories here.
      // Sub-agents are detected via agentId field in the parent session's JSONL.
      // Watching subagent JSONL files directly causes them to register as
      // independent sessions, cluttering the session card list.

      // Watch for NEW files (future sessions)
      const watcher = fs.watch(dir, { recursive: false }, (eventType, filename) => {
        if (filename?.endsWith('.jsonl')) {
          const filePath = path.join(dir, filename);
          if (fs.existsSync(filePath)) {
            this.watchFile(filePath);
          }
        }
      });
      this.watchers.set(dir, watcher);
    } catch {
      // Permission error or directory deleted
    }
  }

  private watchFile(filePath: string): void {
    if (this.watchers.has(filePath)) return;
    // Skip subagent JSONL files — they register as independent sessions
    // Sub-agents are tracked via agentId in parent session's JSONL
    if (filePath.includes('/subagents/')) return;

    try {
      const stat = fs.statSync(filePath);
      // Start from current end — only process NEW lines going forward
      this.filePositions.set(filePath, stat.size);
      // Extract metadata from tail of existing file (async, fire-and-forget)
      this.extractMetadataFromTail(filePath, stat.size).catch(() => {});
    } catch {
      this.filePositions.set(filePath, 0);
    }

    const watcher = fs.watch(filePath, () => {
      // Debounce: Claude CLI writes per-token, causing hundreds of events/sec
      const existing = this.debounceTimers.get(filePath);
      if (existing) clearTimeout(existing);
      this.debounceTimers.set(filePath, setTimeout(() => {
        this.debounceTimers.delete(filePath);
        this.readNewLines(filePath);
      }, 300));
    });
    this.watchers.set(filePath, watcher);
  }

  private async readNewLines(filePath: string): Promise<void> {
    const prevPos = this.filePositions.get(filePath) || 0;

    try {
      const stat = await fs.promises.stat(filePath);
      if (stat.size <= prevPos) return;

      const fh = await fs.promises.open(filePath, 'r');
      const buffer = Buffer.alloc(stat.size - prevPos);
      await fh.read(buffer, 0, buffer.length, prevPos);
      await fh.close();

      this.filePositions.set(filePath, stat.size);

      const lines = buffer.toString('utf-8').split('\n').filter(Boolean);
      for (const line of lines) {
        try {
          const event = JSON.parse(line);
          this.processJsonlEvent(event, filePath);
        } catch {
          // Malformed JSON line — skip
        }
      }
    } catch {
      // File may have been deleted or locked
    }
  }

  private processJsonlEvent(event: Record<string, unknown>, filePath: string): void {
    const sessionId = path.basename(filePath, '.jsonl');
    const msg = event as any;

    // ── Session metadata extraction ──

    // User messages: extract firstPrompt and permissionMode
    if (msg.type === 'user' && msg.message?.role === 'user') {
      const meta = this.ensureMeta(sessionId);

      // First user message becomes session name
      if (!meta.firstPrompt && typeof msg.message.content === 'string') {
        meta.firstPrompt = msg.message.content.slice(0, 120);
        meta.dirty = true;
      }

      // Permission mode
      if (msg.permissionMode && !meta.permissionMode) {
        meta.permissionMode = String(msg.permissionMode);
        meta.dirty = true;
      }
    }

    // Assistant messages: extract model + detect sub-agents
    if (msg.type === 'assistant' && msg.message) {
      const meta = this.ensureMeta(sessionId);

      // Model name (from first assistant message)
      if (msg.message.model && !meta.model) {
        meta.model = String(msg.message.model);
        meta.dirty = true;
      }

      // Sub-agent detection: agentId present = sub-agent message
      if (msg.agentId && typeof msg.agentId === 'string') {
        const agentId = msg.agentId;
        if (!meta.subAgents.has(agentId)) {
          meta.subAgents.set(agentId, {
            id: agentId,
            model: msg.message.model ? String(msg.message.model) : undefined,
            agentType: msg.agentType ? String(msg.agentType) : (msg.agent_type ? String(msg.agent_type) : undefined),
            lastActivity: Date.now(),
            toolCount: 0,
          });
          meta.dirty = true;
        } else if (!meta.subAgents.get(agentId)!.agentType && (msg.agentType || msg.agent_type)) {
          // Backfill agentType if discovered later
          meta.subAgents.get(agentId)!.agentType = String(msg.agentType || msg.agent_type);
          meta.dirty = true;
        }
        // Count tool uses by sub-agent
        const agent = meta.subAgents.get(agentId)!;
        if (Array.isArray(msg.message.content)) {
          for (const block of msg.message.content) {
            if (block.type === 'tool_use') agent.toolCount++;
          }
        }
        agent.lastActivity = Date.now();
      }

      // Token usage accumulation
      const usage = msg.message.usage;
      if (usage) {
        meta.tokenUsage.inputTokens += (usage.input_tokens || 0);
        meta.tokenUsage.outputTokens += (usage.output_tokens || 0);
        meta.tokenUsage.cacheReadTokens += (usage.cache_read_input_tokens || 0);
        meta.tokenUsage.cacheCreationTokens += (usage.cache_creation_input_tokens || 0);
        meta.dirty = true;
      }

      meta.lastActivity = Date.now();

      // Detect answering state: stop_reason='end_turn' with text but no tool_use
      const stopReason = msg.message.stop_reason;
      if (Array.isArray(msg.message.content)) {
        const hasText = msg.message.content.some((b: any) => b.type === 'text' && b.text?.length > 0);
        const hasTool = msg.message.content.some((b: any) => b.type === 'tool_use');
        if (stopReason === 'end_turn' && hasText && !hasTool) {
          if (!meta.isAnswering) { meta.isAnswering = true; meta.dirty = true; }
        } else if (hasTool) {
          // Tool use resets answering state (back to working)
          if (meta.isAnswering) { meta.isAnswering = false; meta.dirty = true; }
        }
      }
    }

    // ── Tool use → FileActivity ──

    if (msg.type === 'assistant' && Array.isArray(msg.message?.content)) {
      const content = msg.message.content;
      const agentId = typeof msg.agentId === 'string' ? msg.agentId : undefined;

      for (const block of content) {
        if (block.type === 'tool_use') {
          const toolName = block.name;
          const input = block.input as Record<string, unknown> | undefined;

          // Determine action — special handling for Bash (git, file access)
          let action = TOOL_MAP[toolName];
          let files: string[] = [];

          if (toolName === 'Bash' && input?.command) {
            const cmd = String(input.command).trim();
            const bashResult = this.parseBashCommand(cmd);
            if (bashResult) {
              action = bashResult.action;
              files = bashResult.files;
            }
          }

          if (!action) action = 'read'; // Unknown tools (Agent, etc.) → generic action

          // Standard file extraction
          if (files.length === 0) {
            if (input?.file_path) files.push(String(input.file_path));
            if (input?.path && String(input.path) !== '.' && String(input.path) !== './') files.push(String(input.path));
          }

          // Relativize absolute paths against project path
          if (this.projectPath) {
            const projPrefix = this.projectPath.replace(/\/+$/, '') + '/';
            files = files.map(f => {
              if (f.startsWith(projPrefix)) return f.slice(projPrefix.length);
              if (f.startsWith('/')) return f.replace(/^\/+/, '');
              return f;
            }).filter(f => f.length > 0);
          }

          const eventTimestamp = msg.timestamp ? new Date(msg.timestamp).getTime() : Date.now();

          this.onActivity({
            sessionId,
            taskId: sessionId,
            taskName: this.getSessionName(sessionId),
            toolName,
            action,
            files,
            toolInput: this.summarize(toolName, input),
            timestamp: eventTimestamp,
            agentId,
          });

          // Record per-file activity history (for tooltip + replay)
          const editInfo = (toolName === 'Edit' && input)
            ? { oldString: String(input.old_string || ''), newString: String(input.new_string || '') }
            : undefined;
          for (const f of files) {
            if (!f) continue;
            let entries = this.fileHistory.get(f);
            if (!entries) { entries = []; this.fileHistory.set(f, entries); }
            entries.push({ sessionId, action, toolName, timestamp: eventTimestamp, editInfo });
            // Cap at 200 entries per file
            if (entries.length > 200) entries.splice(0, entries.length - 200);
          }
        }
      }
    }
  }

  /** Parse Bash commands for file access and git operations */
  private parseBashCommand(cmd: string): { action: FileActivity['action']; files: string[] } | null {
    // Git commands → 'git' action
    const gitMatch = GIT_COMMAND_RE.exec(cmd);
    if (gitMatch) {
      // Extract file paths from git commands (diff, log, show, blame)
      const gitArgs = gitMatch[1];
      const files: string[] = [];
      // git diff/log/show/blame often have file paths at the end
      const pathMatch = gitArgs.match(/--\s+(.+)$/);
      if (pathMatch) {
        files.push(...pathMatch[1].split(/\s+/).filter(Boolean));
      }
      return { action: 'git', files };
    }

    // File access commands
    for (const { re, action } of BASH_FILE_PATTERNS) {
      const match = re.exec(cmd);
      if (match) {
        // Extract paths from args (strip flags)
        const args = match[1].split(/\s+/).filter(a => !a.startsWith('-'));
        return { action, files: args.slice(0, 5) }; // cap at 5 paths
      }
    }

    return null;
  }

  private getSessionName(sessionId: string): string {
    const meta = this.sessionMeta.get(sessionId);
    if (meta?.firstPrompt) {
      // Truncate to first sentence or 60 chars
      const snippet = meta.firstPrompt.split(/[.\n]/)[0].slice(0, 60);
      return snippet || `Claude (${sessionId.slice(0, 8)})`;
    }
    return `Claude (${sessionId.slice(0, 8)})`;
  }

  private ensureMeta(sessionId: string): SessionMeta {
    if (!this.sessionMeta.has(sessionId)) {
      this.sessionMeta.set(sessionId, {
        id: sessionId,
        subAgents: new Map(),
        startedAt: Date.now(),
        lastActivity: Date.now(),
        dirty: true,
        tokenUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 },
        isAnswering: false,
      });
    }
    return this.sessionMeta.get(sessionId)!;
  }

  private metaToSessionInfo(meta: SessionMeta): SessionInfo {
    const totalTok = meta.tokenUsage.inputTokens + meta.tokenUsage.outputTokens;
    return {
      id: meta.id,
      projectPath: this.projectPath,
      startedAt: meta.startedAt,
      isActive: true,
      model: meta.model,
      firstPrompt: meta.firstPrompt,
      permissionMode: meta.permissionMode,
      subAgents: Array.from(meta.subAgents.values()),
      lastActivity: meta.lastActivity,
      isAnswering: meta.isAnswering,
      tokenUsage: totalTok > 0 ? { ...meta.tokenUsage } : undefined,
      estimatedCost: totalTok > 0 ? computeCost(meta.tokenUsage, meta.model) : undefined,
    };
  }

  /** Send dirty session metadata to WebView */
  private flushDirtySessions(): void {
    if (!this.onSession) return;
    for (const meta of this.sessionMeta.values()) {
      if (meta.dirty) {
        meta.dirty = false;
        this.onSession(this.metaToSessionInfo(meta));
      }
    }
  }

  /** Mark session as ended */
  endSession(sessionId: string): void {
    this.sessionMeta.delete(sessionId);
  }

  private summarize(tool: string, input?: Record<string, unknown>): string {
    if (!input) return '';
    switch (tool) {
      case 'Read': case 'Edit': case 'Write':
        return String(input.file_path || '');
      case 'Bash':
        return String(input.command || '').slice(0, 200);
      case 'Glob':
        return String(input.pattern || '');
      case 'Grep':
        return `${input.pattern || ''} ${input.path || ''}`.trim();
      default:
        return '';
    }
  }

  private watchForProjectDir(dir: string): void {
    const parent = path.dirname(dir);
    if (!fs.existsSync(parent)) return;

    const watcher = fs.watch(parent, (eventType, filename) => {
      if (filename === path.basename(dir) && fs.existsSync(dir)) {
        watcher.close();
        this.watchDirectory(dir);
      }
    });
  }

  /** Read last ~50 lines of an existing JSONL file to extract session metadata only.
   *  Does NOT emit file-activity events — avoids replaying old history. */
  private async extractMetadataFromTail(filePath: string, fileSize: number): Promise<void> {
    const sessionId = path.basename(filePath, '.jsonl');
    // Read last 32KB (enough for ~50 lines)
    const tailSize = Math.min(fileSize, 32 * 1024);
    if (tailSize === 0) return;

    try {
      const fh = await fs.promises.open(filePath, 'r');
      const buffer = Buffer.alloc(tailSize);
      await fh.read(buffer, 0, tailSize, fileSize - tailSize);
      await fh.close();

      const lines = buffer.toString('utf-8').split('\n').filter(Boolean);
      // Also read first 8KB for firstPrompt (it's in the first user message)
      let firstLines: string[] = [];
      if (fileSize > tailSize) {
        const headSize = Math.min(fileSize, 8 * 1024);
        const headFh = await fs.promises.open(filePath, 'r');
        const headBuf = Buffer.alloc(headSize);
        await headFh.read(headBuf, 0, headSize, 0);
        await headFh.close();
        firstLines = headBuf.toString('utf-8').split('\n').filter(Boolean);
      } else {
        firstLines = lines;
      }

      const meta = this.ensureMeta(sessionId);

      // Extract firstPrompt from head
      for (const line of firstLines) {
        try {
          const event = JSON.parse(line);
          if (event.type === 'user' && event.message?.role === 'user' && !meta.firstPrompt) {
            const content = event.message.content;
            if (typeof content === 'string') {
              meta.firstPrompt = content.slice(0, 120);
              meta.dirty = true;
            }
          }
          if (event.permissionMode && !meta.permissionMode) {
            meta.permissionMode = String(event.permissionMode);
            meta.dirty = true;
          }
        } catch { /* skip malformed */ }
        if (meta.firstPrompt && meta.permissionMode) break;
      }

      // Extract model + subagents from tail
      for (const line of lines) {
        try {
          const event = JSON.parse(line);
          if (event.type === 'assistant' && event.message?.model && !meta.model) {
            meta.model = String(event.message.model);
            meta.dirty = true;
          }
          if (event.agentId && typeof event.agentId === 'string') {
            if (!meta.subAgents.has(event.agentId)) {
              meta.subAgents.set(event.agentId, {
                id: event.agentId,
                model: event.message?.model ? String(event.message.model) : undefined,
                agentType: event.agentType ? String(event.agentType) : (event.agent_type ? String(event.agent_type) : undefined),
                lastActivity: Date.now(),
                toolCount: 0,
              });
              meta.dirty = true;
            }
          }
        } catch { /* skip malformed */ }
      }

      // Check if session is still active (last line timestamp within 2 minutes)
      for (let i = lines.length - 1; i >= 0; i--) {
        try {
          const event = JSON.parse(lines[i]);
          if (event.timestamp) {
            const age = Date.now() - new Date(event.timestamp).getTime();
            if (age > 2 * 60 * 1000) {
              // Stale session — don't register
              this.sessionMeta.delete(sessionId);
              return;
            }
            break;
          }
        } catch { /* skip */ }
      }
    } catch {
      // File read error — skip
    }
  }

  private encodeProjectPath(projectPath: string): string {
    // Claude Code encodes project paths by replacing / with -
    // Some versions also replace _ with -, so try exact match first, then fuzzy
    const primary = projectPath.replace(/\//g, '-');
    const projectsDir = path.join(os.homedir(), '.claude', 'projects');
    if (fs.existsSync(path.join(projectsDir, primary))) return primary;

    // Fallback: _ → - (newer Claude Code versions)
    const alt = projectPath.replace(/[/_]/g, '-');
    if (fs.existsSync(path.join(projectsDir, alt))) return alt;

    // Last resort: scan for matching directory
    try {
      const dirs = fs.readdirSync(projectsDir);
      const normalized = projectPath.replace(/[^a-zA-Z0-9]/g, '-').toLowerCase();
      for (const dir of dirs) {
        if (dir.replace(/[^a-zA-Z0-9]/g, '-').toLowerCase() === normalized) return dir;
      }
    } catch {}

    return primary; // default
  }

  /** Get per-file activity history (for tooltip) */
  getFileHistory(filePath: string): FileHistoryEntry[] {
    return this.fileHistory.get(filePath) || [];
  }

  /** Build replay data for a session (full JSONL parse) */
  getReplayData(sessionId: string): SessionReplayData | null {
    // Find JSONL file — try multiple encoded paths
    const encoded = this.encodeProjectPath(this.projectPath);
    const sessionFile = `${sessionId}.jsonl`;
    const projectDir = path.join(CLAUDE_DIR, encoded);
    const jsonlPath = path.join(projectDir, sessionFile);
    console.log(`[Monet] Replay lookup: projectPath=${this.projectPath}, encoded=${encoded}, file=${jsonlPath}, exists=${fs.existsSync(jsonlPath)}`);
    if (!fs.existsSync(jsonlPath)) return null;

    try {
      const content = fs.readFileSync(jsonlPath, 'utf-8');
      const lines = content.split('\n').filter(Boolean);
      const events: ReplayEvent[] = [];

      for (const line of lines) {
        try {
          const ev = JSON.parse(line);
          if (ev.type !== 'assistant' || !Array.isArray(ev.message?.content)) continue;
          const ts = ev.timestamp ? new Date(ev.timestamp).getTime() : 0;
          for (const block of ev.message.content) {
            if (block.type !== 'tool_use') continue;
            const toolName = block.name;
            const input = block.input || {};
            const action = TOOL_MAP[toolName] || 'read'; // default to 'read' for unknown tools
            const files: string[] = [];
            // Extract file paths from various input fields
            const projPrefix = this.projectPath ? this.projectPath.replace(/\/+$/, '') + '/' : '';
            // For Glob/Grep: prefer 'path' field (directory), skip 'pattern' (contains wildcards)
            const pathKeys = (toolName === 'Glob' || toolName === 'Grep')
              ? ['file_path', 'path']
              : ['file_path', 'path', 'pattern'];
            for (const key of pathKeys) {
              const val = input[key];
              if (typeof val === 'string' && val.length > 0 && val !== '.' && val !== './') {
                let rel = val;
                if (projPrefix && val.startsWith(projPrefix)) rel = val.slice(projPrefix.length);
                else if (val.startsWith('/')) rel = val.replace(/^\/+/, '');
                // Skip glob patterns, keep only actual paths
                if (!rel.includes('*') && !rel.includes('{') && rel.length > 0) {
                  files.push(rel);
                  break; // one file per event is enough
                }
              }
            }
            // Bash: extract paths from command string
            if (files.length === 0 && input.command) {
              const cmd = String(input.command);
              // Match any path-like token (contains / or common extensions)
              const tokens = cmd.split(/[\s|;&]+/);
              for (const tok of tokens) {
                const clean = tok.replace(/^["']+|["']+$/g, '');
                if (clean.includes('/') && !clean.startsWith('-') && !clean.startsWith('http') && clean.length > 2) {
                  let rel = clean;
                  if (projPrefix && rel.startsWith(projPrefix)) rel = rel.slice(projPrefix.length);
                  else if (rel.startsWith('/')) rel = rel.replace(/^\/+/, '');
                  if (rel && !rel.includes('*')) { files.push(rel); break; }
                }
              }
            }
            // Bash/Glob: also try extracting paths from tool_result content
            if (files.length === 0 && block.content) {
              const resultStr = typeof block.content === 'string' ? block.content : JSON.stringify(block.content);
              const pathMatches = resultStr.match(/(?:\/[\w._-]+){2,}/g);
              if (pathMatches) {
                for (const pm of pathMatches.slice(0, 3)) {
                  let rel = pm;
                  if (projPrefix && rel.startsWith(projPrefix)) rel = rel.slice(projPrefix.length);
                  else if (rel.startsWith('/')) rel = rel.replace(/^\/+/, '');
                  if (rel && !rel.includes('*') && rel.length > 2) { files.push(rel); break; }
                }
              }
            }
            // Agent/sub-agent: check prompt for file references
            if (files.length === 0 && input.prompt) {
              const prompt = String(input.prompt);
              const pathMatch = prompt.match(/(?:\/[\w.-]+){2,}/);
              if (pathMatch) {
                let rel = pathMatch[0];
                if (projPrefix && rel.startsWith(projPrefix)) rel = rel.slice(projPrefix.length);
                if (rel) files.push(rel.replace(/^\/+/, ''));
              }
            }
            events.push({
              index: events.length,
              action,
              toolName,
              files,
              timestamp: ts,
              playbackTime: 0, // computed below
            });
          }
        } catch { /* skip malformed */ }
      }

      if (events.length === 0) return null;

      // Map to fixed 10s timeline
      const TOTAL_MS = 10000;

      // For small event counts (< 100), always use uniform distribution.
      // Proportional mapping causes events to clump at the end when most
      // activity happens in the final minutes of a long session.
      if (events.length < 100) {
        const gap = TOTAL_MS / Math.max(1, events.length);
        for (let i = 0; i < events.length; i++) {
          events[i].playbackTime = Math.min(TOTAL_MS - 100, i * gap);
        }
      } else {
        // Large event sets: proportional mapping with minimum gap
        const firstTs = events[0].timestamp;
        const lastTs = events[events.length - 1].timestamp;
        const timeSpan = lastTs - firstTs;
        if (timeSpan > 1000) {
          for (const ev of events) {
            ev.playbackTime = ((ev.timestamp - firstTs) / timeSpan) * TOTAL_MS;
          }
        } else {
          const gap = TOTAL_MS / Math.max(1, events.length);
          for (let i = 0; i < events.length; i++) {
            events[i].playbackTime = i * gap;
          }
        }
        // Ensure minimum gap between events (50ms) so rapid bursts are visually distinguishable
        for (let i = 1; i < events.length; i++) {
          if (events[i].playbackTime - events[i - 1].playbackTime < 50) {
            events[i].playbackTime = events[i - 1].playbackTime + 50;
          }
        }
        // Clamp to TOTAL_MS
        for (const ev of events) {
          ev.playbackTime = Math.min(TOTAL_MS, ev.playbackTime);
        }
      }

      return { sessionId, events, totalDuration: TOTAL_MS };
    } catch {
      return null;
    }
  }

  stop(): void {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();
    for (const watcher of this.watchers.values()) {
      watcher.close();
    }
    this.watchers.clear();
    this.filePositions.clear();
    this.sessionMeta.clear();
    if (this.dirWatcher) {
      this.dirWatcher.close();
      this.dirWatcher = null;
    }
  }
}
