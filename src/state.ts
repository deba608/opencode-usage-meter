import { formatDuration, resetClock, type Meter } from "./usage.ts"

export interface SavedState {
  /** Daily cap learned from recent 429s; 0 means none learned yet. */
  learnedCap: number
  /** Timestamp of the latest limit event the cap was learned from. */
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

/** Adopt an observed cap unless it is forgotten or older than the saved one. */
export function pickLearnedCap(
  saved: Pick<SavedState, "learnedCap" | "learnedFrom" | "learnAfter">,
  observed: { readonly cap: number; readonly at: number } | undefined,
): LearnedCapUpdate {
  const adopt = observed !== undefined && observed.at > saved.learnAfter && observed.at >= saved.learnedFrom
  const learnedCap = adopt ? observed.cap : saved.learnedCap
  const learnedFrom = adopt ? observed.at : saved.learnedFrom
  return {
    learnedCap,
    learnedFrom,
    changed: learnedCap !== saved.learnedCap || learnedFrom !== saved.learnedFrom,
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
  }

  if (meter.status === "limited") {
    const at = meter.lastLimitAt ?? 0
    if (at > 0 && at !== notifiedLimitAt) {
      notifiedLimitAt = at
      const verb = (meter.limitedUntil ?? meter.nextReset) < meter.nextReset ? "Retry" : "Resets"
      const reset = meter.retryPassed
        ? `It may last until ${resetClock(meter)}. Switch to another provider, or wait.`
        : meter.resetsInMs !== undefined
          ? `${verb} in ${formatDuration(meter.resetsInMs)}. Switch to another provider or model, or wait.`
          : "Switch to another provider or model, or wait for the daily reset."
      toast = {
        title: "OpenCode Free limit reached",
        message: meter.lastLimitModelID ? `${meter.lastLimitModelID} was blocked. ${reset}` : reset,
        variant: "error",
        duration: 12_000,
      }
    }
    // A limit carried over from yesterday must not mute today's warnings.
    if (at >= meter.dayStart) warnedLevel = 2
  } else {
    const left = Math.max(0, meter.limit - meter.requests)
    if (meter.pastCap) {
      if (warnedLevel < 2) {
        warnedLevel = 2
        toast = {
          title: "OpenCode Free usage",
          message: `${meter.requests} requests today, past the usual ~${meter.limit}. Requests still work, but the free limit can hit at any time.`,
          variant: "warning",
          duration: 10_000,
        }
      }
    } else if (meter.status === "critical" && warnedLevel < 2) {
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
