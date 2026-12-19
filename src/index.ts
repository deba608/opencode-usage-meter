import { Plugin } from "@opencode/plugin"

/**
 * Server part of the usage meter.
 *
 * All accounting and UI work happens in the TUI part (`./tui`), which reads
 * the local OpenCode database directly. This part exists only so the package
 * loads as a full plugin whose TUI part the CLI picks up automatically.
 */
export default Plugin.define({
  id: "usage-meter",
  setup() {},
})
