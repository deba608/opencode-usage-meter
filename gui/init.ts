import plugin from "@opencode/plugin"
import ui from "@opencode/ui"

type SnapshotStatus = "ok" | "warn" | "critical" | "limited" | "error"

interface SnapshotNotice {
  id: string
  title: string
  message: string
  variant: "info" | "warning" | "error"
  duration: number
}

interface Snapshot {
  ok: boolean
  label: string
  status: SnapshotStatus
  percent: number
  requests: number
  limit: number
  totalTokens: number
  source: "configured" | "learned"
  detail: string
  updatedAt: number
  refreshMs: number
  configuredLimit: number
  notices: SnapshotNotice[]
}

interface StripHandlers {
  details: UiHandler
  refresh: UiHandler
}

const RPC_ID = "usage-meter"
const DEFAULT_REFRESH_MS = 30_000
const MIN_REFRESH_MS = 5_000
const MAX_REFRESH_MS = 3_600_000
const REFRESH_DEBOUNCE_MS = 1_500

function clampRefreshMs(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value)
  if (!Number.isFinite(n)) return DEFAULT_REFRESH_MS
  return Math.min(MAX_REFRESH_MS, Math.max(MIN_REFRESH_MS, Math.round(n)))
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isSnapshot(value: unknown): value is Snapshot {
  if (!value || typeof value !== "object") return false
  const record = value as Record<string, unknown>
  return (
    typeof record.ok === "boolean" &&
    typeof record.label === "string" &&
    typeof record.status === "string" &&
    typeof record.detail === "string" &&
    typeof record.refreshMs === "number" &&
    Array.isArray(record.notices)
  )
}

function toneFor(status: SnapshotStatus) {
  switch (status) {
    case "warn":
      return {
        color: "status-warning" as const,
        badge: "warning" as const,
        badgeText: "Warning",
        bar: "warning" as const,
        icon: "circle-exclamation" as const,
      }
    case "critical":
      return {
        color: "status-danger" as const,
        badge: "danger" as const,
        badgeText: "Critical",
        bar: "danger" as const,
        icon: "circle-exclamation" as const,
      }
    case "limited":
      return {
        color: "status-danger" as const,
        badge: "danger" as const,
        badgeText: "Limit reached",
        bar: "danger" as const,
        icon: "circle-x" as const,
      }
    case "error":
      return {
        color: "status-danger" as const,
        badge: "danger" as const,
        badgeText: "Unavailable",
        bar: "neutral" as const,
        icon: "warning" as const,
      }
    default:
      return {
        color: "text-base" as const,
        badge: "neutral" as const,
        badgeText: "OK",
        bar: "success" as const,
        icon: "circle-check" as const,
      }
  }
}

function renderStrip(current: Snapshot | undefined, width: number, handlers: StripHandlers): UiNode {
  const compact = width > 0 && width < 640
  const frameProps = {
    direction: "row" as const,
    w: "full" as const,
    px: 12,
    py: 6,
    gap: 8,
    align: "center" as const,
    fill: "bg-weak" as const,
    border: "border-weak" as const,
    borderSides: [1, 0, 0, 0],
  }
  if (!current) {
    return ui.frame(frameProps, [
      ui.text("Free usage …", { size: 12, mono: true, color: "text-weaker" }),
      ui.spacer(),
      ui.button({ icon: "refresh", variant: "ghost", size: "small", label: "Refresh OpenCode Free usage", onPress: handlers.refresh }),
    ])
  }
  const tone = toneFor(current.status)
  // The server reports "warn" beyond a learned cap while requests still succeed.
  const pastCap = current.status === "warn" && current.source === "learned" && current.requests > current.limit
  return ui.frame(frameProps, [
    ui.icon(tone.icon, { size: 14, color: tone.color }),
    ui.text(current.label, {
      size: 12,
      mono: true,
      weight: "medium",
      color: tone.color,
      truncate: true,
      noWrap: true,
      grow: 1,
      shrink: true,
    }),
    current.status === "ok" ? null : ui.badge({ text: pastCap ? "Past usual" : tone.badgeText, variant: tone.badge }),
    compact
      ? null
      : ui.progressBar({
          // A hit limit means nothing is left, even below the estimated cap.
          value: current.status === "limited" ? 100 : Math.min(100, Math.max(0, current.percent)),
          max: 100,
          tone: tone.bar,
          height: 6,
          w: 140,
          label: "OpenCode Free daily usage",
        }),
    ui.button({ text: "Details", icon: "info", variant: "ghost", size: "small", onPress: handlers.details }),
    ui.button({
      text: compact ? undefined : "Refresh",
      icon: "refresh",
      variant: "ghost",
      size: "small",
      label: "Refresh OpenCode Free usage",
      onPress: handlers.refresh,
    }),
  ])
}

