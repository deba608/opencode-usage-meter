import { loadUsage } from "./db.ts"
import { dayStart, MS_DAY, observeCap, type ObservedCap } from "./usage.ts"

const HISTORY_LOOKBACK_DAYS = 30

export interface CapScanInput {
  readonly now: number
  readonly resetHourUTC: number
  /** Limit events at or before this timestamp are ignored. */
  readonly learnAfter: number
}

/**
 * Build a scanner that learns the cap from recent finished days. Those no longer
 * change, so it reads the history once per usage day, not on every poll.
 */
export function createCapScanner(dbPath: string): (input: CapScanInput) => Promise<ObservedCap | undefined> {
  let scannedDay: number | undefined
  return async ({ now, resetHourUTC, learnAfter }) => {
    const today = dayStart(now, resetHourUTC)
    if (today === scannedDay) return undefined
    try {
      // Start on a day boundary so the oldest day is not undercounted.
      const sinceMs = Math.max(0, today - HISTORY_LOOKBACK_DAYS * MS_DAY)
      const history = await loadUsage(dbPath, { sinceMs })
      scannedDay = today
      return observeCap(
        history.requests,
        history.limits.filter((limit) => limit.time > learnAfter && limit.time < today),
        resetHourUTC,
      )
    } catch {
      // Best-effort: recent data still works and the next refresh retries.
      return undefined
    }
  }
}
