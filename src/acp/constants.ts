export const MCP_SERVER_NAME = "opencode"

export const REQUEST_KIND_HEADER = "x-acp-request-kind"
export const SESSION_ID_HEADER = "x-acp-session-id"
export const AGENT_HEADER = "x-acp-agent"

export const EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"] as const
export type EffortLevel = (typeof EFFORT_ORDER)[number]

export interface AcpOptions {
  /** Idle timeout in ms before retiring an inactive session worker (default: 10 min). */
  readonly idleTimeoutMs?: number
  /** Time allowed for the agent to start a session before the request fails (default: 60 s). */
  readonly startTimeoutMs?: number
}
