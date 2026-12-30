import type { AcpOptions } from "./acp/constants.ts"

export const PLUGIN_ID = "opencode-antigravity-cli-acp"
export const PROVIDER_ID = "agy-bridge"
export const PROVIDER_NAME = "AGY Bridge"
export const PROVIDER_PACKAGE = "opencode-antigravity-cli-acp"
export const METHOD_ID = "agy-login"
export const CATALOG_KEY = "catalog"

export {
  AGENT_HEADER,
  EFFORT_ORDER,
  MCP_SERVER_NAME,
  REQUEST_KIND_HEADER,
  SESSION_ID_HEADER,
  type EffortLevel,
} from "./acp/constants.ts"

export interface AgyPluginOptions extends AcpOptions {
  /** Optional explicit path to the local `agy` CLI binary. */
  readonly agyPath?: string
  /** Optional custom HOME directory for `agy` (defaults to process.env.HOME). */
  readonly agyHome?: string
  /** Run `agy acp` with `--sandbox` (defaults to false: it makes ordinary commands fail and ask twice). */
  readonly sandbox?: boolean
  /** Run `agy acp` with `--disable-telemetry` (defaults to false: your own `agy` setting applies). */
  readonly disableTelemetry?: boolean
  /** Optional extra CLI flags appended to `agy acp`. */
  readonly extraArgs?: readonly string[]
}

export function readPluginOptions(raw: Record<string, unknown> | undefined): AgyPluginOptions {
  if (!raw || typeof raw !== "object") return {}
  return {
    agyPath: typeof raw.agyPath === "string" && raw.agyPath.trim() ? raw.agyPath.trim() : undefined,
    agyHome: typeof raw.agyHome === "string" && raw.agyHome.trim() ? raw.agyHome.trim() : undefined,
    sandbox: raw.sandbox === true,
    disableTelemetry: raw.disableTelemetry === true,
    extraArgs: Array.isArray(raw.extraArgs)
      ? raw.extraArgs.filter((item): item is string => typeof item === "string" && item.length > 0)
      : undefined,
    idleTimeoutMs: typeof raw.idleTimeoutMs === "number" && raw.idleTimeoutMs > 0 ? raw.idleTimeoutMs : undefined,
    startTimeoutMs: typeof raw.startTimeoutMs === "number" && raw.startTimeoutMs > 0 ? raw.startTimeoutMs : undefined,
  }
}
