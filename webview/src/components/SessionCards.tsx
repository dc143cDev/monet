/**
 * SessionCards.tsx — Floating overlay showing active Claude Code sessions.
 *
 * Each card shows:
 * - Circular status icon (session-colored, action-aware)
 * - Session name (first prompt snippet or "Claude (id)")
 * - Model name
 * - Current activity (last tool use)
 * - Sub-agents (if any)
 * - Permission mode
 * - Elapsed time
 *
 * Click = permanent toggle (pin highlight on Neural Map)
 * Hover = temporary highlight (clears on leave unless pinned)
 */

import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { useGraph, SessionInfo, FileActivity, EditConflict } from '../stores/useGraph';
import { postToExtension } from '../lib/vscode-bridge';

// ── Status-aware icon SVGs ──

const ICON_SPARKLE = (
  <svg viewBox="0 0 16 16" fill="currentColor">
    <path d="M8 0l1.5 4.5L14 6l-4.5 1.5L8 12l-1.5-4.5L2 6l4.5-1.5z"/>
    <path d="M12 10l.75 2.25L15 13l-2.25.75L12 16l-.75-2.25L9 13l2.25-.75z" opacity="0.6"/>
  </svg>
);

const ICON_READ = (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="7" cy="7" r="4"/>
    <line x1="10" y1="10" x2="14" y2="14"/>
  </svg>
);

const ICON_EDIT = (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    <path d="M11.5 1.5l3 3L5 14H2v-3z"/>
  </svg>
);

const ICON_SEARCH = (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    <path d="M2 4h12M4 8h8M6 12h4"/>
  </svg>
);

const ICON_TERMINAL = (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    <path d="M3 4l4 4-4 4"/>
    <line x1="9" y1="12" x2="13" y2="12"/>
  </svg>
);

const ICON_THINKING = (
  <svg viewBox="0 0 16 16" fill="currentColor">
    <circle cx="3" cy="8" r="1.5" opacity="0.4"/>
    <circle cx="8" cy="8" r="1.5" opacity="0.7"/>
    <circle cx="13" cy="8" r="1.5" opacity="1"/>
  </svg>
);

const ICON_ENDED = (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
    <circle cx="8" cy="8" r="5"/>
  </svg>
);

const ICON_GIT = (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="8" cy="3.5" r="1.5"/>
    <circle cx="8" cy="12.5" r="1.5"/>
    <line x1="8" y1="5" x2="8" y2="11"/>
  </svg>
);

const ICON_SAVED = (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    <polyline points="3 8 6.5 11.5 13 5"/>
  </svg>
);

const ICON_PERMISSION = (
  <svg viewBox="0 0 16 16" fill="currentColor">
    <path d="M8 1L1 14h14L8 1zm0 3.5l4.5 8h-9L8 4.5z" opacity="0.3"/>
    <rect x="7.25" y="6.5" width="1.5" height="3.5" rx="0.5"/>
    <circle cx="8" cy="11.5" r="0.85"/>
  </svg>
);

const ICON_REPLAY = (
  <svg viewBox="0 0 16 16" fill="currentColor">
    <polygon points="4,2 14,8 4,14"/>
  </svg>
);

const ICON_STOP = (
  <svg viewBox="0 0 16 16" fill="currentColor">
    <rect x="3" y="3" width="10" height="10" rx="1"/>
  </svg>
);

const ICON_ANSWERING = (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
    <path d="M2 3h12v8H6l-3 2.5V11H2z"/>
    <circle cx="5.5" cy="7" r="0.6" fill="currentColor" stroke="none"/>
    <circle cx="8" cy="7" r="0.6" fill="currentColor" stroke="none"/>
    <circle cx="10.5" cy="7" r="0.6" fill="currentColor" stroke="none"/>
  </svg>
);

