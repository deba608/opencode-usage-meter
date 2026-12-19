import { loadUsage } from "./db.ts"
import { dayStart, MS_DAY, observeCap, type FreeLimitEvent, type ObservedCap } from "./usage.ts"

const HISTORY_LOOKBACK_DAYS = 30

export interface CapScanInput {
  readonly now: number
  /** Recent limit events; a new one triggers another history scan. */
  readonly recentLimits: readonly FreeLimitEvent[]
  readonly resetHourUTC: number
  /** Limit events at or before this timestamp are ignored. */
  readonly learnAfter: number
}

/**
 * Build a scanner that learns the cap from recent history. It reads the history
 * on the first call and whenever the latest 429 changes, not on every poll.
 */
export function createCapScanner(dbPath: string): (input: CapScanInput) => Promise<ObservedCap | undefined> {
  let scannedLimitAt: number | undefined
  return async ({ now, recentLimits, resetHourUTC, learnAfter }) => {
    const latestLimitAt = recentLimits.reduce((latest, limit) => Math.max(latest, limit.time), 0)
    if (latestLimitAt === scannedLimitAt) return undefined
    try {
      // Start on a day boundary so the oldest day is not undercounted.
      const sinceMs = Math.max(0, dayStart(now, resetHourUTC) - HISTORY_LOOKBACK_DAYS * MS_DAY)
      const history = await loadUsage(dbPath, { sinceMs })
      scannedLimitAt = latestLimitAt
      return observeCap(
        history.requests,
        history.limits.filter((limit) => limit.time > learnAfter),
        resetHourUTC,
      )
    } catch {
      // Best-effort: recent data still works and the next refresh retries.
      return undefined
    }
  }
}
