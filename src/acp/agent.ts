import type { LanguageModelV3FunctionTool, LanguageModelV3Prompt } from "@ai-sdk/provider"
import type { EffortLevel } from "./constants.ts"

export type NativeStatus = "running" | "completed" | "failed"

/** A call to one of the agent's own tools, as reported over ACP. */
export interface NativeToolUpdate {
  readonly id: string
  readonly name: string
  readonly input: Record<string, unknown>
  readonly status: NativeStatus
  readonly output: string
}

/** Files the agent loads for one worker, such as instructions and permission hooks. */
export interface AgentWorkspace {
  readonly dir: string
  setInstructions(instructions: ReadonlyArray<{ readonly path: string; readonly text: string }>): void
  remove(): void
}

/** Everything that differs from one ACP agent to another. */
export interface AcpAgent {
  /** The command's short name, used in messages. */
  readonly name: string
  readonly providerID: string
  readonly clientInfo: { readonly name: string; readonly title: string; readonly version: string }
  /** Sent as `_meta` when a session is opened. */
  readonly sessionMeta?: Record<string, unknown>
  /** Put before the agent's "authentication required" errors. */
  readonly signInHint: string
  readonly notFoundMessage: string
  /** Largest first prompt, in bytes, that the agent does not truncate. */
  readonly promptLimitBytes: number
  /** Own tools that change files, which must have been checked before they finish. */
  readonly editTools: ReadonlySet<string>
  /** Own tools that OpenCode's tool calls from the same round wait for. */
  readonly stepHoldingTools: ReadonlySet<string>
  /** Own tools that are not shown in OpenCode. */
  readonly hiddenTools: ReadonlySet<string>

  command(): string | undefined
  args(workspaceDir: string): string[]
  env(): NodeJS.ProcessEnv
  resolveModel(modelId: string, effort: EffortLevel | undefined): { readonly agentModelId: string; readonly effort: EffortLevel }
  createWorkspace(endpoint: { readonly url: string; readonly token: string }): AgentWorkspace
  /** The part of a `usage_update` that holds the turn's token counts. */
  turnUsage(update: Record<string, unknown>): Record<string, unknown> | undefined
  /** OpenCode's tools that the agent should be offered. */
  offeredTools(tools: readonly LanguageModelV3FunctionTool[], prompt: LanguageModelV3Prompt): LanguageModelV3FunctionTool[]
  /** Whether a call goes to OpenCode's own MCP server, where OpenCode runs and checks the tool itself. */
  isBridgeTool(name: string | undefined, args: Record<string, unknown>): boolean
  parseToolUpdate(update: Record<string, unknown>): NativeToolUpdate | undefined
  displayTool(name: string, args: Record<string, unknown>): { readonly toolName: string; readonly input: Record<string, unknown> }
  /** Instruction files from OpenCode's system prompt that the agent would not load itself. */
  instructions(prompt: LanguageModelV3Prompt, cwd: string): Array<{ readonly path: string; readonly text: string }>
  /** Undoes any relabelling of attachment types done on the OpenCode side. */
  mediaType(mediaType: string): string
}
