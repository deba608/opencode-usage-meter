/**
 * Pure usage-accounting logic for the OpenCode Free meter.
 * No I/O, no runtime imports: safe to unit test under Node or run under Bun.
 */

export interface TokenCounts {
  readonly input: number
  readonly output: number
  readonly reasoning: number
  readonly cacheRead: number
  readonly cacheWrite: number
}

export const ZERO_TOKENS: TokenCounts = Object.freeze({
  input: 0,
  output: 0,
  reasoning: 0,
  cacheRead: 0,
  cacheWrite: 0,
})

export interface UsageRequest {
  readonly time: number
  readonly modelID: string
  readonly tokens: TokenCounts
}

export interface FreeLimitEvent {
  readonly time: number
  /** Server-provided retry hint (ms) from the 429 response, when present. */
  readonly retryAfterMs?: number
  /** Model whose request was rejected, when recorded. */
  readonly modelID?: string
}

export type MeterStatus = "ok" | "warn" | "critical" | "limited"

export interface MeterConfig {
  readonly dailyLimit: number
  readonly warnPercent: number
  readonly criticalPercent: number
  readonly resetHourUTC: number
}

export const DEFAULT_CONFIG: MeterConfig = {
  dailyLimit: 200,
  warnPercent: 80,
  criticalPercent: 95,
  resetHourUTC: 0,
}

export const MS_MINUTE = 60_000
export const MS_HOUR = 60 * MS_MINUTE
export const MS_DAY = 24 * MS_HOUR

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === "number" ? value : Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.round(n)))
}

/** Build a validated config from plugin options or a storage object. */
export function normalizeConfig(options: Record<string, unknown> = {}): MeterConfig {
  const warnPercent = clampInt(options.warnPercent, DEFAULT_CONFIG.warnPercent, 1, 99)
  const criticalPercent = clampInt(
    options.criticalPercent,
    DEFAULT_CONFIG.criticalPercent,
    warnPercent,
    100,
  )
  return {
    dailyLimit: clampInt(options.dailyLimit, DEFAULT_CONFIG.dailyLimit, 1, 100_000),
    warnPercent,
    criticalPercent,
    resetHourUTC: clampInt(options.resetHourUTC, DEFAULT_CONFIG.resetHourUTC, 0, 23),
  }
}

/**
 * Whether an assistant step counts against the OpenCode Free pool.
 * Free models are served with `providerID: "opencode"` and cost $0, and/or
 * carry an explicit `-free` model ID suffix.
 */
export function isOpenCodeFreeModel(
  providerID: unknown,
  modelID: unknown,
  cost?: unknown,
): boolean {
  if (providerID !== "opencode") return false
  if (typeof modelID !== "string" || modelID.length === 0) return false
  if (/-free$/i.test(modelID)) return true
  return typeof cost === "number" && cost === 0
}

/** Start timestamp of the current usage day, honouring the reset hour (UTC). */
export function dayStart(now: number, resetHourUTC = 0): number {
  const d = new Date(now)
  const start = Date.UTC(
    d.getUTCFullYear(),
    d.getUTCMonth(),
    d.getUTCDate(),
    resetHourUTC,
    0,
    0,
    0,
  )
  return now >= start ? start : start - MS_DAY
}

export function addTokens(a: TokenCounts, b: TokenCounts): TokenCounts {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    reasoning: a.reasoning + b.reasoning,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
  }
}

export function totalTokens(t: TokenCounts): number {
  return t.input + t.output + t.reasoning + t.cacheRead + t.cacheWrite
}

/** Earliest row `computeMeter` needs: the previous day's 429s can still be active. */
export function meterSince(now: number, resetHourUTC = 0): number {
  return dayStart(now, resetHourUTC) - MS_DAY
}

export interface MeterInput {
  readonly now: number
  readonly requests: readonly UsageRequest[]
  readonly limits: readonly FreeLimitEvent[]
  readonly config: MeterConfig
  /** Cap learned from recent 429s; overrides config.dailyLimit. */
  readonly learnedCap?: number | null
}

