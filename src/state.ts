import { formatDuration, type Meter } from "./usage.ts"

export interface SavedState {
  /** Highest request count observed at a 429; 0 means none learned yet. */
  learnedCap: number
  /** Timestamp of the limit event the cap was learned from. */
  learnedFrom: number
  /** Limit events at or before this timestamp are ignored for learning (set by "forget"). */
  learnAfter: number
  /** Usage day start timestamp for toast deduplication. */
  warningDay: number
  /** Highest warning level toasted for `warningDay` (0 = none, 1 = warn, 2 = critical/limited). */
  warnedLevel: number
  /** Timestamp of the latest `provider.free-limit` event that was toasted. */
  notifiedLimitAt: number
}

export const DEFAULT_SAVED_STATE: SavedState = {
  learnedCap: 0,
  learnedFrom: 0,
  learnAfter: 0,
  warningDay: 0,
  warnedLevel: 0,
  notifiedLimitAt: 0,
}

export interface ToastNotice {
  readonly title: string
  readonly message: string
  readonly variant: "info" | "warning" | "error"
  readonly duration: number
}

export function clampRefreshMs(value: unknown, fallback = 30_000): number {
  const n = typeof value === "number" ? value : Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(3_600_000, Math.max(5_000, Math.round(n)))
}

export interface LearnedCapUpdate {
  readonly learnedCap: number
  readonly learnedFrom: number
  readonly changed: boolean
}

/** Pick the highest eligible learned cap newer than `saved.learnAfter`. */
export function pickLearnedCap(
  saved: Pick<SavedState, "learnedCap" | "learnedFrom" | "learnAfter">,
  candidates: readonly ({ cap: number; at: number } | undefined)[],
): LearnedCapUpdate {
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
  return {
    learnedCap: best,
    learnedFrom: bestAt,
    changed: best !== saved.learnedCap || bestAt !== saved.learnedFrom,
  }
}

export interface AnnouncementDecision {
  readonly warningDay: number
  readonly warnedLevel: number
  readonly notifiedLimitAt: number
  readonly changed: boolean
  readonly toast?: ToastNotice
}

/** Compute toast deduplication state and optional notification for the current meter reading. */
export function decideAnnouncement(
  saved: Pick<SavedState, "warningDay" | "warnedLevel" | "notifiedLimitAt">,
  meter: Meter,
): AnnouncementDecision {
  let warningDay = saved.warningDay
  let warnedLevel = saved.warnedLevel
  let notifiedLimitAt = saved.notifiedLimitAt
  let toast: ToastNotice | undefined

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
      toast = {
        title: "OpenCode Free limit reached",
        message: reset,
        variant: "error",
        duration: 12_000,
      }
    }
    warnedLevel = 2
  } else {
    const left = Math.max(0, meter.limit - meter.requests)
    if (meter.status === "critical" && warnedLevel < 2) {
      warnedLevel = 2
      toast = {
        title: "OpenCode Free usage",
        message: `${meter.percent}% of today's free allowance used (${meter.requests}/${meter.limit} requests). ${left} left before the limit.`,
        variant: "warning",
        duration: 10_000,
      }
    } else if (meter.status === "warn" && warnedLevel < 1) {
      warnedLevel = 1
      toast = {
        title: "OpenCode Free usage",
        message: `${meter.percent}% of today's free allowance used (${meter.requests}/${meter.limit} requests). ${left} left before the limit.`,
        variant: "warning",
        duration: 8_000,
      }
    }
  }

  return {
    warningDay,
    warnedLevel,
    notifiedLimitAt,
    changed:
      warningDay !== saved.warningDay ||
      warnedLevel !== saved.warnedLevel ||
      notifiedLimitAt !== saved.notifiedLimitAt,
    toast,
  }
}
