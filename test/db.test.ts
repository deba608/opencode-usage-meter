import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import { loadUsage, parseUsageRow, resolveDbPath } from "../src/db.ts"

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-usage-meter-"))
const dbPath = path.join(tmpDir, "opencode.db")

const T = Date.UTC(2026, 11, 19, 12, 0, 0)

const okFree = JSON.stringify({
  time: { created: T, completed: T + 1000 },
  model: { id: "deepseek-v4.1-flash-free", providerID: "opencode", variant: "default" },
  content: [],
  finish: "tool-calls",
  cost: 0,
  tokens: { input: 1570, output: 490, reasoning: 329, cache: { read: 71680, write: 0 } },
})

const okBigPickle = JSON.stringify({
  time: { created: T + 60_000 },
  model: { id: "big-pickle", providerID: "opencode" },
  finish: "stop",
  cost: 0,
  tokens: { input: 100, output: 50, reasoning: 0, cache: { read: 0, write: 0 } },
})

const okPaid = JSON.stringify({
  time: { created: T + 120_000 },
  model: { id: "claude-sonnet-5-5", providerID: "opencode" },
  finish: "stop",
  cost: 0.02,
  tokens: { input: 100, output: 500, reasoning: 0, cache: { read: 0, write: 0 } },
})

const otherProvider = JSON.stringify({
  time: { created: T + 130_000 },
  model: { id: "deepseek-v4.1-flash-free", providerID: "freellmapi" },
  finish: "stop",
  cost: 0,
  tokens: { input: 100, output: 500, reasoning: 0, cache: { read: 0, write: 0 } },
})

const userMsg = JSON.stringify({
  time: { created: T + 140_000 },
  text: "why is the limit reached",
})

const freeLimit = JSON.stringify({
  time: { created: T + 180_000, completed: T + 182_000 },
  outcome: "failed",
  error: {
    type: "provider.free-limit",
    message: "Free usage limit reached.",
    status: 429,
    retryAfterMs: 3_600_000,
  },
})

const failedStep = JSON.stringify({
  time: { created: T + 180_000, completed: T + 182_000 },
  model: { id: "deepseek-v4.1-flash-free", providerID: "opencode" },
  finish: "error",
  cost: 0,
  error: { type: "provider.free-limit", message: "Free usage limit reached." },
})

const limitNoRetry = JSON.stringify({
  time: { created: T + 200_000 },
  error: { type: "provider.free-limit", status: 429 },
})

const unrelatedError = JSON.stringify({
  time: { created: T + 210_000 },
  error: { type: "provider.rate-limit", status: 429 },
})

const db = new DatabaseSync(dbPath)
db.exec("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, time_updated INTEGER, data TEXT)")
const insert = db.prepare("INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, 'ses_test', 'assistant', 1, ?, ?, ?)")
insert.run("m1", T, T, okFree)
insert.run("m2", T + 60_000, T + 60_000, okBigPickle)
insert.run("m3", T + 120_000, T + 120_000, okPaid)
insert.run("m4", T + 130_000, T + 130_000, otherProvider)
insert.run("m5", T + 140_000, T + 140_000, userMsg)
insert.run("m6", T + 180_000, T + 180_000, freeLimit)
insert.run("m7", T + 180_000, T + 180_000, failedStep)
insert.run("m8", T + 200_000, T + 200_000, limitNoRetry)
insert.run("m9", T + 210_000, T + 210_000, unrelatedError)
insert.run("m10", 1, 1, okFree) // very old row, before `sinceMs`
insert.run("m11", 2, 2, "{not json")
db.close()

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

test("parseUsageRow extracts free-model requests with token counts", () => {
  const parsed = parseUsageRow(T, okFree)
  assert.ok(parsed?.request)
  assert.equal(parsed.request.time, T)
  assert.equal(parsed.request.modelID, "deepseek-v4.1-flash-free")
  assert.deepEqual(parsed.request.tokens, {
    input: 1570,
    output: 490,
    reasoning: 329,
    cacheRead: 71680,
    cacheWrite: 0,
  })
  assert.equal(parsed.limit, undefined)
})

