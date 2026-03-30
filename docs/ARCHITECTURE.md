# Architecture

Technical overview of Monet's internal design.

---

## System Overview

Monet is a VSCode/Cursor extension that visualizes Claude Code's real-time file activity on a force-directed code graph. It consists of two processes communicating via the VSCode WebView postMessage API.

```
Claude Code (CLI / Extension / Desktop)
        │
        │ HTTP Hook events (PostToolUse, SessionStart, SessionEnd)
        ▼
┌─ Extension Host (Node.js) ──────────────────────────────┐
│                                                          │
│  hook-server.ts    ◄── HTTP POST on localhost:48957      │
│  jsonl-watcher.ts  ◄── fs.watch on ~/.claude/projects/   │
│  graph-builder.ts  ◄── workspace file scan + imports     │
│  extension.ts      ←   orchestrator, WebView lifecycle   │
│  pricing.ts        ←   model-specific token cost calc    │
│  types.ts          ←   shared type definitions           │
│                                                          │
└─────────────── postMessage bridge ───────────────────────┘
                         │
                         ▼
┌─ WebView (React + PixiJS v8) ───────────────────────────┐
│                                                          │
│  App.tsx              ← entry, bridge init               │
│  useGraph.ts          ← Zustand store, message handler   │
│  NeuralMap.tsx        ← PixiJS app, event handlers,      │
│                         replay engine, file activity      │
│  SessionCards.tsx     ← floating session card overlay     │
│  vscode-bridge.ts    ← postMessage abstraction           │
│                                                          │
│  neural-map/                                             │
│    colors.ts          ← theme, color utilities           │
│    physics.ts         ← cluster tree, force hierarchy    │
│    sprites.ts         ← node sprite creation, LOD, hit   │
│    effects.ts         ← per-frame orchestrator (main)    │
│    clusters.ts        ← directory boundaries, labels     │
│    interactions.ts    ← hover dimming, zoom-to-fit       │
│    links.ts           ← edge rendering, 1-hop tinting   │
│                                                          │
│  workers/                                                │
│    simulation-worker.ts ← d3-force on dedicated thread   │
│                                                          │
└──────────────────────────────────────────────────────────┘
```

## Data Flow

### 1. Hook Events (Primary)

```
Claude Code tool use
  → PostToolUse HTTP POST to localhost:48957
  → hook-server.ts: parse HookEvent, normalize to FileActivity
  → extension.ts: project filtering (cwd match OR file path match)
  → postMessage('file-activity', activity)
  → useGraph.ts: addFileActivity() updates Zustand store
  → NeuralMap.tsx: useEffect processes new activities
  → effects.ts: updateFrame() renders glow, ripple, trail, particle
```

### 2. JSONL Metadata (Supplementary)

```
Claude Code writes ~/.claude/projects/{encoded}/{session}.jsonl
  → jsonl-watcher.ts: fs.watch detects file change (300ms debounce)
  → readNewLines(): parse new JSON lines since last position
  → Extract: model, firstPrompt, subAgents, tokenUsage, permissionMode
  → postMessage('session-update', sessionInfo)
  → useGraph.ts: updateSession() merges metadata into store
  → SessionCards.tsx: re-renders with enriched session data
```

### 3. Graph Construction (One-time)

```
extension.ts: WebView sends 'ready'
  → graph-builder.ts: scanProjectFiles() walks workspace
  → parseImports() resolves import/require for JS/TS/Py/CSS
  → getGitStatus() annotates nodes
  → postMessage('graph-data', { nodes, edges, clusters })
  → NeuralMap.tsx: initializes d3-force simulation (WebWorker)
  → simulation-worker.ts: computes positions, sends Float64Array
  → sprites.ts: creates PixiJS sprites for each node
```

## Rendering Pipeline

The main render loop runs at 60fps via PixiJS's ticker. Each frame:

1. **Position sync** — Apply positions from WebWorker's Float64Array to sprite containers
2. **updateFrame()** (effects.ts) — The main per-frame orchestrator:
   - **Hot/cold split** — Active nodes (~1-5%) get full visual processing; cold nodes only update position (throttled to every 6th frame)
   - **Viewport culling** — Off-screen cold nodes skip all processing
   - **Node visuals** — Glow lifecycle, organic breathing, edit heat stages, creation glow, fade-in/fade-out
   - **Cluster boundaries** — Solid circles with per-cluster alpha, WoW-style labels with screen-space sweet spot
   - **Ripples** — Expanding circles on tool use events
   - **Traveling particles** — Sprites moving along active trail paths
   - **Worker trails** — Quadratic Bezier curves through visited nodes, time-based alpha decay
3. **updateHoverState()** (interactions.ts) — Smooth alpha lerp for focus dimming
4. **updateLinkPositions()** (links.ts) — Batch stroke rendering with 1-hop color tinting

## Session Detection Strategy

Monet must detect Claude sessions regardless of how they were launched:

| Launch method | Detection | Notes |
|---------------|-----------|-------|
| VSCode Extension | Hook (cwd match) | Most common case |
| Terminal CLI (same project) | Hook (cwd match) | Direct match |
| Terminal CLI (different cwd) | Hook (file path match) | Checks tool_input paths against project |
| Desktop app | Hook (transcript_path match) | Encoded project path in transcript |
| Pre-existing session | JSONL Watcher | Tail scan for metadata, watches for new lines |

Project filtering logic in `hook-server.ts`:
1. `isThisProject(cwd)` — Does the event's cwd start with our workspace path?
2. `hasProjectFiles(event)` — Do any tool_input fields contain our project path?
3. `_externalSessions` set — Was this session previously detected via file path match?

## Key Design Decisions

1. **Fixed port 48957** — External CLI sessions cache the hook URL at launch. Random ports break reconnection after Extension reload.

2. **HTTP Hook + Command Hook dual registration** — HTTP for VSCode extension (direct), command hook (`curl -d @-`) for CLI sessions that pass data via stdin.

3. **JSONL watcher is fallback, not primary** — Hook server provides real-time events; JSONL enriches with metadata that hooks don't carry (model, tokens, first prompt).

4. **Graph built once** — Full project scan is expensive. New files are inserted incrementally; full rebuild only on manual refresh.

5. **WebWorker simulation** — d3-force runs on a dedicated thread to keep the main thread free for 60fps rendering. Positions transferred via Float64Array (zero-copy).

6. **Hot/cold node split** — Only active nodes (~1-5%) get per-frame visual processing. Cold nodes update position only, throttled to every 6th frame. This is the key to scaling beyond 2000 nodes.

## Build System

```
monet/
├── extension/        ← esbuild → dist/extension.js (CommonJS)
├── webview/          ← Vite → extension/media/ (ESM, chunked)
├── package.json      ← npm workspaces root
```

- Extension code: bundled by esbuild (fast, single file output)
- WebView code: bundled by Vite (React + PixiJS, code-split chunks)
- Development: `npm run link` symlinks `extension/` into `~/.cursor/extensions/`
- No F5 debug host: Neural Map needs real Claude sessions, not an empty sandbox

---

*Last updated: 2026-03-30*
