# OpenCode Free Usage Meter — Plan

## Goal

An in-app **TUI plugin for OpenCode v2** that tracks usage of **OpenCode Free models**
(the `opencode/*-free` / `big-pickle` models shown under "OpenCode Free") and warns
*before* the free-tier limit is hit.

- Daily meter: requests used today (UTC) vs. limit, plus tokens.
- Warn at configurable thresholds (default 80% and 95%).
- Show "limit reached + resets in …" when a `429 FreeUsageLimitError` actually arrives.
- Auto-learn: when a 429 is observed, record the usage at that moment as the observed cap,
  so the next day's meter is calibrated against reality.

## Findings (from research)

- OpenCode `v2.4.2` is installed; TUI plugins use `@opencode/plugin/tui`.
- Global plugins are discovered from `~/.config/opencode/plugins/<name>/`
  (`index.ts` server part, `tui.tsx` TUI part). No server part is needed for this plugin.
- Free models have `providerID: "opencode"` and cost `0`. The gateway enforces an opaque
  daily cap and returns HTTP 429 `provider.free-limit`
  (`FreeUsageLimitError`, with `retryAfterMs`).
- Observed resets cluster at **00:00 UTC** (a few events reset ~1 h after firing, probably a
  short burst limit). Daily request counts at the limit ranged 120–405, so the exact
  server-side accounting is opaque — hence **config + auto-learn**.
- Local usage truth source: `~/.local/share/opencode/opencode.db` (read-only).
  `session_message.data` for assistant messages contains
  `model.{providerID,id}`, `tokens.{input,output,reasoning,cache.{read,write}}`,
  `cost`, `time.created`, and `error.type = "provider.free-limit"` on 429s.

## Architecture

```
opencode-usage-meter/
├─ PLAN.md
├─ README.md
├─ package.json            # name, exports (./tui), scripts (test)
├─ src/
│  ├─ usage.ts             # pure logic: day window, free-model filter, aggregation, thresholds, learned cap
│  ├─ db.ts                # read opencode.db (bun:sqlite, node:sqlite fallback, read-only) + row parsing
│  └─ tui.tsx              # Plugin.define: slot meter, toasts, palette commands, refresh loop
├─ test/
│  ├─ usage.test.ts        # unit tests for thresholds, aggregation, auto-learn
│  └─ db.test.ts           # fixture SQLite DB → aggregation from DB
└─ scripts/
   └─ install.ps1          # link plugin into ~/.config/opencode/plugins/usage-meter
```

### Data flow

1. On startup and on a refresh tick (30 s + session events), query `opencode.db` for
   assistant messages created since 00:00 UTC where `providerID = 'opencode'` and the
   model is a free model (`-free` suffix, or `big-pickle` / cost 0).
2. Aggregate: `requests`, `tokens` (input, output, reasoning, cache read/write), and
   latest `provider.free-limit` error (`time`, `retryAfterMs`).
3. Compute state:
   - `limit = learnedCap ?? config.dailyLimit` (default **200** requests).
   - `percent = requests / limit`.
   - Status: `ok` (< warn), `warn` (≥ 80%), `critical` (≥ 95%), `limited` (429 active now).
4. Render the meter in `prompt.footer.status` and `home.footer.status` slots, e.g.
   `Free 84/200 42% · 1.2M tok`, colored by status.
5. Fire a toast once per crossing of each threshold per day; on a 429 show
   `Free limit reached · resets in 1h 03m`.
6. When a 429 is observed, `store.learnedCap = max(requestsAt429, 1)` persisted in plugin
   storage; `Usage: forget learned limit` command clears it.

### Config (`~/.config/opencode/usage-meter.json`, re-read on every refresh; overridable in plugin options)

| Option | Default | Meaning |
| --- | --- | --- |
| `dailyLimit` | `200` | Daily request cap used for the meter |
| `warnPercent` | `80` | First warning threshold |
| `criticalPercent` | `95` | Second warning threshold |
| `refreshMs` | `30000` | Poll interval |
| `resetHourUTC` | `0` | Hour (UTC) the day rolls over |

## Tasks

- [x] Research OpenCode plugin API, DB schema, free-limit behaviour
- [x] Create repo + this plan
- [x] `usage.ts` pure aggregation/threshold/auto-learn logic
- [x] `usage.test.ts` unit tests (TDD)
- [x] `store.ts` DB reader + persistence (read-only SQLite)
- [x] `db.test.ts` fixture DB tests
- [x] `tui.tsx` plugin: slot meter, toasts, commands, refresh loop
- [x] Install into `~/.config/opencode/plugins/usage-meter` and smoke-test in OpenCode
- [x] README (install, config, commands)
