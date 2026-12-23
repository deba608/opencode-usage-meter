import assert from "node:assert/strict"
import { test } from "node:test"
import {
  DEFAULT_CONFIG,
  dayStart,
  formatDuration,
  formatTokens,
  isOpenCodeFreeModel,
  meterDetails,
  meterLabel,
  MS_HOUR,
  MS_MINUTE,
  normalizeConfig,
  observeCap,
  computeMeter,
  MS_DAY,
  type FreeLimitEvent,
  type TokenCounts,
  type UsageRequest,
} from "../src/usage.ts"

const tokens = (n: number): TokenCounts => ({
  input: n,
  output: 0,
  reasoning: 0,
  cacheRead: 0,
  cacheWrite: 0,
})

const req = (time: number, n = 1): UsageRequest => ({
  time,
  modelID: "deepseek-v4.1-flash-free",
  tokens: tokens(n),
})

const requestsAt = (start: number, count: number): UsageRequest[] =>
  Array.from({ length: count }, (_, i) => req(start + i * 1000, 10))

const config = { ...DEFAULT_CONFIG }
const T0 = Date.UTC(2026, 11, 19, 12, 0, 0)

test("dayStart honours reset hour in UTC", () => {
  const now = Date.UTC(2026, 11, 19, 13, 30, 0)
  assert.equal(dayStart(now, 0), Date.UTC(2026, 11, 19, 0, 0, 0))
  assert.equal(dayStart(now, 6), Date.UTC(2026, 11, 19, 6, 0, 0))
  // Before the reset hour the usage day is still the previous one.
  const before = Date.UTC(2026, 11, 19, 3, 0, 0)
  assert.equal(dayStart(before, 6), Date.UTC(2026, 11, 18, 6, 0, 0))
})

test("isOpenCodeFreeModel recognises free OpenCode models", () => {
  assert.equal(isOpenCodeFreeModel("opencode", "deepseek-v4.1-flash-free", 0), true)
  assert.equal(isOpenCodeFreeModel("opencode", "big-pickle", 0), true)
  assert.equal(isOpenCodeFreeModel("opencode", "big-pickle", undefined), false)
  assert.equal(isOpenCodeFreeModel("opencode", "some-new-free", 9), true)
  assert.equal(isOpenCodeFreeModel("opencode", "claude-sonnet-5-5", 2), false)
  assert.equal(isOpenCodeFreeModel("anthropic", "deepseek-v4.1-flash-free", 0), false)
  assert.equal(isOpenCodeFreeModel(undefined, undefined, 0), false)
})

test("normalizeConfig clamps values and keeps critical >= warn", () => {
  assert.deepEqual(normalizeConfig({}), DEFAULT_CONFIG)
  assert.deepEqual(normalizeConfig({ dailyLimit: "0", warnPercent: 50, criticalPercent: 10, resetHourUTC: 99 }), {
    dailyLimit: 1,
    warnPercent: 50,
    criticalPercent: 50,
    resetHourUTC: 23,
  })
  assert.equal(normalizeConfig({ dailyLimit: "abc" }).dailyLimit, DEFAULT_CONFIG.dailyLimit)
  assert.equal(normalizeConfig({ criticalPercent: 200 }).criticalPercent, 100)
})

test("empty day is ok with zeroed counters", () => {
  const m = computeMeter({ now: T0, requests: [], limits: [], config })
  assert.equal(m.requests, 0)
  assert.equal(m.totalTokens, 0)
  assert.equal(m.limit, 200)
  assert.equal(m.source, "configured")
  assert.equal(m.percent, 0)
  assert.equal(m.status, "ok")
  assert.equal(m.resetsInMs, undefined)
  assert.equal(meterLabel(m), "Free 0/200 · 0% · 0 tok")
})

test("requests from a previous usage day are ignored", () => {
  const yesterday = T0 - 24 * MS_HOUR
  const m = computeMeter({
    now: T0,
    requests: [req(yesterday, 500), req(T0 - 1000, 10)],
    limits: [],
    config,
  })
  assert.equal(m.requests, 1)
  assert.equal(m.totalTokens, 10)
  assert.equal(m.status, "ok")
})

test("warn and critical thresholds", () => {
  const ok = computeMeter({ now: T0, requests: requestsAt(T0 - 500_000, 159), limits: [], config })
  assert.equal(ok.status, "ok")
  assert.equal(ok.percent, 80) // 79.5 rounds to 80, but status uses exact math

  const warn = computeMeter({ now: T0, requests: requestsAt(T0 - 500_000, 160), limits: [], config })
  assert.equal(warn.status, "warn")
  assert.equal(warn.percent, 80)

  const critical = computeMeter({ now: T0, requests: requestsAt(T0 - 500_000, 190), limits: [], config })
  assert.equal(critical.status, "critical")
  assert.equal(critical.percent, 95)
})

