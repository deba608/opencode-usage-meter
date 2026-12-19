import { configErrorDetail, configErrorToast, defaultConfigPath, readConfigFile } from "./config.ts"
import { loadUsage, resolveDbPath } from "./db.ts"
import { createCapScanner } from "./learn.ts"
import {
  clampRefreshMs,
  decideAnnouncement,
  DEFAULT_SAVED_STATE,
  pickLearnedCap,
  type SavedState,
} from "./state.ts"
import {
  computeMeter,
  DEFAULT_CONFIG,
  meterDetails,
  meterLabel,
  meterSince,
  MS_MINUTE,
  normalizeConfig,
  type MeterConfig,
  type MeterStatus,
} from "./usage.ts"

export type SnapshotStatus = MeterStatus | "error"

export interface SnapshotNotice {
  /** Stable across repeats, so each window can show a notice once. */
  readonly id: string
  readonly title: string
  readonly message: string
  readonly variant: "info" | "warning" | "error"
  readonly duration: number
}

/** JSON payload returned by the desktop RPC methods. Mirrors `UsageMeterRpc` output. */
export interface Snapshot {
  readonly ok: boolean
  readonly label: string
  readonly status: SnapshotStatus
  readonly percent: number
  readonly requests: number
  readonly limit: number
  readonly totalTokens: number
  readonly source: "configured" | "learned"
  readonly detail: string
  readonly updatedAt: number
  readonly refreshMs: number
  readonly configuredLimit: number
  readonly notices: readonly SnapshotNotice[]
}

export interface SavedStateStorage {
  get(key: string): Promise<unknown>
  set(key: string, value: SavedState): Promise<void>
}

export interface MeterServiceOptions {
  readonly dbPath?: string
  readonly configPath?: string
  /** Plugin options, merged over the config file like the TUI plugin does. */
  readonly options?: Record<string, unknown>
  readonly storage: SavedStateStorage
  readonly now?: () => number
}

export const SAVED_STATE_KEY = "usage-meter.saved"
const DEFAULT_REFRESH_MS = 30_000
/** Repeat a notice for this many polls, so one lost reply does not lose it. */
const NOTICE_POLLS = 3
const MIN_NOTICE_MS = 2 * MS_MINUTE

interface ActiveNotice {
  readonly notice: SnapshotNotice
  readonly until: number
  /** Meter status the notice belongs to; it is dropped when the status changes. */
  readonly status?: MeterStatus
}

function nonNegative(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback
}

/** Narrow untyped storage content into a complete saved state. */
export function parseSavedState(raw: unknown): SavedState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ...DEFAULT_SAVED_STATE }
  const record = raw as Record<string, unknown>
  return {
    learnedCap: Math.floor(nonNegative(record.learnedCap)),
    learnedFrom: nonNegative(record.learnedFrom),
    learnAfter: nonNegative(record.learnAfter),
    warningDay: nonNegative(record.warningDay),
    warnedLevel: Math.min(2, Math.floor(nonNegative(record.warnedLevel))),
    notifiedLimitAt: nonNegative(record.notifiedLimitAt),
  }
}

/**
 * Server-side meter shared by the desktop RPC and usable independently of any
 * host. Reads the local OpenCode database + config, learns the cap from 429s,
 * deduplicates warning toasts and persists that state through `storage`.
 */
export class MeterService {
  private readonly dbPath: string
  private readonly configPath: string
  private readonly options: Record<string, unknown>
  private readonly storage: SavedStateStorage
  private readonly now: () => number
  private saved: SavedState | undefined
  private usageNotice: ActiveNotice | undefined
  private configNotice: ActiveNotice | undefined
  private configError: string | undefined
  private readonly scanCap: ReturnType<typeof createCapScanner>
  private tail: Promise<unknown> = Promise.resolve()

  constructor(options: MeterServiceOptions) {
    this.options = { ...(options.options ?? {}) }
    this.dbPath =
      options.dbPath ??
      (typeof this.options.dbPath === "string" && this.options.dbPath.length > 0
        ? this.options.dbPath
        : resolveDbPath())
    this.scanCap = createCapScanner(this.dbPath)
    this.configPath = options.configPath ?? defaultConfigPath(this.options)
    this.storage = options.storage
    this.now = options.now ?? Date.now
  }

  /** Read usage and return the current meter. Concurrent calls run in order. */
  snapshot(): Promise<Snapshot> {
    return this.enqueue(() => this.readSnapshot())
  }