export interface ModelUsage {
  readonly modelID: string
  readonly requests: number
  readonly totalTokens: number
}

export interface Meter {
  readonly now: number
  readonly dayStart: number
  readonly nextReset: number
  readonly requests: number
  readonly tokens: TokenCounts
  readonly totalTokens: number
  readonly byModel: readonly ModelUsage[]
  readonly limit: number
  readonly source: "configured" | "learned"
  readonly percent: number
  /** Requests still succeed beyond the learned cap, so that estimate is too low today. */
  readonly pastCap: boolean
  readonly status: MeterStatus
  readonly limitedUntil?: number
  /** The 429's retry time is over, but no request has succeeded since. */
  readonly retryPassed: boolean
  readonly resetsInMs?: number
  readonly lastLimitAt?: number
  readonly lastLimitModelID?: string
}

export function computeMeter(input: MeterInput): Meter {
  const { config, now } = input
  const start = dayStart(now, config.resetHourUTC)
  const nextReset = start + MS_DAY

  let requests = 0
  let tokens: TokenCounts = ZERO_TOKENS
  let lastSuccessAt = -Infinity
  const modelTotals = new Map<string, { requests: number; totalTokens: number }>()
  for (const r of input.requests) {
    if (r.time > now) continue
    if (r.time > lastSuccessAt) lastSuccessAt = r.time
    if (r.time < start) continue
    requests++
    tokens = addTokens(tokens, r.tokens)
    const prev = modelTotals.get(r.modelID) ?? { requests: 0, totalTokens: 0 }
    prev.requests++
    prev.totalTokens += totalTokens(r.tokens)
    modelTotals.set(r.modelID, prev)
  }
  const byModel: ModelUsage[] = [...modelTotals.entries()]
    .map(([modelID, stats]) => ({ modelID, requests: stats.requests, totalTokens: stats.totalTokens }))
    .sort((a, b) => b.requests - a.requests || b.totalTokens - a.totalTokens || a.modelID.localeCompare(b.modelID))

  // An earlier day's 429 still applies while its retry time runs past the reset.
  const relevantLimits = input.limits
    .filter(
      (l) =>
        l.time <= now &&
        (l.time >= start || (l.retryAfterMs !== undefined && l.time + l.retryAfterMs > now)),
    )
    .sort((a, b) => {
      if (a.time !== b.time) return a.time - b.time
      const aHas = a.retryAfterMs !== undefined ? 1 : 0
      const bHas = b.retryAfterMs !== undefined ? 1 : 0
      return aHas - bHas
    })
  const lastLimit = relevantLimits[relevantLimits.length - 1]

  // The server's retry hint is not a promise: requests can stay blocked long after
  // it. Only a success or the daily reset ends the limited state.
  let active = false
  let retryPassed = false
  let limitedUntil: number | undefined
  if (lastLimit) {
    active = lastSuccessAt <= lastLimit.time
    if (active) {
      const retryAt =
        lastLimit.retryAfterMs !== undefined ? lastLimit.time + lastLimit.retryAfterMs : nextReset
      retryPassed = now >= retryAt
      limitedUntil = retryPassed ? nextReset : retryAt
    }
  }

  const learned =
    typeof input.learnedCap === "number" && Number.isFinite(input.learnedCap) && input.learnedCap > 0
      ? Math.round(input.learnedCap)
      : null
  const limit = learned ?? config.dailyLimit
  const source: Meter["source"] = learned !== null ? "learned" : "configured"
  const percent = limit > 0 ? Math.round((requests / limit) * 100) : 0

  // A success after the latest 429 (if any) proves the server still accepts requests.
  const accepting = !lastLimit || lastSuccessAt > lastLimit.time
  const pastCap = learned !== null && requests > learned && accepting

  let status: MeterStatus = "ok"
  if (active) status = "limited"
  else if (pastCap) status = "warn"
  else if (requests * 100 >= limit * config.criticalPercent) status = "critical"
  else if (requests * 100 >= limit * config.warnPercent) status = "warn"

  return {
    now,
    dayStart: start,
    nextReset,
    requests,
    tokens,
    totalTokens: totalTokens(tokens),
    byModel,
    limit,
    source,
    percent,
    pastCap,
    status,
    limitedUntil,
    retryPassed,
    resetsInMs: active ? Math.max(0, (limitedUntil ?? nextReset) - now) : undefined,
    lastLimitAt: lastLimit?.time,
    lastLimitModelID: lastLimit?.modelID,
  }
}

