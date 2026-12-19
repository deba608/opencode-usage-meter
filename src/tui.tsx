import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Plugin } from "@opencode/plugin/tui"
import { loadUsage, resolveDbPath } from "./db.ts"
import {
  computeMeter,
  dayStart,
  DEFAULT_CONFIG,
  formatDuration,
  meterDetails,
  meterLabel,
  normalizeConfig,
  observeCap,
  type Meter,
  type MeterConfig,
  type MeterStatus,
} from "./usage.ts"

type DisplayStatus = MeterStatus | "error"

interface SavedState {
  /** Highest request count observed at a 429; 0 means none learned yet. */
  learnedCap: number
  /** Timestamp of the limit event the cap was learned from. */
  learnedFrom: number
  /** Limit events at or before this timestamp are ignored for learning (set by "forget"). */
  learnAfter: number
}

interface MeterState {
  label: string
  status: DisplayStatus
  percent: number
  requests: number
  limit: number
  totalTokens: number
  source: "configured" | "learned"
  detail: string
  updatedAt: number
}

const MEMORY_STATE: MeterState = {
  label: "Free usage …",
  status: "ok",
  percent: 0,
  requests: 0,
  limit: 0,
  totalTokens: 0,
  source: "configured",
  detail: "No reading yet.",
  updatedAt: 0,
}

const SAVED_STATE: SavedState = {
  learnedCap: 0,
  learnedFrom: 0,
  learnAfter: 0,
}

/** Events after which usage may have changed (a step finished or failed). */
const REFRESH_EVENTS = new Set([
  "session.execution.succeeded",
  "session.execution.failed",
  "session.idle",
  "session.step.ended",
  "session.step.failed",
])

const REFRESH_DEBOUNCE_MS = 1_500

function clampMs(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(3_600_000, Math.max(5_000, Math.round(n)))
}

/** `~/.config/opencode/usage-meter.json` (or `$XDG_CONFIG_HOME/opencode/...`). */
export function defaultConfigPath(options: Record<string, unknown>): string {
  if (typeof options.configPath === "string" && options.configPath.length > 0) {
    return options.configPath
  }
  const xdg = process.env.XDG_CONFIG_HOME
  const base = xdg ? path.join(xdg, "opencode") : path.join(os.homedir(), ".config", "opencode")
  return path.join(base, "usage-meter.json")
}

async function readConfigFile(file: string): Promise<Record<string, unknown>> {
  try {
    const text = await fs.readFile(file, "utf8")
    const parsed: unknown = JSON.parse(text)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // Missing or invalid config file: fall back to defaults/options.
  }
  return {}
}

function toastVariant(status: DisplayStatus) {
  if (status === "limited" || status === "critical" || status === "error") return "error" as const
  if (status === "warn") return "warning" as const
  return "info" as const
}

