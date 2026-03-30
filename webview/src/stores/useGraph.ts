/**
 * useGraph.ts — Zustand store for Neural Map state.
 *
 * Receives data from Extension Host via postMessage bridge.
 */

import { create } from 'zustand';
import { onExtensionMessage, notifyReady, postToExtension } from '../lib/vscode-bridge';

// ── Types (mirror extension/src/types.ts) ──

export interface GraphNode {
  id: string;
  name: string;
  dir: string;
  ext: string;
  size: number;
  type: string;
  gitStatus?: string;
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

export interface FileActivity {
  sessionId: string;
  taskId: string;      // alias for sessionId (compat with GraphView)
  taskName: string;    // display name
  toolName: string;
  action: string;
  files: string[];
  toolInput?: string;
  timestamp: number;
  agentId?: string;
  rivalSeverity?: string | null;
}

export interface SubAgentInfo {
  id: string;
  model?: string;
  agentType?: string;          // 'Explore', 'Plan', 'general-purpose', etc.
  lastActivity?: number;
  toolCount: number;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

export interface SessionInfo {
  id: string;
  projectPath: string;
  startedAt: number;
  isActive: boolean;
  model?: string;
  firstPrompt?: string;
  permissionMode?: string;
  subAgents: SubAgentInfo[];
  color?: string;
  lastActivity?: number;
  isAnswering?: boolean;
  tokenUsage?: TokenUsage;
  estimatedCost?: number;
}

export interface EditConflict {
  filePath: string;
  sessions: string[];
  severity: 'warning' | 'critical';
  detectedAt: number;
}

export interface PermissionAlert {
  sessionId: string;
  toolName: string;
  toolUseId: string;
  filePath?: string;
  startedAt: number;
  resolved: boolean;
}

export interface FileHistoryEntry {
  sessionId: string;
  action: string;
  toolName: string;
  timestamp: number;
  editInfo?: { oldString?: string; newString?: string };
}

export interface ReplayEvent {
  index: number;
  action: string;
  toolName: string;
  files: string[];
  timestamp: number;
  playbackTime: number;
}

export interface ReplayState {
  active: boolean;
  sessionId: string;
  events: ReplayEvent[];
  currentEventIndex: number;
  startedAt: number;
}

// Session color palette (golden angle HSL for max distinction)
const SESSION_COLORS = [
  '#3b82f6', '#8b5cf6', '#f59e0b', '#ef4444',
  '#10b981', '#ec4899', '#06b6d4', '#f97316',
  '#6366f1', '#14b8a6', '#e879f9', '#84cc16',
];
let _colorIdx = 0;
function nextSessionColor(): string {
  return SESSION_COLORS[_colorIdx++ % SESSION_COLORS.length];
}

// ── Store ──

interface GraphStore {
  // Graph data
  graphData: GraphData | null;
  fileActivity: FileActivity[];
  sessions: Map<string, SessionInfo>;

  // UI state
  selectedNodeId: string | null;
  hoveredNodeId: string | null;
  thinkingSessions: Set<string>;
  focusedSessions: Set<string>;       // sessions highlighted on Neural Map
  _pinnedSessions: Set<string>;       // click-pinned (permanent until unclick)
  _hoveredSessions: Set<string>;      // hover-added (temporary)

  // Compatibility fields (used by NeuralMap, ported from GraphView)
  focusedSession: string | null;      // compat: first focused session or null
  focusedTeam: string | null;
  focusedWorkerId: string | null;
  workerHeartbeat: Record<string, number>;
  thinkingWorkers: Record<string, boolean>;
  scopeConflicts: Record<string, any>;
  tasks: Record<string, any>;
  teams: Record<string, any>;

  // Hidden sessions (activity overlay disabled)
  hiddenSessions: Set<string>;