test("learned cap overrides the configured limit", () => {
  const m = computeMeter({
    now: T0,
    requests: requestsAt(T0 - 500_000, 82),
    limits: [],
    config,
    learnedCap: 87,
  })
  assert.equal(m.limit, 87)
  assert.equal(m.source, "learned")
  assert.equal(m.percent, 94)
  assert.equal(m.status, "warn")
  assert.equal(meterLabel(m), "Free 82/87* · 94% · 820 tok")
})

test("an active 429 marks the meter limited and counts down to retry", () => {
  const retryAfterMs = 50 * MS_MINUTE
  const limits: FreeLimitEvent[] = [{ time: T0 - 10 * MS_MINUTE, retryAfterMs }]
  const m = computeMeter({ now: T0, requests: requestsAt(T0 - 20 * MS_MINUTE, 30), limits, config })
  assert.equal(m.status, "limited")
  assert.equal(m.limitedUntil, T0 - 10 * MS_MINUTE + retryAfterMs)
  assert.equal(m.resetsInMs, 40 * MS_MINUTE)
  assert.equal(meterLabel(m), "Free limit hit · retry in 40m 00s")
})

test("an active 429 without retry hint stays limited until day reset", () => {
  const limits: FreeLimitEvent[] = [{ time: T0 - MS_MINUTE }]
  const m = computeMeter({ now: T0, requests: [], limits, config })
  assert.equal(m.status, "limited")
  assert.equal(m.resetsInMs, 12 * MS_HOUR)
})

test("a 429 stays shown after its retry time until a request succeeds or the day resets", () => {
  const limits: FreeLimitEvent[] = [{ time: T0 - 2 * MS_HOUR, retryAfterMs: MS_HOUR }]
  const before = requestsAt(T0 - 3 * MS_HOUR, 30)
  const m = computeMeter({ now: T0, requests: before, limits, config })
  assert.equal(m.status, "limited")
  assert.equal(m.retryPassed, true)
  assert.equal(m.resetsInMs, 12 * MS_HOUR)
  assert.equal(meterLabel(m), "Free blocked at last try · may last until 00:00 UTC")
  assert.match(meterDetails(m, config), /Status: BLOCKED AT LAST TRY/)
  assert.doesNotMatch(meterDetails(m, config), /try again in/)

  const recovered = computeMeter({ now: T0, requests: [...before, req(T0 - 1000)], limits, config })
  assert.equal(recovered.status, "ok")
  assert.equal(recovered.retryPassed, false)
  assert.equal(computeMeter({ now: T0 + 12 * MS_HOUR, requests: before, limits, config }).status, "ok")
})

test("a success after a 429 clears the limited state", () => {
  const limits: FreeLimitEvent[] = [{ time: T0 - 30 * MS_MINUTE, retryAfterMs: MS_HOUR }]
  const m = computeMeter({
    now: T0,
    requests: [...requestsAt(T0 - 40 * MS_MINUTE, 5), req(T0 - 5 * MS_MINUTE, 1)],
    limits,
    config,
  })
  assert.equal(m.status, "ok")
})

test("observeCap takes the median of the three most recent limit days", () => {
  const firstDay = Date.UTC(2026, 11, 14, 0, 0, 0)
  const counts = [40, 24, 12, 25]
  const requests: UsageRequest[] = []
  const limits: FreeLimitEvent[] = []
  counts.forEach((count, i) => {
    const day = firstDay + i * MS_DAY
    requests.push(...requestsAt(day + 8 * MS_HOUR, count))
    limits.push({ time: day + 10 * MS_HOUR, retryAfterMs: 5 * MS_HOUR, modelID: "big-pickle" })
    // Another model after the 429: not part of that day's count.
    requests.push(req(day + 16 * MS_HOUR))
  })
  const lastDay = firstDay + 3 * MS_DAY
  // The old high of 40 is dropped and the low outlier of 12 does not win.
  assert.deepEqual(observeCap(requests, limits, 0), {
    cap: 24,
    at: lastDay + 10 * MS_HOUR,
    dayStart: lastDay,
  })
  // With two limit days, the lower one wins so warnings come early.
  assert.equal(observeCap(requests, limits.slice(0, 2), 0)?.cap, 24)
})

test("observeCap counts a day once, at its last 429", () => {
  const day = Date.UTC(2026, 11, 18, 0, 0, 0)
  const requests = [...requestsAt(day + 8 * MS_HOUR, 10), ...requestsAt(day + 16 * MS_HOUR, 5)]
  const limits: FreeLimitEvent[] = [
    { time: day + 10 * MS_HOUR, retryAfterMs: 5 * MS_HOUR },
    { time: day + 18 * MS_HOUR, retryAfterMs: 5 * MS_HOUR },
  ]
  assert.deepEqual(observeCap(requests, limits, 0), { cap: 15, at: day + 18 * MS_HOUR, dayStart: day })
})