  /** Clear the learned cap, ignore older 429s and return a fresh snapshot. */
  forgetLearned(): Promise<Snapshot> {
    return this.enqueue(async () => {
      const now = this.now()
      const saved = await this.loadSaved()
      saved.learnedCap = 0
      saved.learnedFrom = 0
      saved.learnAfter = now
      await this.persist()
      const snapshot = await this.readSnapshot()
      if (!snapshot.ok) return snapshot
      return {
        ...snapshot,
        notices: [
          ...snapshot.notices,
          {
            id: `forget:${now}`,
            title: "OpenCode Free usage",
            message: `Forgot the learned cap. Using the configured limit of ${snapshot.configuredLimit} requests/day.`,
            variant: "info" as const,
            duration: 5_000,
          },
        ],
      }
    })
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.tail.then(work, work)
    this.tail = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private async loadSaved(): Promise<SavedState> {
    if (this.saved) return this.saved
    let raw: unknown
    try {
      raw = await this.storage.get(SAVED_STATE_KEY)
    } catch {
      raw = undefined
    }
    this.saved = parseSavedState(raw)
    return this.saved
  }

  private async persist(): Promise<void> {
    if (!this.saved) return
    try {
      await this.storage.set(SAVED_STATE_KEY, { ...this.saved })
    } catch {
      // Keep the in-memory state when persistence fails; the next tick retries.
    }
  }

  private async readSnapshot(): Promise<Snapshot> {
    const now = this.now()
    let config: MeterConfig = { ...DEFAULT_CONFIG }
    let refreshMs = DEFAULT_REFRESH_MS
    let rawConfig: Record<string, unknown> = {}
    try {
      const file = await readConfigFile(this.configPath)
      rawConfig = { ...file.values, ...this.options }
      config = normalizeConfig(rawConfig)
      refreshMs = clampRefreshMs(rawConfig.refreshMs, DEFAULT_REFRESH_MS)

      const saved = await this.loadSaved()
      const recent = await loadUsage(this.dbPath, { sinceMs: meterSince(now, config.resetHourUTC) })

      const observed = await this.scanCap({
        now,
        recentLimits: recent.limits,
        resetHourUTC: config.resetHourUTC,
        learnAfter: saved.learnAfter,
      })

      let dirty = false
      const learned = pickLearnedCap(saved, observed)
      if (learned.changed) {
        saved.learnedCap = learned.learnedCap
        saved.learnedFrom = learned.learnedFrom
        dirty = true
      }

      const meter = computeMeter({
        now,
        requests: recent.requests,
        limits: recent.limits,
        config,
        learnedCap: learned.learnedCap > 0 ? learned.learnedCap : null,
      })

      const decision = decideAnnouncement(saved, meter)
      if (decision.changed) {
        saved.warningDay = decision.warningDay
        saved.warnedLevel = decision.warnedLevel
        saved.notifiedLimitAt = decision.notifiedLimitAt
        dirty = true
      }
      if (dirty) await this.persist()

      const until = now + Math.max(MIN_NOTICE_MS, NOTICE_POLLS * refreshMs)
      if (decision.toast) {
        const id = `${meter.status}:${meter.status === "limited" ? meter.lastLimitAt : meter.dayStart}`
        this.usageNotice = { notice: { id, ...decision.toast }, until, status: meter.status }
      }
      if (file.error !== this.configError) {
        this.configError = file.error
        this.configNotice = file.error
          ? { notice: { id: `config:${now}`, ...configErrorToast(file.error) }, until }
          : undefined
      }
      const notices = [this.usageNotice, this.configNotice]
        .filter((active) => active !== undefined)
        .filter((active) => now < active.until && (active.status ?? meter.status) === meter.status)
        .map((active) => active.notice)
      const detail = meterDetails(meter, config, learned.learnedFrom > 0 ? learned.learnedFrom : undefined)

      return {
        ok: true,
        label: meterLabel(meter),
        status: meter.status,
        percent: meter.percent,
        requests: meter.requests,
        limit: meter.limit,
        totalTokens: meter.totalTokens,
        source: meter.source,
        detail: file.error ? `${detail}\n${configErrorDetail(this.configPath, file.error)}` : detail,
        updatedAt: now,
        refreshMs,
        configuredLimit: config.dailyLimit,
        notices,
      }
    } catch (error) {
      return {
        ok: false,
        label: "Free usage: unavailable",
        status: "error",
        percent: 0,
        requests: 0,
        limit: config.dailyLimit,
        totalTokens: 0,
        source: "configured",
        detail: [
          "Could not read usage from the OpenCode database.",
          `Path: ${this.dbPath}`,
          error instanceof Error ? error.message : String(error),
        ].join("\n"),
        updatedAt: now,
        refreshMs,
        configuredLimit: config.dailyLimit,
        notices: [],
      }
    }
  }
}
