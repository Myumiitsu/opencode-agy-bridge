import type { LanguageModelV3FunctionTool } from "@ai-sdk/provider"
import { MCP_SERVER_NAME } from "../constants.ts"

/** OpenCode tools that `agy` has its own version of. Everything else is offered to it over MCP. */
const REPLACED_BY_AGY = new Set(["read", "write", "edit", "patch", "apply_patch", "websearch"])

/** `agy`'s own tools that change files, which OpenCode must have checked before they finish. */
export const EDIT_TOOLS: ReadonlySet<string> = new Set(["write_file", "edit_file"])

export type NativeStatus = "running" | "completed" | "failed"

export interface NativeToolUpdate {
  readonly id: string
  readonly name: string
  readonly input: Record<string, unknown>
  readonly status: NativeStatus
  readonly output: string
}

export function toolsForAgy(tools: readonly LanguageModelV3FunctionTool[]): LanguageModelV3FunctionTool[] {
  return tools.filter((tool) => !REPLACED_BY_AGY.has(tool.name))
}

/** Whether a call goes to OpenCode's own MCP server, where OpenCode runs and checks the tool itself. */
export function isOpenCodeTool(name: string | undefined, args: Record<string, unknown>): boolean {
  if (name?.startsWith(`mcp_${MCP_SERVER_NAME}_`)) return true
  const server = args.ServerName ?? args.serverName
  return (name === undefined || name === "call_mcp_tool") && server === MCP_SERVER_NAME
}

const str = (value: unknown): string => (typeof value === "string" ? value : "")

/** The replacements an `edit_file` call asks for: one, or several in `Edits`. */
export function editsOf(args: Record<string, unknown>): Array<{ readonly target: string; readonly replacement: string }> {
  const list = Array.isArray(args.Edits) && args.Edits.length > 0 ? args.Edits : [args]
  return list.map((item: { Target?: unknown; Replacement?: unknown } | null) => ({
    target: str(item?.Target),
    replacement: str(item?.Replacement),
  }))
}

/** Gives `agy`'s common tools the names and fields OpenCode's interface knows how to draw. */
export function toOpenCodeDisplay(
  name: string,
  args: Record<string, unknown>,
): { readonly toolName: string; readonly input: Record<string, unknown> } {
  switch (name) {
    case "read_file": {
      const start = typeof args.StartLine === "number" ? args.StartLine : undefined
      const end = typeof args.EndLine === "number" ? args.EndLine : undefined
      return {
        toolName: "read",
        input: {
          path: str(args.Path),
          ...(start === undefined ? {} : { offset: start }),
          ...(end === undefined ? {} : { limit: end - (start ?? 1) + 1 }),
        },
      }
    }
    case "write_file":
      // An append is drawn as an edit that only adds, not as the whole file's new content.
      return args.Append === true
        ? { toolName: "edit", input: { path: str(args.Path), oldString: "", newString: str(args.Content) } }
        : { toolName: "write", input: { path: str(args.Path), content: str(args.Content) } }
    case "edit_file": {
      const edits = editsOf(args)
      return {
        toolName: "edit",
        input: {
          path: str(args.Path),
          oldString: edits.map((edit) => edit.target).join("\n…\n"),
          newString: edits.map((edit) => edit.replacement).join("\n…\n"),
        },
      }
    }
    case "run_command":
      return { toolName: "shell", input: { command: str(args.CommandLine) } }
    case "search_web":
      return { toolName: "websearch", input: { query: str(args.query) } }
    default:
      return { toolName: name, input: args }
  }
}

/** Reads a `tool_call` or `tool_call_update` for one of `agy`'s own tools. */
export function parseNativeToolUpdate(update: Record<string, unknown>): NativeToolUpdate | undefined {
  const { toolCallId: id, name } = update
  if (typeof id !== "string" || typeof name !== "string") return undefined
  const input = (update.rawInput ?? update.args ?? {}) as Record<string, unknown>
  if (isOpenCodeTool(name, input)) return undefined
  const status = update.status === "completed" || update.status === "failed" ? update.status : "running"
  return { id, name, input, status, output: status === "running" ? "" : renderOutput(update) }
}

function renderOutput(update: Record<string, unknown>): string {
  const raw = update.rawOutput
  if (typeof raw === "string") return raw
  const output = (raw as { output?: unknown } | undefined)?.output
  if (typeof output === "string") return output
  const texts = (Array.isArray(update.content) ? update.content : [])
    .map((item: { type?: string; path?: string; content?: { text?: string } }) =>
      item.type === "diff" ? `Updated ${item.path}` : (item.content?.text ?? ""))
    .filter(Boolean)
  if (texts.length > 0) return texts.join("\n")
  return raw && Object.keys(raw).length > 0 ? JSON.stringify(raw) : "Done"
}