test("observeCap learns from mid-day 429s with a retry just over an hour", () => {
  const day = Date.UTC(2026, 11, 18, 0, 0, 0)
  const limit: FreeLimitEvent = { time: day + 10 * MS_HOUR, retryAfterMs: 3_619_000 }
  assert.equal(observeCap(requestsAt(day + 8 * MS_HOUR, 20), [limit], 0)?.cap, 20)
})

test("observeCap returns undefined with no useful 429 history", () => {
  assert.equal(observeCap([], [], 0), undefined)
  assert.equal(observeCap([req(T0)], [], 0), undefined)
  assert.equal(observeCap([], [{ time: T0 }], 0), undefined)
})

test("formatTokens compacts values", () => {
  assert.equal(formatTokens(0), "0")
  assert.equal(formatTokens(999), "999")
  assert.equal(formatTokens(1000), "1k")
  assert.equal(formatTokens(1234), "1.2k")
  assert.equal(formatTokens(12345), "12.3k")
  assert.equal(formatTokens(123456), "123k")
  assert.equal(formatTokens(1_234_567), "1.2M")
  assert.equal(formatTokens(23_456_789), "23.5M")
  assert.equal(formatTokens(1_500_000_000), "1.5B")
  assert.equal(formatTokens(-5), "0")
  assert.equal(formatTokens(Number.NaN), "0")
})

test("formatDuration renders human readable countdowns", () => {
  assert.equal(formatDuration(5_000), "5s")
  assert.equal(formatDuration(65_000), "1m 05s")
  assert.equal(formatDuration(MS_HOUR), "1h 00m")
  assert.equal(formatDuration(MS_HOUR + 5 * MS_MINUTE), "1h 05m")
  assert.equal(formatDuration(90_000_000), "1d 1h")
  assert.equal(formatDuration(-100), "0s")
})

test("same-timestamp 429 events prefer the one with retryAfterMs", () => {
  const retryAfterMs = 45 * MS_MINUTE
  const at = T0 - 10 * MS_MINUTE
  const limits: FreeLimitEvent[] = [
    { time: at, retryAfterMs },
    { time: at, retryAfterMs: undefined },
  ]
  const m = computeMeter({ now: T0, requests: [], limits, config })
  assert.equal(m.status, "limited")
  assert.equal(m.limitedUntil, at + retryAfterMs)
  assert.equal(m.resetsInMs, 35 * MS_MINUTE)
})

test("computeMeter tracks per-model breakdown sorted by requests then tokens", () => {
  const requests: UsageRequest[] = [
    { time: T0 - 30_000, modelID: "big-pickle", tokens: tokens(500) },
    { time: T0 - 20_000, modelID: "deepseek-v4.1-flash-free", tokens: tokens(1_000) },
    { time: T0 - 10_000, modelID: "deepseek-v4.1-flash-free", tokens: tokens(2_500) },
    { time: T0 - 5_000, modelID: "alpha-free", tokens: tokens(1_500) },
    // previous day must be excluded from byModel
    { time: T0 - 24 * MS_HOUR, modelID: "old-free", tokens: tokens(9_000) },
  ]
  const m = computeMeter({ now: T0, requests, limits: [], config })
  assert.deepEqual(m.byModel, [
    { modelID: "deepseek-v4.1-flash-free", requests: 2, totalTokens: 3_500 },
    { modelID: "alpha-free", requests: 1, totalTokens: 1_500 },
    { modelID: "big-pickle", requests: 1, totalTokens: 500 },
  ])
  const details = meterDetails(m, config)
  assert.match(details, /By model:/)
  assert.match(details, /deepseek-v4\.1-flash-free: 2 req · 3\.5k tok/)
  assert.match(details, /alpha-free: 1 req · 1\.5k tok/)
  assert.match(details, /big-pickle: 1 req · 500 tok/)
})

test("observeCap skips a 429 only when the blocked model worked again that day", () => {
  const day = Date.UTC(2026, 11, 18, 0, 0, 0)
  const before = requestsAt(day + 10 * MS_HOUR, 15)
  const cap = (retryAfterMs: number, modelID: string | undefined, later: UsageRequest[]) =>
    observeCap([...before, ...later], [{ time: day + 14 * MS_HOUR, retryAfterMs, modelID }], 0)?.cap
  const same = "deepseek-v4.1-flash-free"
  const sameDay = [req(day + 20 * MS_HOUR)]

  // Recovery decides, whatever the server's retry hint was.
  for (const retry of [5 * MS_MINUTE, MS_HOUR, 5 * MS_HOUR]) {
    assert.equal(cap(retry, same, []), 15)
    assert.equal(cap(retry, same, [req(day + MS_DAY)]), 15)
    assert.equal(cap(retry, same, sameDay), undefined)
    assert.equal(cap(retry, "big-pickle", sameDay), 15)
    // Unknown model: any later success counts as recovery.
    assert.equal(cap(retry, undefined, sameDay), undefined)
  }
})