function getStatusIcon(action: string | null, isThinking: boolean, isActive: boolean, hasPermissionAlert?: boolean, isAnswering?: boolean): React.ReactNode {
  if (hasPermissionAlert) return ICON_PERMISSION;
  if (!isActive) return ICON_ENDED;
  if (isAnswering) return ICON_ANSWERING;
  if (isThinking) return ICON_THINKING;
  if (!action) return ICON_SPARKLE;
  switch (action) {
    case 'read': return ICON_READ;
    case 'edit': case 'write': return ICON_EDIT;
    case 'glob': case 'grep': return ICON_SEARCH;
    case 'bash': return ICON_TERMINAL;
    case 'git': return ICON_GIT;
    case 'persisted': case 'commit': return ICON_SAVED;
    default: return ICON_SPARKLE;
  }
}

// ── Helpers ──

const ACTION_LABELS: Record<string, string> = {
  read: 'Reading', edit: 'Editing', write: 'Writing',
  bash: 'Running', glob: 'Searching', grep: 'Searching',
  git: 'Git', persisted: 'Saved', commit: 'Committing',
};

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

const MODEL_SHORT: Record<string, string> = {
  'claude-opus-4-6': 'Opus 4.6',
  'claude-sonnet-4-6': 'Sonnet 4.6',
  'claude-haiku-4-5-20251001': 'Haiku 4.5',
  'claude-sonnet-4-5-20250514': 'Sonnet 4.5',
};

function shortModel(model?: string): string {
  if (!model) return '';
  return MODEL_SHORT[model] || model.replace('claude-', '').split('-').slice(0, 2).join(' ');
}