  // Phase 2
  editConflicts: EditConflict[];
  permissionAlerts: Map<string, PermissionAlert>;
  fileHistoryCache: Map<string, FileHistoryEntry[]>;
  fileContentCache: Map<string, { content: string; language: string; editRanges?: Array<{ startLine: number; endLine: number; sessionId: string }> }>;
  replayState: ReplayState | null;

  // Config
  projectPath: string;
  hookPort: number;

  // Actions
  setGraphData: (data: GraphData) => void;
  addFileActivity: (activity: FileActivity) => void;
  setSelectedNode: (nodeId: string | null) => void;
  setHoveredNode: (nodeId: string | null) => void;
  addSession: (session: SessionInfo) => void;
  updateSession: (session: SessionInfo) => void;
  removeSession: (sessionId: string) => void;
  setThinking: (sessionId: string, thinking: boolean) => void;
  // Focus: multi-session Set with pin/hover layers
  setFocusedSessions: (sessions: Set<string>) => void;
  addFocusedSession: (sessionId: string, source: 'pin' | 'hover') => void;
  removeFocusedSession: (sessionId: string, source: 'pin' | 'hover') => void;
  /** @deprecated compat — use focusedSessions Set instead */
  setFocusedSession: (sessionId: string | null) => void;
  setConfig: (config: { projectPath: string; hookPort: number }) => void;
  // Phase 2 actions
  setEditConflicts: (conflicts: EditConflict[]) => void;
  setPermissionAlert: (alert: PermissionAlert) => void;
  setFileHistory: (filePath: string, entries: FileHistoryEntry[]) => void;
  setFileContent: (filePath: string, data: { content: string; language: string; editRanges?: Array<{ startLine: number; endLine: number; sessionId: string }> }) => void;
  toggleHiddenSession: (sessionId: string) => void;
  startReplay: (sessionId: string) => void;
  stopReplay: () => void;
  setReplayData: (data: { sessionId: string; events: ReplayEvent[]; totalDuration: number }) => void;
}

export const useGraph = create<GraphStore>((set, get) => ({
  graphData: null,
  fileActivity: [],
  sessions: new Map(),
  selectedNodeId: null,
  hoveredNodeId: null,
  thinkingSessions: new Set(),
  focusedSessions: new Set(),
  _pinnedSessions: new Set(),
  _hoveredSessions: new Set(),
  focusedSession: null,
  focusedTeam: null,
  focusedWorkerId: null,
  workerHeartbeat: {},
  thinkingWorkers: {},
  scopeConflicts: {},
  tasks: {},
  teams: {},

  hiddenSessions: new Set(),

  editConflicts: [],
  permissionAlerts: new Map(),
  fileHistoryCache: new Map(),
  fileContentCache: new Map(),
  replayState: null,

  projectPath: '',
  hookPort: 0,

  setGraphData: (data) => set({ graphData: data }),

  addFileActivity: (activity) => set(s => {
    // Update heartbeat
    const hb = { ...s.workerHeartbeat, [activity.sessionId]: Date.now() };
    // Update or auto-create session
    const sessions = new Map(s.sessions);
    const existing = sessions.get(activity.sessionId);
    if (existing) {
      sessions.set(activity.sessionId, { ...existing, lastActivity: Date.now() });
    } else {
      // Auto-register: session was already running when Neural Map opened
      sessions.set(activity.sessionId, {
        id: activity.sessionId,
        projectPath: s.projectPath,
        startedAt: Date.now(),
        isActive: true,
        subAgents: [],
        color: nextSessionColor(),
        lastActivity: Date.now(),
        firstPrompt: activity.taskName !== `Claude (${activity.sessionId.slice(0, 8)})`
          ? activity.taskName : undefined,
      });
    }
    return {
      fileActivity: [...s.fileActivity.slice(-99), activity],
      workerHeartbeat: hb,
      sessions,
    };
  }),

  setSelectedNode: (nodeId) => set({ selectedNodeId: nodeId }),
  setHoveredNode: (nodeId) => set({ hoveredNodeId: nodeId }),

  addSession: (session) => set(s => {
    const sessions = new Map(s.sessions);
    const existing = sessions.get(session.id);
    if (existing) {
      // Already registered — merge metadata, keep color
      sessions.set(session.id, {
        ...existing,
        isActive: session.isActive,
        lastActivity: session.lastActivity || existing.lastActivity,
        model: session.model || existing.model,
        firstPrompt: session.firstPrompt || existing.firstPrompt,
      });
    } else {
      // New session — assign color
      if (!session.color) session.color = nextSessionColor();
      sessions.set(session.id, session);
    }
    return { sessions };
  }),

  updateSession: (session) => set(s => {
    const sessions = new Map(s.sessions);
    const existing = sessions.get(session.id);
    if (existing) {
      // Merge: keep color and startedAt from original, update metadata
      sessions.set(session.id, {
        ...existing,
        model: session.model || existing.model,
        firstPrompt: session.firstPrompt || existing.firstPrompt,
        permissionMode: session.permissionMode || existing.permissionMode,
        subAgents: session.subAgents.length > 0 ? session.subAgents : existing.subAgents,
        lastActivity: session.lastActivity || existing.lastActivity,
        isAnswering: session.isAnswering ?? existing.isAnswering,
        tokenUsage: session.tokenUsage || existing.tokenUsage,
        estimatedCost: session.estimatedCost ?? existing.estimatedCost,
      });
    } else {
      // New session via JSONL (hook may have missed SessionStart)
      if (!session.color) session.color = nextSessionColor();
      sessions.set(session.id, session);
    }
    return { sessions };
  }),

  removeSession: (sessionId) => set(s => {
    const sessions = new Map(s.sessions);
    const existing = sessions.get(sessionId);
    if (existing) {
      // Mark inactive instead of removing (keep in cards as "ended")
      sessions.set(sessionId, { ...existing, isActive: false });
    }
    const thinking = new Set(s.thinkingSessions);
    thinking.delete(sessionId);
    return { sessions, thinkingSessions: thinking };
  }),

  setThinking: (sessionId, thinking) => set(s => {
    const next = new Set(s.thinkingSessions);
    if (thinking) next.add(sessionId); else next.delete(sessionId);
    // Also update compat field
    const tw = { ...s.thinkingWorkers };
    if (thinking) tw[sessionId] = true; else delete tw[sessionId];
    return { thinkingSessions: next, thinkingWorkers: tw };
  }),

  setFocusedSessions: (sessions) => {
    const first = sessions.size > 0 ? sessions.values().next().value : null;
    set({
      focusedSessions: sessions,
      focusedSession: first,
      focusedTeam: first,
    });
  },

  addFocusedSession: (sessionId, source) => set(s => {
    const pinned = new Set(s._pinnedSessions);
    const hovered = new Set(s._hoveredSessions);
    if (source === 'pin') pinned.add(sessionId);
    else hovered.add(sessionId);
    const merged = new Set([...pinned, ...hovered]);
    const first = merged.size > 0 ? merged.values().next().value : null;
    return {
      _pinnedSessions: pinned,
      _hoveredSessions: hovered,
      focusedSessions: merged,
      focusedSession: first,
      focusedTeam: first,
    };
  }),

  removeFocusedSession: (sessionId, source) => set(s => {
    const pinned = new Set(s._pinnedSessions);
    const hovered = new Set(s._hoveredSessions);
    if (source === 'pin') pinned.delete(sessionId);
    else hovered.delete(sessionId);
    const merged = new Set([...pinned, ...hovered]);
    const first = merged.size > 0 ? merged.values().next().value : null;
    return {
      _pinnedSessions: pinned,
      _hoveredSessions: hovered,
      focusedSessions: merged,
      focusedSession: first,
      focusedTeam: first,
    };
  }),

  /** @deprecated compat shim */
  setFocusedSession: (sessionId) => set(s => {
    if (!sessionId) {
      return {
        _pinnedSessions: new Set(),
        _hoveredSessions: new Set(),
        focusedSessions: new Set(),
        focusedSession: null,
        focusedTeam: null,
      };
    }
    const merged = new Set([sessionId]);
    return {
      focusedSessions: merged,
      focusedSession: sessionId,
      focusedTeam: sessionId,
    };
  }),

  setConfig: (config) => set({ projectPath: config.projectPath, hookPort: config.hookPort }),

  // Phase 2 actions
  setEditConflicts: (conflicts) => set({ editConflicts: conflicts }),

  setPermissionAlert: (alert) => set(s => {
    const alerts = new Map(s.permissionAlerts);
    if (alert.resolved) {
      alerts.delete(alert.sessionId);
    } else {
      alerts.set(alert.sessionId, alert);
    }
    return { permissionAlerts: alerts };
  }),

  setFileHistory: (filePath, entries) => set(s => {
    const cache = new Map(s.fileHistoryCache);
    cache.set(filePath, entries);
    return { fileHistoryCache: cache };
  }),

  setFileContent: (filePath, data) => set(s => {
    const cache = new Map(s.fileContentCache);
    cache.set(filePath, data);
    return { fileContentCache: cache };
  }),

  toggleHiddenSession: (sessionId) => set(s => {
    const next = new Set(s.hiddenSessions);
    if (next.has(sessionId)) next.delete(sessionId);
    else next.add(sessionId);
    return { hiddenSessions: next };
  }),

  startReplay: (sessionId) => {
    // Build replay data directly from live fileActivity (no extension round-trip)
    const state = get();
    const activities = state.fileActivity.filter(a => a.sessionId === sessionId && a.files.length > 0);
    if (activities.length === 0) {
      // Fallback: try extension for JSONL history
      postToExtension({ type: 'request-replay', sessionId });
      return;
    }
    const events = activities.map((a, i) => ({
      index: i,
      action: a.action as string,
      toolName: a.toolName,
      files: [...a.files],
      timestamp: a.timestamp,
      playbackTime: 0,
    }));
    set({
      replayState: {
        active: true,
        sessionId,
        events,
        currentEventIndex: -1,
        startedAt: Date.now(),
      },
    });
  },

  setReplayData: (data) => set({
    replayState: {
      active: true,
      sessionId: data.sessionId,
      events: data.events,
      currentEventIndex: -1,
      startedAt: Date.now(),
    },
  }),

  stopReplay: () => set({ replayState: null }),
}));

// ── Bridge: listen for Extension messages ──

export function initBridge(): () => void {
  const unsubscribe = onExtensionMessage((msg) => {
    const store = useGraph.getState();

    switch (msg.type) {
      case 'graph-data':
        store.setGraphData(msg.data);
        break;
      case 'file-activity':
        store.addFileActivity(msg.data as FileActivity);
        break;
      case 'session-start':
        store.addSession(msg.data as SessionInfo);
        break;
      case 'session-update':
        store.updateSession(msg.data as SessionInfo);
        break;
      case 'session-end':
        store.removeSession(msg.data.sessionId);
        break;
      case 'thinking':
        store.setThinking(msg.data.sessionId, true);
        setTimeout(() => store.setThinking(msg.data.sessionId, false), 10000);
        break;
      case 'config':
        store.setConfig(msg.data);
        break;
      // Phase 2
      case 'edit-conflicts':
        store.setEditConflicts(msg.data as EditConflict[]);
        break;
      case 'permission-alert':
        store.setPermissionAlert(msg.data as PermissionAlert);
        break;
      case 'file-history':
        store.setFileHistory((msg.data as any).filePath, (msg.data as any).entries);
        break;
      case 'file-content':
        store.setFileContent((msg.data as any).filePath, msg.data as any);
        break;
      case 'replay-data':
        console.log('[Monet] replay-data received:', (msg.data as any)?.events?.length, 'events, session:', (msg.data as any)?.sessionId);
        store.setReplayData(msg.data as any);
        break;
    }
  });

  notifyReady();

  return unsubscribe;
}