test("meterDetails includes learned date and pace ETA", () => {
  const learnedFrom = Date.UTC(2026, 11, 18, 18, 0, 0)
  const m = computeMeter({
    now: T0, // 12:00 UTC => 12h elapsed
    requests: requestsAt(T0 - 6 * MS_HOUR, 60), // 60 req / 12h = 5 req/h
    limits: [],
    config,
    learnedCap: 87,
  })
  const text = meterDetails(m, config, learnedFrom)
  assert.match(text, /learned from recent 429s, latest on 2026-12-18; \* marks it/)
  // 27 left at 5 req/h => 5h 24m (< 12h remaining in day)
  assert.match(text, /Pace: ~5 req\/h · ~5h 24m left at this pace/)
})

test("meterDetails explains the state", () => {
  const m = computeMeter({ now: T0, requests: requestsAt(T0 - 500_000, 82), limits: [], config, learnedCap: 87 })
  const text = meterDetails(m, config)
  assert.match(text, /Used today: 82 \/ 87 requests \(94%\)/)
  assert.match(text, /learned from recent 429s/)
  assert.match(text, /Configured fallback: 200/)
  assert.match(text, /Warnings at 80% and 95%/)
  assert.match(text, /5 requests left today/)
  assert.match(text, /Daily count resets: 2026-12-20 00:00 UTC/)
})

test("a 429 stays active past midnight until its retry time ends", () => {
  const midnight = Date.UTC(2026, 11, 20, 0, 0, 0)
  const limits: FreeLimitEvent[] = [{ time: midnight - MS_HOUR, retryAfterMs: 90 * MS_MINUTE }]
  const yesterday = requestsAt(midnight - 2 * MS_HOUR, 50)
  const at = (now: number, requests = yesterday) => computeMeter({ now, requests, limits, config })

  const carried = at(midnight + 10 * MS_MINUTE)
  assert.equal(carried.status, "limited")
  assert.equal(carried.resetsInMs, 20 * MS_MINUTE)
  assert.equal(carried.requests, 0) // the daily count still resets

  assert.equal(at(midnight + 30 * MS_MINUTE).status, "ok")
  // A success after the 429 clears it, on either side of midnight.
  assert.equal(at(midnight + 10 * MS_MINUTE, [...yesterday, req(midnight - MS_MINUTE)]).status, "ok")
  assert.equal(at(midnight + 10 * MS_MINUTE, [...yesterday, req(midnight + MS_MINUTE)]).status, "ok")

  // Without a retry hint the limit still ends at the daily reset.
  const noHint = computeMeter({ now: midnight + MS_MINUTE, requests: [], limits: [{ time: midnight - MS_HOUR }], config })
  assert.equal(noHint.status, "ok")
})

test("passing the learned cap while requests succeed is an estimate, not critical", () => {
  const at = (count: number, limits: FreeLimitEvent[] = [], learnedCap: number | null = 87) =>
    computeMeter({ now: T0, requests: requestsAt(T0 - 500_000, count), limits, config, learnedCap })

  // Reaching the cap is not yet past it.
  assert.equal(at(87).pastCap, false)
  assert.equal(at(87).status, "critical")

  const past = at(96)
  assert.equal(past.pastCap, true)
  assert.equal(past.status, "warn")
  assert.equal(meterLabel(past), "Free 96 · past usual ~87 · still working · 960 tok")
  const text = meterDetails(past, config)
  assert.match(text, /Used today: 96 requests \(past the usual ~87\)/)
  assert.match(text, /Status: PAST THE USUAL CAP/)
  assert.doesNotMatch(text, /requests left today|at limit/)

  // A configured limit is the user's own choice, so it stays critical.
  assert.equal(at(220, [], null).pastCap, false)
  assert.equal(at(220, [], null).status, "critical")

  // A 429 wins, and after its retry time only a new success proves requests work.
  assert.equal(at(96, [{ time: T0 - 1000, retryAfterMs: MS_HOUR }]).status, "limited")
  const expired = at(96, [{ time: T0 - 1000, retryAfterMs: 500 }])
  assert.equal(expired.pastCap, false)
  assert.equal(expired.status, "limited")
})

test("meterDetails names the model that hit the last 429", () => {
  const limits: FreeLimitEvent[] = [{ time: T0 - MS_MINUTE, retryAfterMs: MS_HOUR, modelID: "big-pickle" }]
  const m = computeMeter({ now: T0, requests: [], limits, config })
  assert.match(meterDetails(m, config), /Last 429: big-pickle at 2026-12-19 11:59 UTC/)
})
