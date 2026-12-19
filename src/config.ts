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

export interface ConfigFile {
  readonly values: Record<string, unknown>
  /** Why an existing file was ignored; absent when it is valid or missing. */
  readonly error?: string
}

export async function readConfigFile(file: string): Promise<ConfigFile> {
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(file, "utf8"))
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { values: parsed as Record<string, unknown> }
    }
    return { values: {}, error: "The file must contain a JSON object." }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { values: {} }
    return { values: {}, error: error instanceof Error ? error.message : String(error) }
  }
}

/** Line added to the details report when the config file is ignored. */
export function configErrorDetail(file: string, error: string): string {
  return `Config ignored: ${file}\n  ${error}`
}

/** Warning shown when the config file is ignored. */
export function configErrorToast(error: string) {
  return {
    title: "Usage meter config ignored",
    message: `usage-meter.json could not be used, so defaults apply. ${error}`,
    variant: "warning" as const,
    duration: 10_000,
  }
}
