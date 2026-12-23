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

test("pickLearnedCap honours learnAfter and follows newer observations", () => {
  const observed = { cap: 90, at: T0 - 10 * MS_MINUTE }
  const forgotten = { learnedCap: 0, learnedFrom: 0, learnAfter: T0 - 5 * MS_MINUTE }
  assert.deepEqual(pickLearnedCap(forgotten, observed), { learnedCap: 0, learnedFrom: 0, changed: false })

  // A newer observation replaces an older, higher cap.
  const stale = { learnedCap: 405, learnedFrom: T0 - MS_HOUR, learnAfter: 0 }
  assert.deepEqual(pickLearnedCap(stale, observed), {
    learnedCap: 90,
    learnedFrom: observed.at,
    changed: true,
  })

  const newer = { learnedCap: 105, learnedFrom: T0, learnAfter: 0 }
  assert.deepEqual(pickLearnedCap(newer, observed), { learnedCap: 105, learnedFrom: T0, changed: false })
  assert.equal(pickLearnedCap(newer, undefined).changed, false)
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

  // Next day resets warnedLevel; the notified limit is remembered by its timestamp
  const nextDayWarn = computeMeter({
    now: T0 + 24 * MS_HOUR,
    requests: reqs(160, T0 + 23 * MS_HOUR),
    limits: [],
    config,
  })
  const resetDecision = decideAnnouncement(firstLimit, nextDayWarn)
  assert.equal(resetDecision.changed, true)
  assert.equal(resetDecision.warnedLevel, 1)
  assert.equal(resetDecision.notifiedLimitAt, limitAt)
  assert.equal(resetDecision.toast?.variant, "warning")
})

test("a limit carried over midnight neither re-toasts nor mutes the new day's warnings", () => {
  const midnight = Date.UTC(2026, 11, 20, 0, 0, 0)
  const limits = [{ time: midnight - MS_HOUR, retryAfterMs: 90 * MS_MINUTE }]
  const before = decideAnnouncement(
    DEFAULT_SAVED_STATE,
    computeMeter({ now: midnight - MS_MINUTE, requests: [], limits, config }),
  )
  assert.equal(before.toast?.variant, "error")

  const carried = decideAnnouncement(before, computeMeter({ now: midnight + MS_MINUTE, requests: [], limits, config }))
  assert.equal(carried.toast, undefined)
  assert.equal(carried.warnedLevel, 0)

  const warn = decideAnnouncement(
    carried,
    computeMeter({ now: midnight + 5 * MS_HOUR, requests: reqs(160, midnight + 2 * MS_HOUR), limits, config }),
  )
  assert.equal(warn.toast?.variant, "warning")
})

test("passing the learned cap toasts once and never claims a limit is near", () => {
  const past = computeMeter({ now: T0, requests: reqs(96), limits: [], config, learnedCap: 87 })
  const first = decideAnnouncement(DEFAULT_SAVED_STATE, past)
  assert.equal(first.warnedLevel, 2)
  assert.match(first.toast?.message ?? "", /past the usual ~87/)
  assert.doesNotMatch(first.toast?.message ?? "", /left before the limit/)
  assert.equal(decideAnnouncement(first, past).toast, undefined)
})

test("the limit toast names the blocked model", () => {
  const limits = [{ time: T0 - MS_MINUTE, retryAfterMs: MS_HOUR, modelID: "big-pickle" }]
  const decision = decideAnnouncement(DEFAULT_SAVED_STATE, computeMeter({ now: T0, requests: [], limits, config }))
  assert.match(decision.toast?.message ?? "", /big-pickle/)
  assert.match(decision.toast?.message ?? "", /Retry in 59m/)

  // First seen after the retry time: do not promise a time that already passed.
  const late = decideAnnouncement(
    DEFAULT_SAVED_STATE,
    computeMeter({ now: T0 + 2 * MS_HOUR, requests: [], limits, config }),
  )
  assert.match(late.toast?.message ?? "", /may last until 00:00 UTC/)
})
