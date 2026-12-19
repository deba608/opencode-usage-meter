import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

/** `~/.config/opencode/usage-meter.json` (or `$XDG_CONFIG_HOME/opencode/...`). */
export function defaultConfigPath(options: Record<string, unknown>): string {
  if (typeof options.configPath === "string" && options.configPath.length > 0) {
    return options.configPath
  }
  const xdg = process.env.XDG_CONFIG_HOME
  const base = xdg ? path.join(xdg, "opencode") : path.join(os.homedir(), ".config", "opencode")
  return path.join(base, "usage-meter.json")
}

export async function readConfigFile(file: string): Promise<Record<string, unknown>> {
  try {
    const text = await fs.readFile(file, "utf8")
    const parsed: unknown = JSON.parse(text)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // Missing or invalid config file: fall back to defaults/options.
  }
  return {}
}
