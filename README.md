<div align="center">

<img src="docs/banner.svg" width="960" alt="OpenCode Usage Meter: see your free-tier usage, and get warned before the limit" />

[![License: MIT](https://img.shields.io/badge/license-MIT-3f3f46)](./LICENSE)
[![OpenCode 2.4.2+](https://img.shields.io/badge/OpenCode-2.4.2%2B-3f3f46)](https://opencode.ai)
[![Tests: 41 passing](https://img.shields.io/badge/tests-41%20passing-16a34a)](#development)
[![Runtime dependencies: 0](https://img.shields.io/badge/runtime%20dependencies-0-3f3f46)](./package.json)

[Installation](#installation) · [Configuration](#configuration) · [How it works](#how-it-works) · [Limitations](#limitations) · [Development](#development)

</div>

OpenCode's free tier stops with a `429 FreeUsageLimitError` and shows no usage beforehand. This plugin adds a live
meter to the OpenCode terminal and desktop apps, warns you as you approach the daily limit, and learns where that
limit is from your own history.

It counts **OpenCode Free models only**: provider `opencode`, with a `-free` model ID or zero cost (such as
`big-pickle`). Paid models and other providers are not counted.

## The meter

<img src="docs/meter-states.svg" width="960" alt="The meter in its four states: normal, warning at 82%, critical at 96%, and limit hit with a countdown" />

The label reads *requests used / daily cap · percent · tokens today*. A `*` means the cap was
[learned](#how-it-works) rather than configured. The illustration shows the desktop strip; the terminal shows the
same label, in the same colors, in the home and prompt footers.

## Features

- **Live count.** Refreshes every 30 seconds and right after each step finishes.
- **Early warnings.** Notifies you at 80% and 95% of the daily cap, once per day each. Both are configurable.
- **Limit countdown.** Shows how long until you can try again, even when that runs past the daily reset.
  If that time passes and nothing has worked since, it says so instead of clearing the block.
- **Learned cap.** Estimates your daily cap from your three most recent limit days. If requests still succeed
  beyond it, the meter shows `past usual ~N · still working` in the warning color instead of critical.
- **Local and read-only.** Reads the OpenCode database on your machine and never writes to it.

### Commands

Open the command palette and type `Usage`:

| Command | What it does |
| --- | --- |
| `Usage: show OpenCode Free usage` | Opens a breakdown: tokens, usage per model, cap, pace and reset times |
| `Usage: refresh OpenCode Free usage` | Updates the count now |
| `Usage: forget learned free limit` | Clears the learned cap and returns to the configured one |

## Requirements

| App | Version | Status |
| --- | --- | --- |
| OpenCode terminal (TUI) | **2.4.2** or newer | Supported |
| OpenCode Desktop | Bundled CLI **2.6.4** or newer, GUI plugin contract **1.22** | Experimental, as is OpenCode's GUI plugin API |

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

> [!TIP]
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
every refresh, so edits apply within ~30 seconds without restarting OpenCode. If the file is not valid JSON,
the meter shows a warning and uses the defaults:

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
  `node:sqlite` in tests) for recent `session_message` rows; only those since the start of the current
  usage day are counted. The terminal
  TUI part queries the DB directly; in OpenCode Desktop the GUI window part calls the server RPC part in
  this package, which does the same read.
- A request counts if it is a successful assistant step on provider `opencode` whose model is free
  (`*-free` suffix or cost `0`). Token counts come from the message's `tokens` field.
- A `provider.free-limit` error records a limit event with its `retryAfterMs`. While the retry window is
  active the meter shows `Free limit hit` with a countdown, also past the daily rollover when the retry time runs
  longer. After the retry time it shows `Free blocked at last try · may last until 00:00 UTC`, because requests
  can stay blocked longer than the server's hint. A successful free request or the daily reset clears it.

</details>

<details>
<summary><b>Auto-learn</b></summary>

Auto-learn counts the successful requests on each limit day before its last 429, once that day is
over. It skips temporary blocks, where the blocked model worked again later the same day. The median of the three most recent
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
npm install
npm test           # unit and fixture-database tests (Node.js built-in runner)
npm run typecheck  # plugin and desktop GUI
```

| Path | Purpose |
| --- | --- |
| `src/usage.ts` | Pure accounting: day window, thresholds, auto-learn, model/pace details, formatting |
| `src/state.ts` | Pure state helpers: refresh clamping, learned-cap selection, toast deduplication |
| `src/learn.ts` | Learned-cap history scan shared by both hosts |
| `src/service.ts` | Server-side meter behind the desktop RPC: snapshots, notices, saved state |
| `src/config.ts` | Config file location, reading and error reporting |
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