export default Plugin.define({
  id: "usage-meter",
  async setup(context) {
    const options: Record<string, unknown> = context.options ?? {}
    const dbPath =
      typeof options.dbPath === "string" && options.dbPath.length > 0
        ? options.dbPath
        : resolveDbPath()
    const configPath = defaultConfigPath(options)

    let config: MeterConfig = DEFAULT_CONFIG
    let refreshMs = clampMs(options.refreshMs, 30_000)
    let timer: ReturnType<typeof setInterval> | undefined
    let activeRefresh: Promise<void> | undefined
    let refreshQueued = false
    let historyScanned = false
    let lastMeter: Meter | undefined

    const [saved, updateSaved] = context.storage.store<SavedState>("usage-meter.saved", {
      initial: SAVED_STATE,
    })
    const [state, updateState] = context.storage.memory<MeterState>("usage-meter.state", {
      initial: MEMORY_STATE,
    })

    // --- warnings (in-memory, reset when the usage day rolls over) ---------
    let warningDay = 0
    let warnedLevel = 0
    let notifiedLimitAt = 0

    function announce(meter: Meter) {
      if (meter.dayStart !== warningDay) {
        warningDay = meter.dayStart
        warnedLevel = 0
        notifiedLimitAt = 0
      }
      if (meter.status === "limited") {
        const at = meter.lastLimitAt ?? 0
        if (at > 0 && at !== notifiedLimitAt) {
          notifiedLimitAt = at
          const reset =
            meter.resetsInMs !== undefined
              ? `Resets in ${formatDuration(meter.resetsInMs)}. Switch to another provider or model, or wait.`
              : "Switch to another provider or model, or wait for the daily reset."
          context.ui.toast.show({
            title: "OpenCode Free limit reached",
            message: reset,
            variant: "error",
            duration: 12_000,
          })
        }
        warnedLevel = 2
        return
      }
      const left = Math.max(0, meter.limit - meter.requests)
      if (meter.status === "critical" && warnedLevel < 2) {
        warnedLevel = 2
        context.ui.toast.show({
          title: "OpenCode Free usage",
          message: `${meter.percent}% of today's free allowance used (${meter.requests}/${meter.limit} requests). ${left} left before the limit.`,
          variant: "warning",
          duration: 10_000,
        })
      } else if (meter.status === "warn" && warnedLevel < 1) {
        warnedLevel = 1
        context.ui.toast.show({
          title: "OpenCode Free usage",
          message: `${meter.percent}% of today's free allowance used (${meter.requests}/${meter.limit} requests). ${left} left before the limit.`,
          variant: "warning",
          duration: 8_000,
        })
      }
    }

    function scheduleTimer(ms: number) {
      if (timer && ms === refreshMs) return
      refreshMs = ms
      if (timer) clearInterval(timer)
      timer = setInterval(() => {
        void refresh()
      }, refreshMs)
    }

    // --- learning ----------------------------------------------------------
    function learn(candidates: Array<{ cap: number; at: number } | undefined>) {
      const learnAfter = saved.learnAfter > 0 ? saved.learnAfter : 0
      let best = saved.learnedCap > 0 ? saved.learnedCap : 0
      let bestAt = saved.learnedFrom
      for (const candidate of candidates) {
        if (!candidate) continue
        if (candidate.at <= learnAfter) continue
        if (candidate.cap > best) {
          best = candidate.cap
          bestAt = candidate.at
        }
      }
      if (best !== saved.learnedCap || bestAt !== saved.learnedFrom) {
        void updateSaved((draft) => {
          draft.learnedCap = best
          draft.learnedFrom = bestAt
        })
      }
      return best > 0 ? best : undefined
    }

    // --- refresh loop ------------------------------------------------------
    async function runRefresh(): Promise<void> {
      try {
        // Re-read the config file so edits apply without restarting OpenCode.
        const rawConfig = { ...(await readConfigFile(configPath)), ...options }
        config = normalizeConfig(rawConfig)
        scheduleTimer(clampMs(rawConfig.refreshMs, 30_000))
        const now = Date.now()
        const start = dayStart(now, config.resetHourUTC)
        const today = await loadUsage(dbPath, { sinceMs: start })

        const candidates: Array<{ cap: number; at: number } | undefined> = [
          observeCap(today.requests, today.limits, config.resetHourUTC),
        ]
        if (!historyScanned) {
          historyScanned = true
          if (!(saved.learnedCap > 0)) {
            try {
              const history = await loadUsage(dbPath)
              candidates.push(observeCap(history.requests, history.limits, config.resetHourUTC))
            } catch {
              // History scan is best-effort; today's data still works.
            }
          }
        }
        const learned = learn(candidates)

        const meter = computeMeter({
          now,
          requests: today.requests,
          limits: today.limits,
          config,
          learnedCap: learned ?? null,
        })
        lastMeter = meter

        updateState((draft) => {
          draft.label = meterLabel(meter)
          draft.status = meter.status
          draft.percent = meter.percent
          draft.requests = meter.requests
          draft.limit = meter.limit
          draft.totalTokens = meter.totalTokens
          draft.source = meter.source
          draft.detail = meterDetails(meter, config)
          draft.updatedAt = now
        })
        announce(meter)
      } catch (error) {
        lastMeter = undefined
        updateState((draft) => {
          draft.label = "Free usage: unavailable"
          draft.status = "error"
          draft.detail = [
            "Could not read usage from the OpenCode database.",
            `Path: ${dbPath}`,
            error instanceof Error ? error.message : String(error),
          ].join("\n")
          draft.updatedAt = Date.now()
        })
      }
    }

    function refresh(forceFollowUp = false): Promise<void> {
      if (activeRefresh) {
        if (forceFollowUp) refreshQueued = true
        return activeRefresh.then(() => {
          if (refreshQueued) {
            refreshQueued = false
            return refresh()
          }
        })
      }
      const p = runRefresh().finally(() => {
        activeRefresh = undefined
      })
      activeRefresh = p
      return p
    }

    await refresh()
    if (!timer) scheduleTimer(refreshMs)
    let pending: ReturnType<typeof setTimeout> | undefined
    const unlisten = context.data.listen((event) => {
      const type = event?.details?.type
      if (!type || !REFRESH_EVENTS.has(type)) return
      if (pending) return
      pending = setTimeout(() => {
        pending = undefined
        void refresh()
      }, REFRESH_DEBOUNCE_MS)
    })

    // --- footer meter ------------------------------------------------------
    const colorFor = (status: DisplayStatus) => {
      if (status === "limited" || status === "critical" || status === "error") {
        return context.theme.text.feedback.error.base
      }
      if (status === "warn") return context.theme.text.feedback.warning.base
      return context.theme.text.muted
    }

    const unregisterHome = context.ui.slot({
      append: "home.footer.status",
      render: () => <text fg={colorFor(state.status)}>{state.label}</text>,
    })
    const unregisterPrompt = context.ui.slot({
      append: "prompt.footer.status",
      render: () => <text fg={colorFor(state.status)}>{state.label}</text>,
    })

    // --- commands ----------------------------------------------------------
    context.keymap.layer(() => ({
      mode: "global",
      priority: 10,
      commands: [
        {
          id: "usage-meter.show",
          title: "Usage: show OpenCode Free usage",
          group: "Usage meter",
          palette: true,
          run: async () => {
            await refresh(true)
            let message = state.detail
            if (lastMeter) {
              const extra: string[] = []
              if (lastMeter.source === "learned") {
                extra.push(
                  "The * cap was learned from a previous 429; the configured limit still applies as a fallback after resetting it.",
                )
              }
              if (extra.length > 0) message = `${message}\n\n${extra.join(" ")}`
            }
            await context.ui.dialog.alert({ title: "OpenCode Free usage", message })
          },
        },
        {
          id: "usage-meter.refresh",
          title: "Usage: refresh OpenCode Free usage",
          group: "Usage meter",
          palette: true,
          run: async () => {
            await refresh(true)
            context.ui.toast.show({
              title: "OpenCode Free usage",
              message: state.detail.split("\n")[0] || state.label,
              variant: toastVariant(state.status),
              duration: 4_000,
            })
          },
        },
        {
          id: "usage-meter.forget-learned",
          title: "Usage: forget learned free limit",
          group: "Usage meter",
          palette: true,
          run: async () => {
            const forgetAt = Date.now()
            await updateSaved((draft) => {
              draft.learnedCap = 0
              draft.learnedFrom = 0
              draft.learnAfter = forgetAt
            })
            await refresh(true)
            context.ui.toast.show({
              title: "OpenCode Free usage",
              message: `Forgot the learned cap. Using the configured limit of ${config.dailyLimit} requests/day.`,
              variant: "info",
              duration: 5_000,
            })
          },
        },
      ],
    }))

    return () => {
      if (timer) clearInterval(timer)
      if (pending) clearTimeout(pending)
      unlisten()
      unregisterHome()
      unregisterPrompt()
    }
  },
})
