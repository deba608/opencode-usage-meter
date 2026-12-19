import { Rpc } from "@opencode/plugin"

const EMPTY_INPUT = { type: "object" as const, additionalProperties: false as const }

const NOTICE_SCHEMA = {
  type: "object" as const,
  properties: {
    id: { type: "string" as const },
    title: { type: "string" as const },
    message: { type: "string" as const },
    variant: { type: "string" as const, enum: ["info", "warning", "error"] },
    duration: { type: "number" as const },
  },
  required: ["id", "title", "message", "variant", "duration"] as const,
  additionalProperties: false as const,
}

const SNAPSHOT_SCHEMA = {
  type: "object" as const,
  properties: {
    ok: { type: "boolean" as const },
    label: { type: "string" as const },
    status: { type: "string" as const, enum: ["ok", "warn", "critical", "limited", "error"] },
    percent: { type: "number" as const },
    requests: { type: "number" as const },
    limit: { type: "number" as const },
    totalTokens: { type: "number" as const },
    source: { type: "string" as const, enum: ["configured", "learned"] },
    detail: { type: "string" as const },
    updatedAt: { type: "number" as const },
    refreshMs: { type: "number" as const },
    configuredLimit: { type: "number" as const },
    notices: { type: "array" as const, items: NOTICE_SCHEMA },
  },
  required: [
    "ok",
    "label",
    "status",
    "percent",
    "requests",
    "limit",
    "totalTokens",
    "source",
    "detail",
    "updatedAt",
    "refreshMs",
    "configuredLimit",
    "notices",
  ] as const,
  additionalProperties: false as const,
}

/**
 * Server RPC contract for the desktop GUI part.
 *
 * `snapshot` reads the usage database and returns the current meter plus
 * toast notices, repeated under the same id for a few polls so that every window
 * shows each one once; `forgetLearned` drops the learned cap and returns a snapshot.
 */
export const UsageMeterRpc = Rpc.define({
  id: "usage-meter",
  methods: {
    snapshot: { input: EMPTY_INPUT, output: SNAPSHOT_SCHEMA },
    forgetLearned: { input: EMPTY_INPUT, output: SNAPSHOT_SCHEMA },
  },
  events: {},
})