function elapsed(startedAt: number): string {
  const sec = Math.floor((Date.now() - startedAt) / 1000);
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m`;
  return `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`;
}

function getLastActivity(sessionId: string, activities: FileActivity[]): FileActivity | null {
  for (let i = activities.length - 1; i >= 0; i--) {
    if (activities[i].sessionId === sessionId) return activities[i];
  }
  return null;
}

function getSessionHistory(sessionId: string, activities: FileActivity[]): FileActivity[] {
  return activities.filter(a => a.sessionId === sessionId);
}

function formatTime(ts: number): string {
  const d = new Date(ts);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

// ── Component ──

export default function SessionCards() {
  const sessions = useGraph(s => s.sessions);
  const fileActivity = useGraph(s => s.fileActivity);
  const thinkingSessions = useGraph(s => s.thinkingSessions);
  const focusedSessions = useGraph(s => s.focusedSessions);
  const addFocusedSession = useGraph(s => s.addFocusedSession);
  const removeFocusedSession = useGraph(s => s.removeFocusedSession);
  const editConflicts = useGraph(s => s.editConflicts);
  const permissionAlerts = useGraph(s => s.permissionAlerts);
  const hiddenSessions = useGraph(s => s.hiddenSessions);
  const toggleHiddenSession = useGraph(s => s.toggleHiddenSession);
  const replayState = useGraph(s => s.replayState);
  const startReplay = useGraph(s => s.startReplay);
  const stopReplay = useGraph(s => s.stopReplay);

  const [expandedSessions, setExpandedSessions] = useState<Set<string>>(new Set());
  const [dismissedSessions, setDismissedSessions] = useState<Set<string>>(new Set());
  const [cardContextMenu, setCardContextMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  // Force re-render every 2s for elapsed time
  const [, setTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setTick(n => n + 1), 2000);
    return () => clearInterval(t);
  }, []);

  // Close context menu on outside click
  useEffect(() => {
    if (!cardContextMenu) return;
    const close = () => setCardContextMenu(null);
    window.addEventListener('click', close);
    return () => window.removeEventListener('click', close);
  }, [cardContextMenu]);

  // Auto-dismiss ended sessions after 10 seconds
  useEffect(() => {
    const timers: ReturnType<typeof setTimeout>[] = [];
    for (const [id, session] of sessions) {
      if (!session.isActive && !dismissedSessions.has(id)) {
        const timer = setTimeout(() => {
          setDismissedSessions(prev => new Set(prev).add(id));
        }, 10_000);
        timers.push(timer);
      }
    }
    return () => timers.forEach(t => clearTimeout(t));
  }, [sessions, dismissedSessions]);

  // Manual dismiss handler (works for active sessions too)
  const handleDismiss = useCallback((e: React.MouseEvent, id: string) => {
    e.stopPropagation();
    setDismissedSessions(prev => new Set(prev).add(id));
    removeFocusedSession(id, 'pin');
    removeFocusedSession(id, 'hover');
    setExpandedSessions(prev => {
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  }, [removeFocusedSession]);

  // Collect sub-agent session IDs (xxx:yyy format) to exclude from top-level list
  // Also collect sub-agent taskIds from fileActivity that aren't in session.subAgents
  const subAgentIds = useMemo(() => {
    const ids = new Set<string>();
    for (const [id] of sessions) {
      if (id.includes(':')) ids.add(id);
    }
    return ids;
  }, [sessions]);

  // Build a map of parent session -> extra sub-agent info from fileActivity
  const extraSubAgents = useMemo(() => {
    const map = new Map<string, Map<string, { agentId: string; lastActivity: number; toolCount: number; isActive: boolean }>>();
    for (const act of fileActivity) {
      const taskId = act.taskId || act.sessionId;
      if (!taskId || !taskId.includes(':')) continue;
      const [parentId, agentId] = taskId.split(':');
      if (!parentId || !agentId) continue;
      // Check if parent session exists
      if (!sessions.has(parentId)) continue;
      // Check if this sub-agent is already in parent's subAgents
      const parent = sessions.get(parentId);
      const alreadyTracked = parent?.subAgents?.some(s => s.id === agentId);
      if (alreadyTracked) continue;

      if (!map.has(parentId)) map.set(parentId, new Map());
      const agentMap = map.get(parentId)!;
      const existing = agentMap.get(agentId);
      if (existing) {
        existing.toolCount++;
        existing.lastActivity = Math.max(existing.lastActivity, act.timestamp);
      } else {
        agentMap.set(agentId, { agentId, lastActivity: act.timestamp, toolCount: 1, isActive: true });
      }
    }
    return map;
  }, [fileActivity, sessions]);

  const INTERNAL_IDS = new Set(['filesystem', 'editor']);
  const sessionList = useMemo(() => {
    return Array.from(sessions.values())
      .filter(s => !dismissedSessions.has(s.id) && !subAgentIds.has(s.id) && !INTERNAL_IDS.has(s.id))
      .sort((a, b) => {
        if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
        return b.startedAt - a.startedAt;
      });
  }, [sessions, dismissedSessions, subAgentIds]);

  // Hover: temporarily add session to focused set
  const handleMouseEnter = useCallback((id: string) => {
    addFocusedSession(id, 'hover');
  }, [addFocusedSession]);

  // Hover leave: remove only hover-based focus (pinned sessions stay)
  const handleMouseLeave = useCallback((id: string) => {
    removeFocusedSession(id, 'hover');
  }, [removeFocusedSession]);

  // Click: toggle permanent pin
  const handleClick = useCallback((id: string) => {
    setExpandedSessions(prev => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
        removeFocusedSession(id, 'pin');
      } else {
        next.add(id);
        addFocusedSession(id, 'pin');
      }
      return next;
    });
  }, [addFocusedSession, removeFocusedSession]);

  // handleClose removed — card click toggles expand/collapse directly

  // Horizontal scroll: convert vertical wheel on cards to horizontal scroll
  const handleCardWheel = useCallback((e: React.WheelEvent) => {
    if (scrollRef.current && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      scrollRef.current.scrollLeft += e.deltaY;
    }
  }, []);

  if (sessionList.length === 0) return null;

  return (
    <div className="session-cards-overlay">
      <div className="session-cards-scroll" ref={scrollRef}>
        {sessionList.map(session => {
          const lastAct = getLastActivity(session.id, fileActivity);
          const isThinking = thinkingSessions.has(session.id);
          const isFocused = focusedSessions.has(session.id);
          const isExpanded = expandedSessions.has(session.id);
          const color = session.color || '#3b82f6';
          const hasPermission = permissionAlerts.has(session.id);
          const conflictCount = editConflicts.filter(c => c.sessions.includes(session.id)).length;
          const isReplaying = replayState?.active && replayState.sessionId === session.id;
          const isHidden = hiddenSessions.has(session.id);
          const isAnswering = !!session.isAnswering;

          return (
            <div
              key={session.id}
              className={`session-card ${!session.isActive ? 'session-ended' : ''} ${isFocused ? 'session-focused' : ''} ${isExpanded ? 'session-expanded' : ''} ${hasPermission ? 'session-permission-waiting' : ''} ${isHidden ? 'session-hidden' : ''} ${isAnswering ? 'session-answering' : ''}`}
              style={{ '--session-color': color } as React.CSSProperties}
              onMouseEnter={() => handleMouseEnter(session.id)}
              onMouseLeave={() => handleMouseLeave(session.id)}
              onClick={() => handleClick(session.id)}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setCardContextMenu({ id: session.id, x: e.clientX, y: e.clientY });
              }}
              onWheel={handleCardWheel}
            >
              {/* Header: status icon + name + close/status */}
              <div className="session-card-header">
                <span className={`session-status-icon ${isAnswering ? 'status-answering' : ''}`} style={{ '--session-color': color } as React.CSSProperties}>
                  {getStatusIcon(lastAct?.action || null, isThinking, session.isActive, hasPermission, isAnswering)}
                </span>
                <div className="session-card-title">
                  <span className="session-name">
                    {session.firstPrompt
                      ? session.firstPrompt.split(/[.\n]/)[0].slice(0, 50)
                      : `Claude (${session.id.slice(0, 8)})`}
                  </span>
                  {session.model && (
                    <span className="session-model">{shortModel(session.model)}</span>
                  )}
                </div>
                <button
                  className="session-hide-btn"
                  onClick={(e) => { e.stopPropagation(); toggleHiddenSession(session.id); }}
                  title={isHidden ? 'Show overlay' : 'Hide overlay'}
                >
                  {isHidden ? (
                    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" width="12" height="12">
                      <path d="M2 2l12 12"/>
                      <path d="M6.5 6.5a2 2 0 002.8 2.8"/>
                      <path d="M1 8s2.5-5 7-5c1 0 1.8.2 2.6.6M15 8s-2.5 5-7 5c-1.3 0-2.4-.4-3.4-1"/>
                    </svg>
                  ) : (
                    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" width="12" height="12">
                      <path d="M1 8s2.5-5 7-5 7 5 7 5-2.5 5-7 5-7-5-7-5z"/>
                      <circle cx="8" cy="8" r="2"/>
                    </svg>
                  )}
                </button>
              </div>

              {/* Current activity */}
              {lastAct && (
                <div className="session-activity">
                  <span className="session-activity-action">
                    {ACTION_LABELS[lastAct.action] || lastAct.action}
                  </span>
                  <span className="session-activity-file">
                    {lastAct.files[0] ? lastAct.files[0].split('/').pop() : lastAct.toolInput?.slice(0, 40)}
                  </span>
                </div>
              )}

              {/* Sub-agents */}
              {(() => {
                const agents = [...(session.subAgents || [])];
                // Merge extra sub-agents discovered from fileActivity
                const extras = extraSubAgents.get(session.id);
                if (extras) {
                  for (const [agentId, info] of extras) {
                    if (!agents.some(a => a.id === agentId)) {
                      agents.push({ id: agentId, toolCount: info.toolCount, lastActivity: info.lastActivity });
                    }
                  }
                }
                if (agents.length === 0) return null;
                return (
                  <div className="session-subagents">
                    {agents.map(agent => {
                      const subSessionId = `${session.id}:${agent.id}`;
                      const subSession = sessions.get(subSessionId);
                      const subIsActive = subSession ? subSession.isActive : true;
                      const lastActTime = agent.lastActivity
                        ? `${Math.floor((Date.now() - agent.lastActivity) / 1000)}s ago`
                        : '';
                      return (
                        <span key={agent.id} className={`session-subagent-badge ${subIsActive ? 'sub-active' : 'sub-ended'}`}>
                          <span className={`sub-status-dot ${subIsActive ? 'dot-active' : 'dot-ended'}`} />
                          {(agent as any).agentType || shortModel(agent.model) || 'Agent'} {(agent as any).agentType && shortModel(agent.model) ? `· ${shortModel(agent.model)}` : ''} ({agent.toolCount})
                          {lastActTime && <span className="sub-last-activity">{lastActTime}</span>}
                        </span>
                      );
                    })}
                  </div>
                );
              })()}

              {/* Edit conflict badge */}
              {conflictCount > 0 && (
                <div className="session-conflict-badge">
                  {conflictCount} conflict{conflictCount > 1 ? 's' : ''}
                </div>
              )}

              {/* Expanded: activity history */}
              {isExpanded && (
                <div className="session-history-container">
                  <div className="session-history-scroll">
                    {getSessionHistory(session.id, fileActivity).slice().reverse().map((act, i) => {
                      const filePath = act.files[0] || act.toolInput?.slice(0, 60) || '';
                      return (
                        <div key={`${act.timestamp}-${i}`} className="session-history-item" title={filePath}>
                          <span className="session-history-time">{formatTime(act.timestamp)}</span>
                          <span className="session-history-action">{ACTION_LABELS[act.action] || act.action}</span>
                          <span className="session-history-file">{filePath}</span>
                        </div>
                      );
                    })}
                    {getSessionHistory(session.id, fileActivity).length === 0 && (
                      <div className="session-history-empty">No activity yet</div>
                    )}
                  </div>
                </div>
              )}

              {/* Replay timeline bar (when replaying) */}
              {isReplaying && replayState && (
                <div className="session-replay-container">
                  <div className="session-replay-bar">
                    <div className="session-replay-progress" style={{
                      width: `${Math.min(100, ((Date.now() - replayState.startedAt) / 10000) * 100)}%`,
                      background: color,
                    }} />
                  </div>
                </div>
              )}

              {/* Footer: elapsed + tokens + replay button */}
              <div className="session-card-footer">
                <span className="session-elapsed">{elapsed(session.startedAt)}</span>
                {session.tokenUsage && (
                  <span className="session-tokens">
                    {formatTokens(session.tokenUsage.inputTokens + session.tokenUsage.outputTokens)}
                    {session.estimatedCost != null && ` · $${session.estimatedCost.toFixed(2)}`}
                  </span>
                )}
                <button
                  className="session-replay-btn"
                  onClick={(e) => {
                    e.stopPropagation();
                    if (isReplaying) { stopReplay(); } else { startReplay(session.id); }
                  }}
                  title={isReplaying ? 'Stop replay' : 'Replay session'}
                >
                  {isReplaying ? ICON_STOP : ICON_REPLAY}
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {/* Session card context menu */}
      {cardContextMenu && (
        <div className="session-context-menu" style={{
          position: 'fixed',
          left: cardContextMenu.x,
          top: cardContextMenu.y,
          zIndex: 300,
        }} onClick={(e) => e.stopPropagation()}>
          <button className="context-menu-item" onClick={() => {
            handleDismiss({ stopPropagation: () => {} } as any, cardContextMenu.id);
            setCardContextMenu(null);
          }}>Delete Session Card</button>
          <button className="context-menu-item" onClick={() => setCardContextMenu(null)}>Cancel</button>
        </div>
      )}
    </div>
  );
}
