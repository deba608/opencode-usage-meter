# OpenCode Free Usage Meter — Plan

## Goal

An in-app usage meter for **OpenCode Free models** (`opencode/*-free`, `big-pickle`, …) that warns
*before* the free-tier limit is hit, in both OpenCode hosts:

- **OpenCode terminal UI (TUI)** via `@opencode/plugin/tui` — done and verified.
- **OpenCode Desktop** via a GUI plugin (`gui/plugin.toml`, contract `1.22`) plus a server RPC part
  in the same package — in progress.

Requirements:

- Daily meter: requests used today (UTC) vs. limit, plus tokens.
- Warn at configurable thresholds (default 80% and 95%) with toasts, deduplicated per day and
  persisted across restarts.
- Show "limit reached + resets in …" with a countdown when a `429 FreeUsageLimitError` is active.
- Auto-learn: when a 429 is observed, record the request count at that moment as the observed cap
  so the meter calibrates against reality; ignore temporary 429s (the blocked model worked again that day).
- Commands: show detailed usage (tokens, model breakdown, learned date, pace/ETA), force a refresh,
  forget the learned cap.

## Findings (from research)

### Usage accounting

- Free models have `providerID: "opencode"` and cost `0`. The gateway enforces an opaque daily cap
  and returns HTTP 429 `provider.free-limit` (`FreeUsageLimitError`, with `retryAfterMs`).
- Observed resets cluster at **00:00 UTC**; some 429s give a ~1 h retry time, but requests were
  still blocked hours after it, so the hint is not a reset time. Daily request counts at the limit ranged 120–405, so exact server-side accounting is
  opaque — hence **config + auto-learn**.
- Local usage truth source: `~/.local/share/opencode/opencode.db` (read-only).
  `session_message.data` for assistant messages contains
  `model.{providerID,id}`, `tokens.{input,output,reasoning,cache.{read,write}}`,
  `cost`, `time.created`, and `error.type = "provider.free-limit"` on 429s.

### Terminal TUI host

- OpenCode CLI `v2.4.2` uses `@opencode/plugin/tui`.
- Global plugins are discovered from `~/.config/opencode/plugins/<name>/` (`index.ts` server part,
  `tui.tsx` TUI part). No server part is needed for the TUI host alone.
- The TUI plugin was verified live in CLI v2.4.2: the footer rendered
  `Free 123/407* · 30% · 11M tok`.

### Desktop host

- OpenCode Desktop (`opencode-desktop.exe`, bundled CLI `v2.6.4`) does **not** load terminal TUI
  footer slots. Its own server currently loads only the package's `src/index.ts`, which is a no-op
  today, so nothing renders in the desktop app.
- Desktop plugins are Psychoscript GUI plugins declared by `plugin.toml` (contract `1.22`):
  window half via `module.exports = plugin.defineWindow((ctx) => …)` (CommonJS `.js`/`.jsx`) or
  ESM + JSX `.ts`/`.tsx`. The host strips types and loads the folder directly — no compile step.
- GUI capabilities and APIs used:
  - `ctx.AddSlot({ id, at: "window.bottom", render(view, props) })` renders a full-width strip under
    the window content; output is wrapped in `view.Memo` and built with `ui.*` nodes.
  - `ctx.GetService("Toast")` shows toasts; `ctx.GetService("Dialog")` opens dialogs;
    `ctx.AddCommand(...)` registers palette commands (published as `<plugin>.<id>`).
  - `Server.RpcAsync(rpcId, method, input)` calls a server RPC method and returns a
    `ServerResponse` (`{ ok, status, json, text, error }`). It needs `capabilities = ["server-rpc"]`
    in `plugin.toml`.
- Server part: `Plugin.define((ctx) => …)` registers an RPC with `ctx.rpc.register(Rpc.define({...}), handlers)`.
  The desktop's bundled CLI `v2.6.4` loads this package's `src/index.ts` from the local plugin
  folder, so the RPC handler can reuse `src/db.ts` / `src/usage.ts` / `src/state.ts` and the shared
  config file. `ctx.storage.get/set/remove/scan` is available for persisted state.
- Package layout: `package.json` `exports["./gui-experimental"] = "./gui/plugin.toml"` and `files`
  includes `gui`. The app reads `plugin.toml`, JS/TS/JSX/TSX, JSON, HTML, CSS, WGSL and icons from the
  folder (three levels deep). GUI tsconfig extends `@opencode/plugin/gui-experimental/tsconfig.json`.
- Discovery on desktop: global/local `opencode.json(c)` plugins, `~/.config/opencode/plugins`,
  `<data>/plugins`, shared `rune-opencode/plugins`. First run asks the user to approve the plugin
  and its capabilities per file SHA-256; changed files prompt again.
  `opencode-desktop --plugin-index` / `--plugin-dir` / `--plugin-hot` exist for development.
- The desktop data dir (`%APPDATA%\rune-opencode.stable`) is not the usage database; usage still
  comes from `~/.local/share/opencode/opencode.db`.

## Architecture