export interface ObservedCap {
  readonly cap: number
  readonly at: number
  readonly dayStart: number
}

/** Whether the blocked model worked again later the same day, so the 429 was not a daily cap. */
function wasTemporary(limit: FreeLimitEvent, start: number, requests: readonly UsageRequest[]): boolean {
  return requests.some(
    (r) =>
      r.time > limit.time &&
      r.time < start + MS_DAY &&
      (limit.modelID === undefined || r.modelID === limit.modelID),
  )
}

const LEARN_DAYS = 3

/**
 * Auto-learn the effective daily cap: for each usage day with a
 * `FreeUsageLimitError`, count the successful free requests made before that
 * day's last one. The learned cap is the median of the most recent
 * `LEARN_DAYS` such days (the lower middle value for an even count), so it
 * follows a changing server limit without trusting a single odd day.
 * Temporary 429s (the blocked model worked again that day) are skipped, so pass
 * only finished days: a block that is still open cannot be judged yet.
 */
export function observeCap(
  requests: readonly UsageRequest[],
  limits: readonly FreeLimitEvent[],
  resetHourUTC = 0,
): ObservedCap | undefined {
  const lastLimitByDay = new Map<number, number>()
  for (const limit of limits) {
    const start = dayStart(limit.time, resetHourUTC)
    if (wasTemporary(limit, start, requests)) continue
    lastLimitByDay.set(start, Math.max(lastLimitByDay.get(start) ?? 0, limit.time))
  }
  const recent = [...lastLimitByDay]
    .map(([start, at]) => ({
      cap: requests.filter((r) => r.time >= start && r.time <= at).length,
      at,
      dayStart: start,
    }))
    .filter((day) => day.cap > 0)
    .sort((a, b) => b.at - a.at)
    .slice(0, LEARN_DAYS)
  const latest = recent[0]
  if (!latest) return undefined
  const caps = recent.map((day) => day.cap).sort((a, b) => a - b)
  return { ...latest, cap: caps[Math.floor((caps.length - 1) / 2)] ?? latest.cap }
}

function trimNumber(x: number): string {
  if (x >= 100) return String(Math.round(x))
  return x.toFixed(1).replace(/\.0$/, "")
}

export function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0"
  if (n >= 1_000_000_000) return `${trimNumber(n / 1_000_000_000)}B`
  if (n >= 1_000_000) return `${trimNumber(n / 1_000_000)}M`
  if (n >= 1_000) return `${trimNumber(n / 1_000)}k`
  return String(Math.round(n))
}

