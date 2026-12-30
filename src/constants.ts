export const PLUGIN_ID = "opencode-antigravity-cli-acp"
export const PROVIDER_ID = "agy-bridge"
export const PROVIDER_NAME = "AGY Bridge"
export const PROVIDER_PACKAGE = "opencode-antigravity-cli-acp"
export const METHOD_ID = "agy-login"
export const CATALOG_KEY = "catalog"

export const REQUEST_KIND_HEADER = "x-agy-request-kind"
export const SESSION_ID_HEADER = "x-agy-session-id"
export const AGENT_HEADER = "x-agy-agent"
export const MCP_SERVER_NAME = "opencode"

export const EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"] as const
export type EffortLevel = (typeof EFFORT_ORDER)[number]

export interface AgyPluginOptions {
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
  /** Idle timeout in ms before retiring an inactive `agy acp` session worker (default: 10 min). */
  readonly idleTimeoutMs?: number
  /** Time allowed for `agy acp` to start a session before the request fails (default: 60 s). */
  readonly startTimeoutMs?: number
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