export default plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Toast = ctx.GetService("Toast")
  const Dialog = ctx.GetService("Dialog")
  const Theme = ctx.GetService("Theme")

  const changed = ctx.CreateSignal()
  let snapshot: Snapshot | undefined
  let lastRefreshMs = DEFAULT_REFRESH_MS
  let stopped = false
  const shownNotices = new Set<string>()
  let pollTimer: number | undefined
  let debounceTimer: number | undefined
  let tail: Promise<void> = Promise.resolve()

  function localErrorSnapshot(message: string): Snapshot {
    return {
      ok: false,
      label: "Free usage: unavailable",
      status: "error",
      percent: 0,
      requests: 0,
      limit: 0,
      totalTokens: 0,
      source: "configured",
      detail: `Could not reach the usage meter server RPC.\n${message}`,
      updatedAt: Date.now(),
      refreshMs: lastRefreshMs,
      configuredLimit: 0,
      notices: [],
    }
  }

  async function call(method: "snapshot" | "forgetLearned"): Promise<Snapshot> {
    if (!Server.IsLive()) return localErrorSnapshot("The OpenCode server is not connected.")
    try {
      // The server wraps an RPC result as `{ output }`.
      const res = await Server.RpcAsync<{ output?: unknown } | null>(RPC_ID, method, {})
      const output = res.json?.output
      if (res.ok && isSnapshot(output)) return output
      return localErrorSnapshot(res.error || res.text || `HTTP ${res.status}`)
    } catch (error) {
      return localErrorSnapshot(errorText(error))
    }
  }

  function showNotice(notice: SnapshotNotice): void {
    Toast.Show({
      title: notice.title,
      description: notice.message,
      variant: notice.variant === "error" ? "error" : "default",
      icon: notice.variant === "error" ? "circle-x" : notice.variant === "warning" ? "circle-exclamation" : "info",
      duration: Math.max(1, Math.round(notice.duration / 1000)),
    })
  }

  function showResultToast(snap: Snapshot): void {
    const variant = snap.status === "warn" ? "default" : snap.status === "ok" ? "success" : "error"
    const icon = snap.status === "warn" ? "circle-exclamation" : snap.status === "ok" ? "circle-check" : "circle-x"
    Toast.Show({
      title: "OpenCode Free usage",
      description: snap.ok ? snap.detail.split("\n")[0] || snap.label : snap.detail,
      variant,
      icon,
      duration: 4,
    })
  }

  function schedulePoll(ms: unknown): void {
    if (stopped) return
    lastRefreshMs = clampRefreshMs(ms)
    if (pollTimer !== undefined) clearTimeout(pollTimer)
    pollTimer = setTimeout(() => {
      pollTimer = undefined
      poll()
    }, lastRefreshMs)
  }

  /** Serialize RPC calls so a slow tick never overwrites a newer result. */
  function request(method: "snapshot" | "forgetLearned"): Promise<Snapshot | undefined> {
    const run = tail.then(async () => {
      if (stopped) return undefined
      const result = await call(method)
      // The server repeats notices for a few polls; keep only those new to this window.
      const snap = { ...result, notices: result.notices.filter((notice) => !shownNotices.has(notice.id)) }
      snapshot = snap
      for (const notice of snap.notices) {
        shownNotices.add(notice.id)
        showNotice(notice)
      }
      changed.Fire()
      return snap
    })
    tail = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  function poll(): void {
    void request("snapshot").then((snap) => {
      if (snap) schedulePoll(snap.refreshMs)
    })
  }

  function onUsageEvent(): void {
    if (stopped || debounceTimer !== undefined) return
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined
      poll()
    }, REFRESH_DEBOUNCE_MS)
  }

  function detailText(snap: Snapshot): string {
    if (snap.source !== "learned") return snap.detail
    return `${snap.detail}\n\nThe learned cap is an estimate from previous 429s; the configured limit still applies as a fallback after resetting it.`
  }

  async function openDetails(): Promise<void> {
    const snap = await request("snapshot")
    if (!snap) return
    schedulePoll(snap.refreshMs)
    await Dialog.AlertAsync({ title: "OpenCode Free usage", body: detailText(snap) })
  }

  async function manualRefresh(): Promise<void> {
    const snap = await request("snapshot")
    if (!snap) return
    schedulePoll(snap.refreshMs)
    if (snap.notices.length === 0) showResultToast(snap)
  }

  async function forgetLearned(): Promise<void> {
    const snap = await request("forgetLearned")
    if (!snap) return
    schedulePoll(snap.refreshMs)
    if (!snap.ok) showResultToast(snap)
  }

  ctx.AddSlot({
    id: "meter",
    at: "window.bottom",
    order: 50,
    render: (view, props) => {
      const current = snapshot
      const width = props.width ?? 0
      const version = `${changed.Version()}:${Theme.Current().id}:${Theme.IsDark()}:${width}:${current?.label ?? ""}:${current?.status ?? ""}:${current?.updatedAt ?? 0}`
      return view.Memo("usage-meter-strip", version, () =>
        renderStrip(current, width, {
          details: view.Handler(() => {
            void openDetails()
          }),
          refresh: view.Handler(() => {
            void manualRefresh()
          }),
        }),
      )
    },
  })

  ctx.AddCommand({
    id: "show",
    title: "Usage: show OpenCode Free usage",
    description: "Detailed breakdown of today's OpenCode Free usage",
    group: "Usage meter",
    keywords: "free limit quota tokens usage meter",
    order: 560,
    run: () => openDetails(),
  })

  ctx.AddCommand({
    id: "refresh",
    title: "Usage: refresh OpenCode Free usage",
    description: "Re-read today's OpenCode Free usage and show a summary",
    group: "Usage meter",
    order: 561,
    run: () => manualRefresh(),
  })

  ctx.AddCommand({
    id: "forget-learned",
    title: "Usage: forget learned free limit",
    description: "Clear the learned cap and use the configured daily limit",
    group: "Usage meter",
    order: 562,
    run: () => forgetLearned(),
  })

  Server.Connected.Connect(() => {
    if (!stopped) poll()
  })
  Server.OnEvent("session.execution.").Connect(onUsageEvent)
  Server.OnEvent("session.step.").Connect(onUsageEvent)
  Server.OnEvent("session.idle").Connect(onUsageEvent)

  ctx.Disposing.Connect(() => {
    stopped = true
    if (pollTimer !== undefined) {
      clearTimeout(pollTimer)
      pollTimer = undefined
    }
    if (debounceTimer !== undefined) {
      clearTimeout(debounceTimer)
      debounceTimer = undefined
    }
  })

  task.spawn(() => {
    poll()
  })
})
