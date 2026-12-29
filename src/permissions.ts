import { existsSync, readFileSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"
import type { Plugin } from "@opencode/plugin"

export interface ToolCheck {
  readonly sessionID: string
  readonly callId: string
  readonly name: string
  readonly args: Record<string, unknown>
  readonly signal: AbortSignal
}

export type Verdict =
  | { readonly decision: "allow" }
  /** `stop` means the user declined the call, which ends the reply as it does for OpenCode's own tools. */
  | { readonly decision: "deny"; readonly reason: string; readonly stop?: boolean }

export type Authorize = (check: ToolCheck) => Promise<Verdict>

export interface PermissionQuestion {
  readonly action: string
  readonly resources: string[]
  readonly save?: string[]
  readonly metadata?: Record<string, unknown>
}

/** Resolves symlinks for paths that may not exist yet, so a link cannot hide where a file really is. */
function realPath(path: string): string {
  if (existsSync(path)) return realpathSync(path)
  const parent = dirname(path)
  return parent === path ? path : join(realPath(parent), basename(path))
}

function isInside(parent: string, path: string): boolean {
  const rel = relative(parent, path)
  return rel === "" || (!isAbsolute(rel) && rel.split(/[\\/]/)[0] !== "..")
}

const slashes = (path: string) => path.replaceAll("\\", "/")

/** Splits a command line at `&&`, `||`, `;`, `|`, `&` and newlines outside quotes. */
export function splitCommands(line: string): string[] {
  const parts: string[] = []
  let current = ""
  let quote = ""
  for (let i = 0; i < line.length; i++) {
    const char = line[i]!
    if (char === "\\" && quote !== "'") {
      current += char + (line[++i] ?? "")
      continue
    }
    if (quote) {
      if (char === quote) quote = ""
    } else if (char === "'" || char === '"') {
      quote = char
    } else if (/[;|\n]/.test(char) || (char === "&" && line[i + 1] !== ">" && !/[<>]$/.test(current))) {
      parts.push(current)
      current = ""
      continue
    }
    current += char
  }
  return [...parts, current].map((part) => part.trim()).filter(Boolean)
}

/** What to ask OpenCode before `agy` runs one of its own tools. An empty list means nothing to ask. */
export function questionsFor(
  name: string,
  args: Record<string, unknown>,
  cwd: string,
  home: string = homedir(),
): PermissionQuestion[] {
  switch (name) {
    case "read_file":
    case "write_file":
    case "edit_file": {
      const raw = typeof args.Path === "string" ? args.Path : ""
      if (!raw) return [{ action: name === "read_file" ? "read" : "edit", resources: ["*"] }]
      const root = realPath(resolve(cwd))
      const path = realPath(resolve(cwd, raw.replace(/^file:\/\//, "")))
      // `agy` keeps its plans, command logs and similar working files here.
      if (isInside(realPath(join(home, ".gemini", "antigravity-cli", "brain")), path)) return []
      const inside = isInside(root, path)
      const resource = inside ? slashes(relative(root, path)) || "." : slashes(path)
      const folder = slashes(join(dirname(path), "*"))
      const outside = inside ? [] : [{ action: "external_directory", resources: [folder], save: [folder] }]
      if (name === "read_file") return [...outside, { action: "read", resources: [resource], save: ["*"] }]
      return [
        ...outside,
        { action: "edit", resources: [resource], save: ["*"], metadata: { files: [previewEdit(name, args, path, resource)] } },
      ]
    }
    case "run_command": {
      const command = typeof args.CommandLine === "string" ? args.CommandLine : ""
      const parts = splitCommands(command)
      return [
        {
          action: "shell",
          // The whole line is checked too, for rules that name one and for anything the split misses.
          resources: [...new Set([...parts, command])],
          save: parts.map((part) => `${part.split(/\s+/)[0]} *`),
          metadata: { command },
        },
      ]
    }
    case "search_web":
      return [{ action: "websearch", resources: [String(args.query ?? "*")], save: ["*"] }]
    case "invoke_subagent":
    case "swarm":
    case "run_workflow":
      return [{ action: "subagent", resources: ["*"], save: ["*"] }]
    case "call_mcp_tool":
      return [{ action: `${args.ServerName}_${args.ToolName}`, resources: ["*"], save: ["*"] }]
    default:
      // MCP servers from the project's own `agy` settings. The rest (plans, task control)
      // touches nothing by itself. The tools a subagent uses are checked one by one.
      return name.startsWith("mcp_") ? [{ action: name.slice(4), resources: ["*"], save: ["*"] }] : []
  }
}

function previewEdit(name: string, args: Record<string, unknown>, path: string, resource: string) {
  const before = name === "edit_file" ? String(args.Target ?? "") : readOrEmpty(path)
  const after = String((name === "edit_file" ? args.Replacement : args.Content) ?? "")
  const lines = (text: string, sign: string) => (text ? text.split("\n").map((line) => sign + line) : [])
  const [removed, added] = [lines(before, "-"), lines(after, "+")]
  const patch = [
    `--- ${resource}`,
    `+++ ${resource}`,
    `@@ -1,${removed.length} +1,${added.length} @@`,
    ...removed,
    ...added,
  ].join("\n")
  return { file: resource, patch, additions: added.length, deletions: removed.length, status: before ? "modified" : "added" }
}

function readOrEmpty(path: string): string {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return ""
  }
}

/** Checks `agy`'s tool calls against OpenCode's permission rules, asking the user where they say so. */
export function createAuthorizer(ctx: Plugin.Context): Authorize {
  return async ({ sessionID, callId, name, args, signal }) => {
    // A question nobody can answer any more must not stay on screen.
    const withdraw = async () => {
      const pending = await ctx.permission.list({ sessionID })
      for (const request of pending) {
        if (request.metadata?.agyCall === callId) {
          await ctx.permission.reply({ sessionID, requestID: request.id, decision: "reject" })
        }
      }
    }
    const onAbort = () => void withdraw().catch(() => {})
    signal.addEventListener("abort", onAbort, { once: true })
    try {
      for (const question of questionsFor(name, args, ctx.location.directory)) {
        if (signal.aborted) return { decision: "deny", reason: "Stopped by the user.", stop: true }
        await ctx.permission.assert({ ...question, sessionID, metadata: { ...question.metadata, agyCall: callId } })
      }
      return { decision: "allow" }
    } catch (error) {
      return toRefusal(error)
    } finally {
      signal.removeEventListener("abort", onAbort)
    }
  }
}

function toRefusal(error: unknown): Verdict {
  // A deny rule, or a rejection with feedback, arrives as a Tool.Error with the reason to pass on.
  const tag = (error as { _tag?: unknown } | undefined)?._tag
  const message = error instanceof Error ? error.message : ""
  if (tag === "Tool.Error" || tag === "ToolError") {
    const isRule = !message || message.startsWith("Permission denied")
    return {
      decision: "deny",
      reason: isRule ? `${message || "Permission denied"}. OpenCode's rules forbid this; do not try another way.` : message,
    }
  }
  return { decision: "deny", reason: "The user declined this tool call.", stop: true }
}
