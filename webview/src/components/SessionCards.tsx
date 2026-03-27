/**
 * SessionCards.tsx — Floating overlay showing active Claude Code sessions.
 *
 * Each card shows:
 * - Session color + Claude mascot icon (tinted)
 * - Session name (first prompt snippet or "Claude (id)")
 * - Model name
 * - Current activity (last tool use)
 * - Sub-agents (if any)
 * - Permission mode
 * - Elapsed time
 */

import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { useGraph, SessionInfo, FileActivity } from '../stores/useGraph';

// Claude mascot SVG (octopus/jellyfish shape — simplified path)
const CLAUDE_MASCOT = (
  <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor">
    <path d="M12 2C8.13 2 5 5.13 5 9c0 2.38 1.19 4.47 3 5.74V17c0 .55.45 1 1 1h6c.55 0 1-.45 1-1v-2.26c1.81-1.27 3-3.36 3-5.74 0-3.87-3.13-7-7-7zm-2 15v1c0 .55.45 1 1 1h2c.55 0 1-.45 1-1v-1h-4zm-1 3c0 .55.45 1 1 1h4c.55 0 1-.45 1-1v-.5H9v.5z"/>
  </svg>
);

const ACTION_LABELS: Record<string, string> = {
  read: 'Reading', edit: 'Editing', write: 'Writing',
  bash: 'Running', glob: 'Searching', grep: 'Searching',
  git: 'Git', persisted: 'Saved', commit: 'Committing',
};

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

export default function SessionCards() {
  const sessions = useGraph(s => s.sessions);
  const fileActivity = useGraph(s => s.fileActivity);
  const thinkingSessions = useGraph(s => s.thinkingSessions);
  const focusedSession = useGraph(s => s.focusedSession);
  const setFocusedSession = useGraph(s => s.setFocusedSession);

  const [expandedSessions, setExpandedSessions] = useState<Set<string>>(new Set());

  // Force re-render every 2s for elapsed time
  const [, setTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setTick(n => n + 1), 2000);
    return () => clearInterval(t);
  }, []);

  const sessionList = useMemo(() => {
    return Array.from(sessions.values()).sort((a, b) => {
      if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
      return b.startedAt - a.startedAt;
    });
  }, [sessions]);

  // Hover: set focused session (for map highlight)
  // But if any cards are expanded/pinned, don't clear focus on leave
  const handleMouseEnter = useCallback((id: string) => {
    setFocusedSession(id);
  }, [setFocusedSession]);

  const handleMouseLeave = useCallback(() => {
    // If expanded cards exist, keep the last-hovered or first expanded focused
    if (expandedSessions.size > 0) return;
    setFocusedSession(null);
  }, [expandedSessions, setFocusedSession]);

  // Click: toggle expansion + pin highlight
  const handleClick = useCallback((id: string) => {
    setExpandedSessions(prev => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      // Update focus: if any expanded, focus the clicked one
      if (next.size > 0) {
        setFocusedSession(id);
      } else {
        setFocusedSession(null);
      }
      return next;
    });
  }, [setFocusedSession]);

  // Close expanded card (X button)
  const handleClose = useCallback((e: React.MouseEvent, id: string) => {
    e.stopPropagation();
    setExpandedSessions(prev => {
      const next = new Set(prev);
      next.delete(id);
      if (next.size === 0) {
        setFocusedSession(null);
      } else {
        // Focus remaining expanded card
        setFocusedSession(next.values().next().value);
      }
      return next;
    });
  }, [setFocusedSession]);

  if (sessionList.length === 0) return null;

  return (
    <div className="session-cards-overlay">
      <div className="session-cards-scroll">
        {sessionList.map(session => {
          const lastAct = getLastActivity(session.id, fileActivity);
          const isThinking = thinkingSessions.has(session.id);
          const isFocused = focusedSession === session.id;
          const isExpanded = expandedSessions.has(session.id);
          const isPinned = isExpanded; // pinned = expanded (highlight stays)
          const color = session.color || '#3b82f6';

          return (
            <div
              key={session.id}
              className={`session-card ${!session.isActive ? 'session-ended' : ''} ${isFocused || isPinned ? 'session-focused' : ''} ${isExpanded ? 'session-expanded' : ''}`}
              style={{ '--session-color': color } as React.CSSProperties}
              onMouseEnter={() => handleMouseEnter(session.id)}
              onMouseLeave={handleMouseLeave}
              onClick={() => handleClick(session.id)}
            >
              {/* Top accent bar */}
              <div className="session-card-accent" style={{ background: color }} />

              {/* Header: mascot + name + close button if expanded */}
              <div className="session-card-header">
                <span className="session-mascot" style={{ color }}>
                  {CLAUDE_MASCOT}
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
                {isExpanded ? (
                  <button className="session-close-btn" onClick={(e) => handleClose(e, session.id)}>{'\u00d7'}</button>
                ) : (
                  <span className={`session-status ${session.isActive ? 'active' : 'ended'}`}>
                    {session.isActive ? (isThinking ? 'thinking' : 'active') : 'ended'}
                  </span>
                )}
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
              {session.subAgents && session.subAgents.length > 0 && (
                <div className="session-subagents">
                  {session.subAgents.map(agent => (
                    <span key={agent.id} className="session-subagent-badge">
                      {'\u2442'} {shortModel(agent.model) || 'sub'} ({agent.toolCount})
                    </span>
                  ))}
                </div>
              )}

              {/* Expanded: activity history */}
              {isExpanded && (
                <div className="session-history-container">
                  <div className="session-history-scroll">
                    {getSessionHistory(session.id, fileActivity).slice().reverse().map((act, i) => (
                      <div key={`${act.timestamp}-${i}`} className="session-history-item">
                        <span className="session-history-time">{formatTime(act.timestamp)}</span>
                        <span className="session-history-action">{ACTION_LABELS[act.action] || act.action}</span>
                        <span className="session-history-file">{act.files[0] || act.toolInput?.slice(0, 30) || ''}</span>
                      </div>
                    ))}
                    {getSessionHistory(session.id, fileActivity).length === 0 && (
                      <div className="session-history-empty">No activity yet</div>
                    )}
                  </div>
                </div>
              )}

              {/* Footer: elapsed + permission mode */}
              <div className="session-card-footer">
                <span className="session-elapsed">{elapsed(session.startedAt)}</span>
                {session.permissionMode && (
                  <span className="session-mode">{session.permissionMode}</span>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
