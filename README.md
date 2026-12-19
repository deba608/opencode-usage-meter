<div align="center">

<img src="docs/banner.svg" width="720" alt="OpenCode Usage Meter" />

**Never get blindsided by a `429 FreeUsageLimitError` again.**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![OpenCode](https://img.shields.io/badge/OpenCode-2.4.2%2B-111827.svg)](https://opencode.ai)
[![TypeScript](https://img.shields.io/badge/TypeScript-6.0-3178C6.svg?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Tests](https://img.shields.io/badge/tests-41%20passing-16A34A.svg)](#development)
[![Runtime deps](https://img.shields.io/badge/runtime%20deps-zero-8B5CF6.svg)](#development)

[Install](#installation) · [Configure](#configuration) · [How it works](#how-it-works) · [Development](#development)

</div>

---

An in-app usage meter for [OpenCode](https://opencode.ai) that tracks your usage of **OpenCode Free
models** (`opencode/*-free`, `big-pickle`, …) and warns you *before* the free-tier limit is reached.

OpenCode's free tier returns an opaque `429 FreeUsageLimitError` when you go over. This plugin reads your
local OpenCode database, shows a live meter while you work, warns at configurable thresholds — and learns
the real cap from your own observed `429`s.

## The meter

A one-line, always-on meter lives in your prompt footer (TUI) or as a full-width bottom strip
(OpenCode Desktop), colored **neutral → yellow → red** as you approach the cap:

```text
┌ OpenCode ───────────────────────────────────────────────┐
│ ❱ fix the flaky login test                              │
│ ⋯                                                       │
├─────────────────────────────────────────────────────────┤
│ Free 82/87* · 94% · 1.2M tok                ← the meter │
└─────────────────────────────────────────────────────────┘
```

| Meter state | What you see |
| --- | --- |
| Normal | `Free 12/87* · 14% · 210K tok` |
| Warning threshold | `Free 70/87* · 80% · 1.0M tok` (yellow) + a toast, once per day |
| Critical threshold | `Free 82/87* · 94% · 1.2M tok` (red) + a toast, once per day |
| Limit hit | `Free limit hit · resets in 2h 15m` |

The `*` marks a **learned cap** — see [How it works](#how-it-works).

## Features

| | |
| --- | --- |
| 📊 **Live meter** | Requests used today / cap, percentage, and token total — refreshed every 30 s (configurable) and right after each step finishes. |
| 🔔 **Threshold warnings** | Toasts at 80 % and 95 % of the daily cap (configurable), deduplicated per day and persisted across restarts. |
| ⏳ **Limit countdown** | When a `429` is active: `Free limit hit · resets in 2h 15m`. |
| 🧠 **Auto-learned cap** | Learns the real cap from your observed `429`s (median of your last three limit days, burst 429s skipped) and calibrates the meter from the next refresh on. |
| 🧩 **Command palette** | `Usage: show OpenCode Free usage` — detailed breakdown (tokens, per-model usage, learned date, pace/ETA) · `Usage: refresh OpenCode Free usage` — force a refresh · `Usage: forget learned free limit` — fall back to the configured cap. |
| 🔒 **Local & read-only** | Reads your local OpenCode database read-only. Never writes, never changes OpenCode config, models, or usage. Zero runtime dependencies. |

## Host support

| Host | Status | Requirements |
| --- | --- | --- |
| **OpenCode CLI / TUI** | ✅ Available and verified | OpenCode **2.4.2+** (`@opencode/plugin/tui`) |
| **OpenCode Desktop** | 🚧 In progress (GUI plugin + server RPC) | Desktop with bundled CLI **2.6.4+**, GUI plugin contract **1.22** |

One package serves both hosts: a `@opencode/plugin/tui` plugin for the terminal, plus a GUI plugin
(`gui/plugin.toml`) and server RPC part for OpenCode Desktop.

## Installation

OpenCode discovers local plugins in `~/.config/opencode/plugins/`. On Windows this is
`C:\Users\<you>\.config\opencode\plugins\`. The same folder serves both the terminal and desktop apps.

Link (or copy) this folder into the plugins directory — the junction/symlink means edits in the repo
apply live:

```powershell
# Windows junction (no admin needed)
New-Item -ItemType Directory -Force "$env:USERPROFILE\.config\opencode\plugins" | Out-Null
New-Item -ItemType Junction -Path "$env:USERPROFILE\.config\opencode\plugins\usage-meter" -Target "<path-to-opencode-usage-meter>"
```

```bash
# macOS / Linux
ln -s /path/to/opencode-usage-meter ~/.config/opencode/plugins/usage-meter
```

> OpenCode reloads changed plugins/config automatically — if the meter does not appear, run
> `opencode service restart` or `/reload` in the TUI.

### OpenCode Desktop

Desktop picks up GUI plugins from the same `~/.config/opencode/plugins` folder, plus its `<data>/plugins`
directory and the shared `rune-opencode/plugins` folder. The GUI plugin API is experimental and this
package targets contract `1.22` (bundled CLI **2.6.4+**).

- On first run the desktop app asks you to enable the plugin and lists the `server-rpc` capability it requests.
- Approval is tied to the SHA-256 hash of the plugin files, so the app asks again when the plugin changes.
- Restart the app if the bottom strip does not appear after enabling the plugin.

### Alternatives

- Put the folder in a project's `.opencode/plugins/usage-meter`.
- Or reference the path from `opencode.json(c)` (relative to that config file) instead of copying:

  ```jsonc
  {
    "$schema": "https://opencode.ai/config.json",
    "plugins": ["./plugins/opencode-usage-meter"]
  }
  ```

## Configuration

Create `~/.config/opencode/usage-meter.json` (or set `configPath` in plugin options). It is re-read on
every refresh, so edits apply within ~30 seconds without restarting OpenCode:

```json
{
  "dailyLimit": 200,
  "warnPercent": 80,
  "criticalPercent": 95,
  "resetHourUTC": 0,
  "refreshMs": 30000
}
```

| Key | Default | Meaning |
| --- | --- | --- |
| `dailyLimit` | `200` | Daily request cap used for the meter. Only used until a cap is learned. |
| `warnPercent` | `80` | First warning toast threshold, in percent of the effective cap. |
| `criticalPercent` | `95` | Second warning toast threshold. Clamped to be ≥ `warnPercent`. |
| `resetHourUTC` | `0` | Hour (0–23, UTC) at which the usage day rolls over. OpenCode Free resets around 00:00 UTC. |
| `refreshMs` | `30000` | Poll interval in milliseconds (clamped to 5 s – 1 h). The meter also refreshes right after a step finishes. |

In the terminal, the same keys can also be passed as plugin options:

```jsonc
{
  "plugins": [
    {
      "package": "./plugins/opencode-usage-meter",
      "options": { "dailyLimit": 150, "warnPercent": 75 }
    }
  ]
}
```

Other options: `dbPath` (override the OpenCode database path; defaults to
`~/.local/share/opencode/opencode.db`, env `OPENCODE_USAGE_DB` works too), `configPath`.

## How it works

<details>
<summary><b>Usage accounting</b></summary>

- Usage is read from `~/.local/share/opencode/opencode.db` **read-only** (`bun:sqlite` inside OpenCode,
  `node:sqlite` in tests) for `session_message` rows since the start of the current usage day. The terminal
  TUI part queries the DB directly; in OpenCode Desktop the GUI window part calls the server RPC part in
  this package, which does the same read.
- A request counts if it is a successful assistant step on provider `opencode` whose model is free
  (`*-free` suffix or cost `0`). Token counts come from the message's `tokens` field.
- A `provider.free-limit` error records a limit event with its `retryAfterMs`. While the retry window is
  active the meter shows `Free limit hit · resets in …`.

</details>

<details>
<summary><b>Auto-learn</b></summary>

Auto-learn counts the successful requests on each limit day before its last 429 (skipping burst limits: a
retry of at most an hour that ends well before the daily rollover). The median of the three most recent
limit days within 30 days is stored as the learned cap (`*` in the meter) along with the latest date.
`Usage: forget learned free limit` clears it persistently, so only 429s that happen *after* that point can
teach a new cap.

</details>

## Limitations

- OpenCode's server-side free-tier accounting is not documented and appears to reset around 00:00 UTC. The
  learned cap is an empirical estimate from your own 429s; the configured `dailyLimit` is the fallback
  before the first 429.
- Counts are per local OpenCode database. Other devices/accounts using the same free pool are not included.
- The plugin is read-only: it never changes OpenCode config, models, or usage.

## Development

```sh
npm test           # unit + fixture-DB tests (Node >= 22.5, built-in test runner, no extra deps)
npm run typecheck  # tsc --noEmit
```

| Path | Purpose |
| --- | --- |
| `src/usage.ts` | Pure accounting: day window, thresholds, auto-learn, model/pace details, formatting |
| `src/state.ts` | Pure state helpers: refresh clamping, learned-cap selection, toast deduplication |
| `src/learn.ts` | Learned-cap history scan shared by both hosts |
| `src/db.ts` | Read-only SQLite reader + row parsing |
| `src/tui.tsx` | TUI plugin: slots, toasts, commands, refresh loop |
| `src/rpc.ts` | Server RPC definition (for OpenCode Desktop) |
| `src/index.ts` | Server part: registers the RPC (no-op for TUI-only hosts) |
| `gui/` | Desktop GUI plugin: `plugin.toml` (contract 1.22) + window half |
| `test/` | `node:test` suites |

---

<div align="center">

Licensed under the [MIT License](./LICENSE) © 2026 [Debashish Pradhan](https://github.com/deba608)

</div>
