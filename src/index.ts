import { Plugin } from "@opencode/plugin"
import { UsageMeterRpc } from "./rpc.ts"
import { MeterService } from "./service.ts"

/**
 * Server part of the usage meter.
 *
 * Registers the `usage-meter` RPC used by the desktop GUI part. The terminal
 * TUI part keeps reading the database directly; hosts that only load the TUI
 * never call these methods.
 */
export default Plugin.define({
  id: "usage-meter",
  async setup(ctx) {
    const options: Record<string, unknown> = { ...(ctx.options ?? {}) }
    const service = new MeterService({
      options,
      storage: {
        get: (key) => ctx.storage.get(key),
        set: async (key, value) => {
          await ctx.storage.set(key, value as unknown as Parameters<typeof ctx.storage.set>[1])
        },
      },
    })

    const registration = await ctx.rpc.register(UsageMeterRpc, {
      snapshot: async () => service.snapshot(),
      forgetLearned: async () => service.forgetLearned(),
    })

    return () => registration.dispose()
  },
})
