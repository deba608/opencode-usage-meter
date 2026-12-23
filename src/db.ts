import os from "node:os"
import path from "node:path"
import {
  isOpenCodeFreeModel,
  type FreeLimitEvent,
  type TokenCounts,
  type UsageRequest,
} from "./usage.ts"

/** Resolve the OpenCode data directory's `opencode.db` path. */
export function resolveDbPath(
  env: Record<string, string | undefined> = process.env,
  home: string = os.homedir(),
): string {
  if (env.OPENCODE_USAGE_DB) return env.OPENCODE_USAGE_DB
  if (env.OPENCODE_DB_PATH) return env.OPENCODE_DB_PATH
  const xdg = env.XDG_DATA_HOME
  const base = xdg ? path.join(xdg, "opencode") : path.join(home, ".local", "share", "opencode")
  return path.join(base, "opencode.db")
}

export interface UsageData {
  readonly requests: UsageRequest[]
  readonly limits: FreeLimitEvent[]
}

export interface ParsedRow {
  readonly request?: UsageRequest
  readonly limit?: FreeLimitEvent
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0)

/**
 * Interpret one `session_message` row.
 *
 * - `provider.free-limit` errors become limit events with the server's
 *   `retryAfterMs` hint.
 * - Successful assistant steps on free `opencode` models become usage
 *   requests with their token counts.
 */
export function parseUsageRow(timeCreated: number, raw: string): ParsedRow | undefined {
  let data: any
  try {
    data = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (!data || typeof data !== "object") return undefined

  const err = data.error
  if (err && typeof err === "object" && err.type === "provider.free-limit") {
    const time = typeof data.time?.created === "number" ? data.time.created : timeCreated
    const retry =
      typeof err.retryAfterMs === "number" && Number.isFinite(err.retryAfterMs) && err.retryAfterMs > 0
        ? err.retryAfterMs
        : undefined
    const modelID = data.model?.id
    return {
      limit: { time, retryAfterMs: retry, ...(typeof modelID === "string" && modelID ? { modelID } : {}) },
    }
  }

  // A failed step (including partial streams) is not billed as usage.
  if (err) return undefined

  const model = data.model
  if (!model || typeof model !== "object") return undefined
  if (!isOpenCodeFreeModel(model.providerID, model.id, data.cost)) return undefined

  const t = data.tokens
  if (!t || typeof t !== "object") return undefined
  const cache = t.cache && typeof t.cache === "object" ? t.cache : {}
  const tokens: TokenCounts = {
    input: num(t.input),
    output: num(t.output),
    reasoning: num(t.reasoning),
    cacheRead: num(cache.read),
    cacheWrite: num(cache.write),
  }
  const time =
    typeof data.time?.created === "number"
      ? data.time.created
      : typeof data.time?.completed === "number"
        ? data.time.completed
        : timeCreated
  return { request: { time, modelID: model.id, tokens } }
}

interface SqliteLike {
  all(sql: string, params: unknown[]): unknown[]
  close(): void
}

/**
 * Open the OpenCode database read-only. Uses Bun's built-in SQLite inside the
 * OpenCode runtime and falls back to Node's `node:sqlite` elsewhere (tests).
 */
export async function openSqlite(dbPath: string): Promise<SqliteLike> {
  try {
    const bun: any = await import("bun:" + "sqlite")
    if (bun && typeof bun.Database === "function") {
      const db = new bun.Database(dbPath, { readonly: true })
      return {
        all: (sql, params) => db.query(sql).all(...params),
        close: () => db.close(),
      }
    }
  } catch {
    // Not running under Bun; fall through to node:sqlite.
  }
  const node: any = await import("node:" + "sqlite")
  if (!node || typeof node.DatabaseSync !== "function") {
    throw new Error("No SQLite driver available (need Bun or Node >= 22.5)")
  }
  const db = new node.DatabaseSync(dbPath, { readOnly: true })
  return {
    all: (sql, params) => db.prepare(sql).all(...params),
    close: () => db.close(),
  }
}

/**
 * Read usage rows from the OpenCode database, oldest first.
 * Pass `sinceMs` to limit the scan to recent rows.
 */
export async function loadUsage(dbPath: string, options: { sinceMs?: number } = {}): Promise<UsageData> {
  const db = await openSqlite(dbPath)
  try {
    const rows = db.all(
      `SELECT time_created, data FROM session_message
       WHERE type = 'assistant'
         AND time_created >= ?
         AND (data LIKE '%opencode%' OR data LIKE '%provider.free-limit%')
       ORDER BY time_created`,
      [options.sinceMs ?? 0],
    ) as Array<{ time_created: number; data: string }>
    const requests: UsageRequest[] = []
    const limits: FreeLimitEvent[] = []
    for (const row of rows) {
      if (!row || typeof row.data !== "string") continue
      const parsed = parseUsageRow(Number(row.time_created) || 0, row.data)
      if (!parsed) continue
      if (parsed.request) requests.push(parsed.request)
      if (parsed.limit) limits.push(parsed.limit)
    }
    return { requests, limits }
  } finally {
    try {
      db.close()
    } catch {
      // ignore close errors
    }
  }
}