```
opencode-usage-meter/
├─ PLAN.md
├─ README.md
├─ package.json            # exports: ".", "./tui", "./gui-experimental" -> ./gui/plugin.toml
├─ src/
│  ├─ usage.ts             # pure logic: day window, free-model filter, aggregation, thresholds, learned cap
│  ├─ state.ts             # pure state helpers: refresh clamp, learned-cap pick, toast dedup
│  ├─ db.ts                # read opencode.db (bun:sqlite, node:sqlite fallback, read-only) + row parsing
│  ├─ tui.tsx              # terminal Plugin.define: footer meter, toasts, palette commands, refresh loop
│  ├─ rpc.ts               # Rpc.define contract for the desktop GUI <-> server bridge (planned)
│  └─ index.ts             # server part: registers the RPC handler (planned)
├─ gui/                    # desktop GUI plugin (planned)
│  ├─ plugin.toml          # id, name, contract "1.22", capabilities = ["server-rpc"], entry
│  ├─ init.js|ts           # window half: window.bottom strip, toasts, commands
│  └─ tsconfig.json        # extends @opencode/plugin/gui-experimental/tsconfig.json
└─ test/
   ├─ usage.test.ts        # unit tests for thresholds, aggregation, auto-learn
   ├─ state.test.ts        # unit tests for refresh clamp, learned-cap pick, toast dedup
   └─ db.test.ts           # fixture SQLite DB → aggregation from DB
```

### Terminal data flow (implemented)

1. On startup and on a refresh tick (30 s + session events), query `opencode.db` for assistant
   messages created since the usage-day start (`resetHourUTC`, default 00:00 UTC).
2. A request counts when `providerID = 'opencode'` and the model is free (`-free` suffix or cost 0).
   Aggregate `requests`, tokens (input, output, reasoning, cache read/write), and the latest
   `provider.free-limit` error (`time`, `retryAfterMs`).
3. Compute state: `limit = learnedCap ?? dailyLimit` (default 200), `percent = requests / limit`,
   status `ok` / `warn` (≥ 80%) / `critical` (≥ 95%) / `limited` (429 with no success since, until the retry time or daily reset, whichever is later).
   Beyond a learned cap, while requests still succeed, the status is `warn` and the label says so.
4. Render `Free 82/87* · 94% · 1.2M tok` in `prompt.footer.status` and `home.footer.status`,
   colored by status.
5. Toast once per threshold crossing per day and once per new limit event; dedup state and learned
   cap live in plugin storage (`usage-meter.saved`), so they survive restarts.
6. `Usage: forget learned free limit` resets the learned cap, records `learnAfter = now`, and
   re-reads usage so only later 429s can teach a new cap.

### Desktop data flow (target)

1. The desktop app loads the GUI part from `gui/plugin.toml` (window half) and the server part
   `src/index.ts` from the same plugin folder.
2. The GUI window half adds a `window.bottom` strip and refreshes on a timer, on focus/refresh
   events and on command.
3. Each refresh calls `Server.RpcAsync("usage-meter", "snapshot", …)`. The server RPC handler reads
   `usage-meter.json` and `opencode.db` via `loadUsage`, computes/learns the cap and persisted
   toast state, and returns a plain JSON snapshot (label, status, percent, detail text, notices).
4. The GUI renders the strip from the snapshot (colored by status) and shows toasts when the
   snapshot carries a new warning/limit notice. It registers the same three commands in the
   command palette.
5. State (learned cap, `learnAfter`, per-day warning flags) is persisted in server storage so it
   survives desktop reloads and does not depend on window state.

### Config (`~/.config/opencode/usage-meter.json`, re-read on every refresh; overridable in TUI plugin options)

| Option | Default | Meaning |
| --- | --- | --- |
| `dailyLimit` | `200` | Daily request cap used for the meter |
| `warnPercent` | `80` | First warning threshold |
| `criticalPercent` | `95` | Second warning threshold |
| `refreshMs` | `30000` | Poll interval |
| `resetHourUTC` | `0` | Hour (UTC) the day rolls over |

## Tasks

### Done

- [x] Research terminal TUI plugin API, DB schema, free-limit behaviour
- [x] Create repo + this plan
- [x] `usage.ts` pure aggregation/threshold/auto-learn logic
- [x] `usage.test.ts` unit tests (TDD)
- [x] `db.ts` DB reader (read-only SQLite)
- [x] `db.test.ts` fixture DB tests
- [x] `tui.tsx` plugin: slot meter, toasts, commands, refresh loop
- [x] Install into `~/.config/opencode/plugins/usage-meter` and smoke-test in OpenCode CLI
- [x] Harden accounting: persisted warning state (`state.ts`), burst-429 filter, model breakdown, pace/ETA
- [x] Update README + PLAN for the desktop direction
- [x] Research desktop GUI plugin API, manifest schema, discovery, RPC and storage

### Desktop support (in progress)

- [ ] Server RPC: define contract in `src/rpc.ts`, register handler in `src/index.ts` reusing
      `db.ts` / `usage.ts` / `state.ts`, persist learned/warned state via server storage
- [ ] Bump `@opencode/plugin` types for the server build and add GUI tsconfig/types (2.6.4)
- [ ] `gui/plugin.toml`: `id = "usage-meter"`, contract `1.22`, `capabilities = ["server-rpc"]`, entry
- [ ] `gui/init.*` window half: `window.bottom` strip, colored meter, toasts, three palette commands
- [ ] Update `package.json`: `exports["./gui-experimental"]`, include `gui` in `files`
- [ ] Typecheck server + GUI, run unit tests
- [ ] Load in OpenCode Desktop, approve plugin, verify strip/commands/toasts and logs
- [ ] Update README status/notes after verification
