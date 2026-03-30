/**
 * Monet Neural Map — Shared types between Extension Host and WebView.
 */

// ============================================================
// Claude Code Hook Events (official spec)
// ============================================================

export interface HookEvent {
  session_id: string;
  transcript_path: string;
  cwd: string;
  permission_mode?: string;
  hook_event_name: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  tool_response?: Record<string, unknown>;
  tool_use_id?: string;
  agent_id?: string;
  agent_type?: string;
}

// ============================================================
// Graph Data (project structure)
// ============================================================

export interface GraphNode {
  id: string;         // project-relative file path
  name: string;       // filename
  dir: string;        // parent directory
  ext: string;        // file extension
  size: number;       // bytes
  type: string;       // language type (js, ts, py, swift, etc.)
  lineCount?: number; // number of lines (text files only)
  inDegree?: number;  // number of files that import this file
  // d3-force computed
  x?: number;
  y?: number;
  vx?: number;
  vy?: number;
  fx?: number | null;
  fy?: number | null;
}

export interface GraphEdge {
  source: string;
  target: string;
  type: 'import' | 'directory';
}

export interface GraphCluster {
  id: string;
  dir: string;
  label: string;
  fileCount: number;
}

export interface GraphData {
  nodes: GraphNode[];
  edges: GraphEdge[];
  clusters: GraphCluster[];
}

// ============================================================
// Activity Events (normalized from hooks/JSONL)
// ============================================================

export interface FileActivity {
  sessionId: string;
  taskId: string;              // same as sessionId (each session = one worker for animations)
  taskName: string;            // display name: "Claude (abc12345)" or first prompt snippet
  toolName: string;            // Read, Edit, Write, Bash, Glob, Grep
  action: 'read' | 'edit' | 'write' | 'bash' | 'glob' | 'grep' | 'git' | 'persisted' | 'commit' | 'delete';
  files: string[];             // project-relative paths
  toolInput?: string;          // summarized input (command, pattern, etc.)
  timestamp: number;
  agentId?: string;            // sub-agent ID (if from sub-agent, not main session)
  rivalSeverity?: string | null;
}

// ============================================================
// Session & Sub-Agent Info
// ============================================================

export interface SubAgentInfo {
  id: string;                  // agent_id from hooks or agentId from JSONL
  model?: string;
  agentType?: string;          // 'Explore', 'Plan', 'general-purpose', etc.
  lastActivity?: number;       // timestamp of last seen activity
  toolCount: number;           // number of tool uses observed
}

export interface SessionInfo {
  id: string;
  projectPath: string;
  startedAt: number;
  isActive: boolean;
  // Metadata (enriched from JSONL)
  model?: string;              // claude-sonnet-4-6, claude-haiku-4-5, etc.
  firstPrompt?: string;        // first user message (truncated, used as session name)
  permissionMode?: string;     // default, acceptEdits, etc.
  subAgents: SubAgentInfo[];   // sub-agents spawned by this session
  color?: string;              // assigned session color (hex)
  lastActivity?: number;       // timestamp of last seen activity
  isAnswering?: boolean;       // true when Claude is generating final answer (no tool use)
  // Phase 2: token/cost
  tokenUsage?: TokenUsage;
  estimatedCost?: number;      // USD
}

// ============================================================
// Node Activity History (for hover card)
// ============================================================

export interface NodeActivityEntry {
  sessionId: string;
  action: FileActivity['action'];
  toolInput?: string;
  timestamp: number;
  agentId?: string;
}

// ============================================================
// Token/Cost Tracking
// ============================================================

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

// ============================================================
// Edit Conflict Detection
// ============================================================

export interface EditConflict {
  filePath: string;
  sessions: string[];
  severity: 'warning' | 'critical';
  detectedAt: number;
}

// ============================================================
// Permission Alert
// ============================================================

export interface PermissionAlert {
  sessionId: string;
  toolName: string;
  toolUseId: string;
  filePath?: string;
  startedAt: number;
  resolved: boolean;
}

// ============================================================
// File Activity History (JSONL-sourced, for tooltip)
// ============================================================

export interface FileHistoryEntry {
  sessionId: string;
  action: FileActivity['action'];
  toolName: string;
  timestamp: number;
  editInfo?: {
    oldString?: string;
    newString?: string;
  };
}

// ============================================================
// Session Replay
// ============================================================

export interface ReplayEvent {
  index: number;
  action: FileActivity['action'];
  toolName: string;
  files: string[];
  timestamp: number;
  playbackTime: number;
}

export interface SessionReplayData {
  sessionId: string;
  events: ReplayEvent[];
  totalDuration: number;
}

// ============================================================
// Extension ↔ WebView Messages (postMessage protocol)
// ============================================================

/** Extension → WebView */
export type ExtToWebMessage =
  | { type: 'graph-data'; data: GraphData }
  | { type: 'file-activity'; data: FileActivity }
  | { type: 'session-start'; data: SessionInfo }
  | { type: 'session-update'; data: SessionInfo }
  | { type: 'session-end'; data: { sessionId: string } }
  | { type: 'thinking'; data: { sessionId: string } }
  | { type: 'config'; data: { projectPath: string; hookPort: number } }
  // Phase 2
  | { type: 'edit-conflicts'; data: EditConflict[] }
  | { type: 'permission-alert'; data: PermissionAlert }
  | { type: 'file-content'; data: { filePath: string; content: string; language: string; editRanges?: Array<{ startLine: number; endLine: number; sessionId: string }> } }
  | { type: 'file-history'; data: { filePath: string; entries: FileHistoryEntry[] } }
  | { type: 'replay-data'; data: SessionReplayData };

/** WebView → Extension */
export type WebToExtMessage =
  | { type: 'ready' }
  | { type: 'request-graph' }
  | { type: 'node-selected'; nodeId: string }
  | { type: 'open-file'; filePath: string }
  // Phase 2
  | { type: 'request-file-content'; filePath: string }
  | { type: 'request-file-history'; filePath: string }
  | { type: 'request-replay'; sessionId: string };
