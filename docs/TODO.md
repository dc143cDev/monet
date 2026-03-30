# Development TODO

Tracked development tasks and planned improvements for Monet.

---

## Pre-Release (Beta)

- [ ] Capture screenshots and record GIFs for README (demo, session cards, replay, activity overlay)
- [ ] Publish to VS Code Marketplace
- [ ] Verify PixiJS v8 WebGL works without `unsafe-eval` CSP (current assumption: required for shader compilation)
- [ ] Test on Windows / Linux (currently developed and tested on macOS only)

## Performance

- [ ] Large project optimization (5000+ files) — data-level LOD with cluster collapsing
- [ ] Progressive graph loading — render visible clusters first, expand on zoom
- [ ] WebGPU compute shaders for force simulation (experimental, PixiJS v8 supports WebGPU)
- [ ] Chunk `webview.js` bundle (currently 536KB) via Vite manual chunks

## Replay

- [ ] Timeline editor UI — scrub bar, pause/resume, speed control (0.5x–4x)
- [ ] Segment selection — replay a specific time range, not always the full session
- [ ] Event filtering — show only edits, only reads, or specific file types
- [ ] Replay comparison — overlay two sessions side by side

## Session Management

- [ ] Session history browser — list past sessions from JSONL files, not just active ones
- [ ] Session naming — user-editable names instead of first-prompt snippet
- [ ] Session grouping — manual tags or auto-detected project branches

## Visualization

- [ ] Minimap — small overview in corner showing full graph with viewport indicator
- [ ] File diff preview — show inline diff in tooltip when Claude edits a file
- [ ] Heatmap mode — color nodes by edit frequency across all sessions
- [ ] Directory collapse — click a cluster to collapse it into a single mega-node

## Architecture

- [ ] Shared types package — eliminate type duplication between extension/ and webview/
- [ ] Type the `stateRef` object in NeuralMap.tsx (currently `any`)
- [ ] Type all `st: any` parameters in neural-map/ module files
- [ ] Replace debug `appendFileSync` calls with proper logging infrastructure (done in hook-server, verify no others remain)
- [ ] POST body size limit on hook server (prevent OOM from malformed payloads)

## Phase 2 — Web Dashboard

- [ ] Multi-project view — aggregate sessions across workspaces
- [ ] Session history timeline — browse and replay past sessions from any project
- [ ] Team view — multiple developers' Claude sessions on a shared dashboard
- [ ] Persistent storage — session metadata beyond JSONL file lifetime

## Phase 3 — Desktop App (Tauri)

- [ ] System tray presence — always-on monitoring without VSCode
- [ ] Global hotkey to show/hide Neural Map
- [ ] Cross-project graph — visualize relationships between projects

## Explored but Deferred

- [ ] Multi-engine support (Gemini CLI, Codex) — deferred: would dilute Claude-specific integration depth
- [ ] PreToolUse blocking (permission gate) — deferred: CPU overhead 2x, non-blocking observer is sufficient
- [ ] Real-time git diff overlay on nodes — deferred: git operations in hot loop are too expensive

---

*Last updated: 2026-03-30*