export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000))
  const days = Math.floor(total / 86_400)
  const hours = Math.floor((total % 86_400) / 3_600)
  const minutes = Math.floor((total % 3_600) / 60)
  const seconds = total % 60
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, "0")}m`
  if (minutes > 0) return `${minutes}m ${String(seconds).padStart(2, "0")}s`
  return `${seconds}s`
}

/** `HH:MM UTC` of the next daily reset. */
export function resetClock(meter: Meter): string {
  return `${new Date(meter.nextReset).toISOString().slice(11, 16)} UTC`
}

/** One-line meter rendered in the TUI footer/status slots. */
export function meterLabel(meter: Meter): string {
  if (meter.status === "limited") {
    if (meter.retryPassed) return `Free blocked at last try · may last until ${resetClock(meter)}`
    const verb = (meter.limitedUntil ?? meter.nextReset) < meter.nextReset ? "retry" : "resets"
    const reset =
      meter.resetsInMs !== undefined ? ` · ${verb} in ${formatDuration(meter.resetsInMs)}` : ""
    return `Free limit hit${reset}`
  }
  if (meter.pastCap) {
    return `Free ${meter.requests} · past usual ~${meter.limit} · still working · ${formatTokens(meter.totalTokens)} tok`
  }
  const cap = meter.source === "learned" ? `${meter.limit}*` : `${meter.limit}`
  return `Free ${meter.requests}/${cap} · ${meter.percent}% · ${formatTokens(meter.totalTokens)} tok`
}

/** Multi-line report shown by the "Usage: show free limit status" command. */
export function meterDetails(meter: Meter, config: MeterConfig, learnedFrom?: number): string {
  const t = meter.tokens
  const lines: string[] = []
  lines.push(
    meter.pastCap
      ? `Used today: ${meter.requests} requests (past the usual ~${meter.limit})`
      : `Used today: ${meter.requests} / ${meter.limit} requests (${meter.percent}%)`,
  )
  if (meter.source === "learned") {
    const when =
      typeof learnedFrom === "number" && Number.isFinite(learnedFrom) && learnedFrom > 0
        ? `, latest on ${new Date(learnedFrom).toISOString().slice(0, 10)}`
        : ""
    lines.push(`Cap: ${meter.limit} requests (learned from recent 429s${when}; * marks it)`)
  } else {
    lines.push(`Cap: ${meter.limit} requests (configured)`)
  }
  if (meter.source === "learned" && config.dailyLimit !== meter.limit) {
    lines.push(`Configured fallback: ${config.dailyLimit}`)
  }
  lines.push(`Tokens: ${formatTokens(meter.totalTokens)} total`)
  lines.push(
    `  input ${formatTokens(t.input)} · output ${formatTokens(t.output)} · reasoning ${formatTokens(t.reasoning)} · cache read ${formatTokens(t.cacheRead)} · cache write ${formatTokens(t.cacheWrite)}`,
  )
  if (meter.byModel.length > 0) {
    lines.push("By model:")
    for (const m of meter.byModel) {
      lines.push(`  ${m.modelID}: ${m.requests} req · ${formatTokens(m.totalTokens)} tok`)
    }
  }
  lines.push(`Warnings at ${config.warnPercent}% and ${config.criticalPercent}%`)
  if (meter.lastLimitAt !== undefined) {
    const at = new Date(meter.lastLimitAt).toISOString().slice(0, 16).replace("T", " ")
    lines.push(`Last 429: ${meter.lastLimitModelID ?? "unknown model"} at ${at} UTC`)
  }
  if (meter.status === "limited") {
    lines.push(
      meter.retryPassed
        ? `Status: BLOCKED AT LAST TRY — the retry time passed, but no request has succeeded since; may last until ${resetClock(meter)}`
        : `Status: LIMIT REACHED${meter.resetsInMs !== undefined ? ` — try again in ${formatDuration(meter.resetsInMs)}` : ""}`,
    )
  } else if (meter.pastCap) {
    lines.push("Status: PAST THE USUAL CAP — requests still succeed; the cap is an estimate and a 429 can come at any time")
  } else {
    const left = Math.max(0, meter.limit - meter.requests)
    lines.push(`Status: ${meter.status.toUpperCase()} — ${left} requests left today`)
    const elapsedMs = meter.now - meter.dayStart
    if (meter.requests >= 5 && elapsedMs >= 15 * MS_MINUTE) {
      const ratePerHour = meter.requests / (elapsedMs / MS_HOUR)
      const rateLabel = `~${trimNumber(ratePerHour)} req/h`
      if (left <= 0) {
        lines.push(`Pace: ${rateLabel} · at limit`)
      } else {
        const etaMs = (left / ratePerHour) * MS_HOUR
        const remainingDayMs = Math.max(0, meter.nextReset - meter.now)
        lines.push(
          etaMs < remainingDayMs
            ? `Pace: ${rateLabel} · ~${formatDuration(etaMs)} left at this pace`
            : `Pace: ${rateLabel} · won't hit limit before reset`,
        )
      }
    }
  }
  lines.push(`Daily count resets: ${new Date(meter.nextReset).toISOString().slice(0, 16).replace("T", " ")} UTC`)
  return lines.join("\n")
}