test("parseUsageRow accepts cost-0 models without -free suffix", () => {
  const parsed = parseUsageRow(T, okBigPickle)
  assert.equal(parsed?.request?.modelID, "big-pickle")
  assert.equal(parsed?.request?.tokens.input, 100)
})

test("parseUsageRow ignores paid, foreign-provider, user, unrelated-error, and malformed rows", () => {
  assert.equal(parseUsageRow(T, okPaid), undefined)
  assert.equal(parseUsageRow(T, otherProvider), undefined)
  assert.equal(parseUsageRow(T, userMsg), undefined)
  assert.equal(parseUsageRow(T, unrelatedError), undefined)
  assert.equal(parseUsageRow(T, "{not json"), undefined)
  assert.equal(parseUsageRow(T, "null"), undefined)
  assert.equal(parseUsageRow(T, "42"), undefined)
})

test("parseUsageRow treats failed steps on free-limit as limit events, not usage", () => {
  assert.deepEqual(parseUsageRow(T, failedStep), {
    limit: { time: T + 180_000, retryAfterMs: undefined, modelID: "deepseek-v4.1-flash-free" },
  })
})

test("parseUsageRow extracts free-limit errors with and without retry hint", () => {
  assert.deepEqual(parseUsageRow(T, freeLimit), {
    limit: { time: T + 180_000, retryAfterMs: 3_600_000 },
  })
  assert.deepEqual(parseUsageRow(T, limitNoRetry), {
    limit: { time: T + 200_000, retryAfterMs: undefined },
  })
  const infRetry = JSON.stringify({
    time: { created: T + 205_000 },
    error: { type: "provider.free-limit", status: 429, retryAfterMs: 1e309 },
  })
  assert.deepEqual(parseUsageRow(T, infRetry), {
    limit: { time: T + 205_000, retryAfterMs: undefined },
  })
})

test("loadUsage reads fixture DB from a since timestamp", async () => {
  const data = await loadUsage(dbPath, { sinceMs: T })
  assert.equal(data.requests.length, 2)
  assert.deepEqual(
    data.requests.map((r) => r.modelID),
    ["deepseek-v4.1-flash-free", "big-pickle"],
  )
  assert.equal(data.limits.length, 3)
  assert.equal(data.limits[0].retryAfterMs, 3_600_000)
  assert.equal(data.limits[1].retryAfterMs, undefined)
  assert.equal(data.limits[2].retryAfterMs, undefined)
})

test("loadUsage with no sinceMs includes old rows", async () => {
  const data = await loadUsage(dbPath)
  assert.equal(data.requests.length, 3)
})

test("loadUsage ignores non-assistant rows", async () => {
  const localDb = new DatabaseSync(dbPath)
  localDb.prepare("INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, 'ses_test', 'user', 2, ?, ?, ?)").run("m_user_free", T + 10_000, T + 10_000, okFree)
  localDb.close()
  const data = await loadUsage(dbPath, { sinceMs: T })
  assert.equal(data.requests.length, 2)
})

test("loadUsage throws for a missing database", async () => {
  await assert.rejects(() => loadUsage(path.join(tmpDir, "missing.db")))
})

test("resolveDbPath honours overrides and XDG", () => {
  assert.equal(resolveDbPath({ OPENCODE_USAGE_DB: "C:/custom.db" }, "C:/Users/x"), "C:/custom.db")
  assert.equal(resolveDbPath({ OPENCODE_DB_PATH: "C:/custom2.db" }, "C:/Users/x"), "C:/custom2.db")
  assert.equal(
    resolveDbPath({}, "C:/Users/x"),
    path.join("C:/Users/x", ".local", "share", "opencode", "opencode.db"),
  )
  assert.equal(
    resolveDbPath({ XDG_DATA_HOME: "D:/data" }, "C:/Users/x"),
    path.join("D:/data", "opencode", "opencode.db"),
  )
})

test("parseUsageRow keeps the model that hit the limit", () => {
  const row = JSON.stringify({
    model: { id: "big-pickle", providerID: "opencode" },
    error: { type: "provider.free-limit", retryAfterMs: 1_000 },
  })
  assert.deepEqual(parseUsageRow(T, row), { limit: { time: T, retryAfterMs: 1_000, modelID: "big-pickle" } })
})
