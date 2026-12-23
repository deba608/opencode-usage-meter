import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import { readConfigFile } from "../src/config.ts"
import { MeterService } from "../src/service.ts"
import { MS_HOUR, MS_MINUTE } from "../src/usage.ts"

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-usage-meter-service-"))
after(() => fs.rmSync(tmpDir, { recursive: true, force: true }))

const MIDNIGHT = Date.UTC(2026, 11, 20, 0, 0, 0)
const missingConfig = path.join(tmpDir, "missing.json")

function makeDb(name: string, rows: Array<{ time: number; data: object }>): string {
  const file = path.join(tmpDir, name)
  const db = new DatabaseSync(file)
  db.exec("CREATE TABLE session_message (type TEXT, time_created INTEGER, data TEXT)")
  const insert = db.prepare("INSERT INTO session_message VALUES ('assistant', ?, ?)")
  for (const row of rows) insert.run(row.time, JSON.stringify({ time: { created: row.time }, ...row.data }))
  db.close()
  return file
}

const limitRow = (time: number, retryAfterMs: number) => ({
  time,
  data: { error: { type: "provider.free-limit", retryAfterMs } },
})

const successRows = (start: number, count: number) =>
  Array.from({ length: count }, (_, i) => ({
    time: start + i * 1000,
    data: {
      model: { id: "big-pickle", providerID: "opencode" },
      cost: 0,
      tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    },
  }))

const storage = () => {
  let value: unknown
  return { get: async () => value, set: async (_key: string, next: unknown) => void (value = next) }
}

test("snapshot keeps yesterday's 429 active after midnight", async () => {
  const dbPath = makeDb("midnight.db", [limitRow(MIDNIGHT - MS_HOUR, 90 * MS_MINUTE)])
  let now = MIDNIGHT + 10 * MS_MINUTE
  const service = new MeterService({ dbPath, configPath: missingConfig, storage: storage(), now: () => now })
  assert.equal((await service.snapshot()).status, "limited")
  now = MIDNIGHT + 31 * MS_MINUTE
  assert.equal((await service.snapshot()).status, "ok")
})

test("a notice is repeated under the same id for a few polls, then stops", async () => {
  const start = MIDNIGHT + MS_HOUR
  const dbPath = makeDb("notice.db", successRows(start, 170))
  let now = start + MS_HOUR
  const store = storage()
  const service = new MeterService({ dbPath, configPath: missingConfig, storage: store, now: () => now })

  const first = await service.snapshot()
  assert.equal(first.notices.length, 1)
  now += 30_000
  const second = await service.snapshot()
  assert.deepEqual(second.notices.map((n) => n.id), first.notices.map((n) => n.id))
  now += 10 * MS_MINUTE
  assert.deepEqual((await service.snapshot()).notices, [])

  // Already announced today: a restart does not announce it again.
  const restarted = new MeterService({ dbPath, configPath: missingConfig, storage: store, now: () => now })
  assert.deepEqual((await restarted.snapshot()).notices, [])
})

test("a limit day teaches the cap once it is over, unless the block was temporary", async () => {
  const start = MIDNIGHT + MS_HOUR
  const limitAt = start + MS_HOUR
  const run = async (name: string, later: ReturnType<typeof successRows>) => {
    const dbPath = makeDb(name, [...successRows(start, 50), limitRow(limitAt, 70 * MS_MINUTE), ...later])
    let now = limitAt + MS_MINUTE
    const service = new MeterService({ dbPath, configPath: missingConfig, storage: storage(), now: () => now })
    // The block may still turn out to be temporary, so nothing is learned yet.
    assert.equal((await service.snapshot()).source, "configured")
    now = MIDNIGHT + 25 * MS_HOUR
    return service.snapshot()
  }
  const daily = await run("daily.db", [])
  assert.equal(daily.source, "learned")
  assert.equal(daily.limit, 50)
  assert.equal((await run("temporary.db", successRows(limitAt + 3 * MS_HOUR, 5))).source, "configured")
})

test("an invalid config file is reported while defaults stay in use", async () => {
  const dbPath = makeDb("config.db", [])
  const configPath = path.join(tmpDir, "bad.json")
  fs.writeFileSync(configPath, '{ "dailyLimit": 150, }')
  let now = MIDNIGHT + MS_HOUR
  const service = new MeterService({ dbPath, configPath, storage: storage(), now: () => now })

  const bad = await service.snapshot()
  assert.equal(bad.ok, true)
  assert.equal(bad.limit, 200)
  assert.match(bad.detail, /Config ignored/)
  assert.equal(bad.notices[0]?.variant, "warning")

  fs.writeFileSync(configPath, '{ "dailyLimit": 150 }')
  now += 30_000
  const fixed = await service.snapshot()
  assert.equal(fixed.limit, 150)
  assert.doesNotMatch(fixed.detail, /Config ignored/)
  assert.deepEqual(fixed.notices, [])
})

test("readConfigFile treats a missing file as fine and a non-object as an error", async () => {
  assert.deepEqual(await readConfigFile(missingConfig), { values: {} })
  const file = path.join(tmpDir, "array.json")
  fs.writeFileSync(file, "[]")
  assert.match((await readConfigFile(file)).error ?? "", /JSON object/)
})
