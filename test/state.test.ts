import assert from "node:assert/strict"
import { test } from "node:test"
import {
  clampRefreshMs,
  decideAnnouncement,
  DEFAULT_SAVED_STATE,
  pickLearnedCap,
} from "../src/state.ts"
import { computeMeter, DEFAULT_CONFIG, MS_HOUR, MS_MINUTE, type UsageRequest } from "../src/usage.ts"

const T0 = Date.UTC(2026, 11, 19, 12, 0, 0)
const config = { ...DEFAULT_CONFIG }

const reqs = (count: number, start = T0 - MS_HOUR): UsageRequest[] =>
  Array.from({ length: count }, (_, i) => ({
    time: start + i * 1000,
    modelID: "deepseek-v4.1-flash-free",
    tokens: { input: 10, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
  }))

test("clampRefreshMs clamps to 5s..1h and uses fallback on invalid input", () => {
  assert.equal(clampRefreshMs(undefined, 30_000), 30_000)
  assert.equal(clampRefreshMs("bad", 30_000), 30_000)
  assert.equal(clampRefreshMs(1_000, 30_000), 5_000)
  assert.equal(clampRefreshMs(9_999_999, 30_000), 3_600_000)
  assert.equal(clampRefreshMs("15000", 30_000), 15_000)
})

test("pickLearnedCap honours learnAfter and picks highest candidate", () => {
  const initial = { learnedCap: 0, learnedFrom: 0, learnAfter: T0 - MS_HOUR }
  const next = pickLearnedCap(initial, [
    { cap: 120, at: T0 - 2 * MS_HOUR }, // ignored (before learnAfter)
    { cap: 90, at: T0 - 10 * MS_MINUTE },
    { cap: 105, at: T0 - 5 * MS_MINUTE },
  ])
  assert.deepEqual(next, { learnedCap: 105, learnedFrom: T0 - 5 * MS_MINUTE, changed: true })

  const unchanged = pickLearnedCap(
    { learnedCap: 105, learnedFrom: T0 - 5 * MS_MINUTE, learnAfter: 0 },
    [{ cap: 80, at: T0 }],
  )
  assert.deepEqual(unchanged, { learnedCap: 105, learnedFrom: T0 - 5 * MS_MINUTE, changed: false })
})

test("decideAnnouncement deduplicates warn/critical/limited toasts per day", () => {
  const warnMeter = computeMeter({ now: T0, requests: reqs(160), limits: [], config })
  const firstWarn = decideAnnouncement(DEFAULT_SAVED_STATE, warnMeter)
  assert.equal(firstWarn.changed, true)
  assert.equal(firstWarn.warnedLevel, 1)
  assert.equal(firstWarn.toast?.variant, "warning")

  // Second check on same day does not re-toast warn
  const secondWarn = decideAnnouncement(firstWarn, warnMeter)
  assert.equal(secondWarn.changed, false)
  assert.equal(secondWarn.toast, undefined)

  // Escalating to critical toasts once
  const critMeter = computeMeter({ now: T0, requests: reqs(190), limits: [], config })
  const firstCrit = decideAnnouncement(firstWarn, critMeter)
  assert.equal(firstCrit.warnedLevel, 2)
  assert.equal(firstCrit.toast?.variant, "warning")

  const secondCrit = decideAnnouncement(firstCrit, critMeter)
  assert.equal(secondCrit.toast, undefined)

  // Limited state toasts once per limit event timestamp
  const limitAt = T0 - 5 * MS_MINUTE
  const limitedMeter = computeMeter({
    now: T0,
    requests: reqs(190),
    limits: [{ time: limitAt, retryAfterMs: MS_HOUR }],
    config,
  })
  const firstLimit = decideAnnouncement(firstCrit, limitedMeter)
  assert.equal(firstLimit.notifiedLimitAt, limitAt)
  assert.equal(firstLimit.toast?.variant, "error")

  const secondLimit = decideAnnouncement(firstLimit, limitedMeter)
  assert.equal(secondLimit.toast, undefined)

  // Next day resets warnedLevel and notifiedLimitAt
  const nextDayWarn = computeMeter({
    now: T0 + 24 * MS_HOUR,
    requests: reqs(160, T0 + 23 * MS_HOUR),
    limits: [],
    config,
  })
  const resetDecision = decideAnnouncement(firstLimit, nextDayWarn)
  assert.equal(resetDecision.changed, true)
  assert.equal(resetDecision.warnedLevel, 1)
  assert.equal(resetDecision.notifiedLimitAt, 0)
  assert.equal(resetDecision.toast?.variant, "warning")
})
