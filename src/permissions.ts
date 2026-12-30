import { existsSync, readFileSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"
import type { Plugin } from "@opencode/plugin"
import { buildAgyEnv } from "./agy/binary.ts"
import { editsOf } from "./agy/native-tools.ts"
import { PLUGIN_ID, type AgyPluginOptions } from "./constants.ts"

export interface ToolCheck {
  readonly sessionID: string
  readonly callId: string
  readonly name: string
  readonly args: Record<string, unknown>
  readonly signal: AbortSignal
  /** The `agy` conversations making the call, whose working folders are its own. */
  readonly conversations?: readonly string[]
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
export function realPath(path: string): string {
  if (existsSync(path)) return realpathSync(path)
  const parent = dirname(path)
  return parent === path ? path : join(realPath(parent), basename(path))
}

function isInside(parent: string, path: string): boolean {
  const rel = relative(parent, path)
  return rel === "" || (!isAbsolute(rel) && rel.split(/[\\/]/)[0] !== "..")
}

const slashes = (path: string) => path.replaceAll("\\", "/")

/** Words that introduce a command without being one. */
const SHELL_KEYWORDS = /^(?:(?:\{|\}|!|then|do|else|elif|if|while|until|time|fi|done|esac)(?:\s+|$))+/
/** Leading `NAME=value` words, which set the environment of the command that follows. */
const ASSIGNMENTS =
  /^(?:[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=(?:'[^']*'|"(?:\\.|[^"\\])*"|\$\((?:[^()]|\([^()]*\))*\)|`[^`]*`|\\.|[^\s'"`\\()])*(?:\s+|$))+/
/** A command name that can safely stand for "this program with any arguments". */
const PLAIN_WORD = /^[\w./~+:@-]+$/

/**
 * Lists the commands in a command line: those joined by `&&`, `||`, `;`, `|`, `&` and newlines, and
 * those inside `$(...)`, backticks and `(...)`.
 */
export function splitCommands(line: string): string[] {
  const parts: string[] = []
  scanCommands(line, 0, "", parts)
  return parts
}

/** Reads from `start` to the unmatched `close` and returns its position. */
function scanCommands(line: string, start: number, close: string, parts: string[], arithmetic = false): number {
  let current = ""
  let quote = ""
  const push = () => {
    const part = current.trim().replace(SHELL_KEYWORDS, "")
    if (part && !arithmetic) parts.push(part)
    current = ""
  }
  /** Reads a nested list and keeps its text in the command around it. */
  const nested = (from: number, length: number, end: string, isArithmetic = false) => {
    let stop = scanCommands(line, from + length, end, parts, isArithmetic)
    if (isArithmetic && line[stop + 1] === ")") stop++
    current += line.slice(from, stop + 1)
    return stop
  }
  let i = start
  for (; i < line.length; i++) {
    const char = line[i]!
    if (char === "\\" && quote !== "'") {
      current += char + (line[++i] ?? "")
      continue
    }
    // Substitutions run inside double quotes too.
    if (quote !== "'") {
      if (char === "$" && line[i + 1] === "(") {
        i = line[i + 2] === "(" ? nested(i, 3, ")", true) : nested(i, 2, ")")
        continue
      }
      if (char === "`") {
        if (close === "`" && !quote) break
        i = nested(i, 1, "`")
        continue
      }
    }
    if (quote) {
      if (char === quote) quote = ""
    } else if (char === "'" || char === '"') {
      quote = char
    } else if (char === close) {
      break
    } else if (char === "(") {
      // A subshell of its own is only its contents; `<(...)` and the like belong to their command.
      if (current.trim()) i = nested(i, 1, ")", arithmetic)
      else i = scanCommands(line, i + 1, ")", parts, arithmetic)
      continue
    } else if (/[;|\n)]/.test(char) || (char === "&" && line[i + 1] !== ">" && !/[<>]$/.test(current))) {
      push()
      continue
    }
    current += char
  }
  push()
  return i
}

/** The permission question for a command line. */
function shellQuestion(command: string): PermissionQuestion {
  const parts = splitCommands(command)
  const bare = parts.map((part) => part.replace(ASSIGNMENTS, ""))
  const save = parts.flatMap((part, i) => {
    const word = bare[i]!.split(/\s+/)[0]!
    // Anything that runs something else, or is no plain command, is only remembered exactly as written.
    if (!PLAIN_WORD.test(word) || /[`()]/.test(part)) return [part]
    return bare[i] === part ? [`${word} *`] : [part, `${word} *`]
  })
  const covered = save.some((rule) =>
    rule.endsWith(" *") ? command === rule.slice(0, -2) || command.startsWith(rule.slice(0, -1)) : rule === command,
  )
  return {
    action: "shell",
    // The whole line is checked too, for rules that name one and for anything the split misses.
    resources: [...new Set([...parts, ...bare, command].filter(Boolean))],
    save: [...new Set(covered ? save : [...save, command])],
    metadata: { command },
  }
}

/** Tools that only plan, talk between agents or look after tasks. What their subagents do is checked call by call. */
const UNCHECKED_TOOLS: ReadonlySet<string> = new Set([
  "update_steps", "ask_question", "ask_permission", "list_permissions", "define_subagent", "manage_subagents",
  "send_message", "manage_inbox", "post_message", "read_board", "swarm_wait", "submit_verdict",
  "search_transcript", "list_resources",
])
/** Search and listing tools that some `agy` agents have. They are checked as reads of where they look. */
const SEARCH_TOOLS: ReadonlySet<string> = new Set(["list_dir", "list_directory", "grep_search", "search_files", "find_by_name"])
const CHECKED_TOOLS: ReadonlySet<string> = new Set([
  "read_file", "write_file", "edit_file", "run_command", "search_web", "invoke_subagent", "swarm", "run_workflow",
  "call_mcp_tool", "manage_task", "schedule", "read_resource", "generate_image", "read_url", "read_url_content",
])

/** Whether the plugin knows what a tool does. Anything else is refused rather than run unchecked. */
export function isKnownTool(name: string): boolean {
  return (
    CHECKED_TOOLS.has(name) || UNCHECKED_TOOLS.has(name) || SEARCH_TOOLS.has(name) ||
    name.startsWith("mcp_") || name.startsWith("browser_")
  )
}

const text = (value: unknown) => (typeof value === "string" ? value : "")

/** What to ask OpenCode before `agy` runs one of its own tools. An empty list means nothing to ask. */
export function questionsFor(
  name: string,
  args: Record<string, unknown>,
  cwd: string,
  home: string = homedir(),
  conversations: readonly string[] = [],
): PermissionQuestion[] {
  switch (name) {
    case "read_file":
    case "write_file":
    case "edit_file": {
      const raw = typeof args.Path === "string" ? args.Path : ""
      if (!raw) return [{ action: name === "read_file" ? "read" : "edit", resources: ["*"] }]
      const root = realPath(resolve(cwd))
      const path = realPath(resolve(cwd, raw.replace(/^file:\/\//, "")))
      // `agy` keeps its plans, command logs and similar working files here. It may read any of them,
      // but only writes unasked in the folders of the conversation making the call.
      const brain = realPath(join(home, ".gemini", "antigravity-cli", "brain"))
      const own =
        name === "read_file" ? [brain] : conversations.filter((id) => /^[\w-]+$/.test(id)).map((id) => join(brain, id))
      if (own.some((folder) => isInside(folder, path))) return []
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
    case "run_command":
      return [shellQuestion(typeof args.CommandLine === "string" ? args.CommandLine : "")]
    case "search_web":
      return [{ action: "websearch", resources: [String(args.query ?? "*")], save: ["*"] }]
    case "invoke_subagent":
    case "swarm":
      return [{ action: "subagent", resources: ["*"], save: ["*"] }]
    case "run_workflow": {
      // A workflow is a Python script, so it needs what a command needs. Only that exact script is remembered.
      const script = `run_workflow ${JSON.stringify(args)}`
      return [
        { action: "subagent", resources: ["*"], save: ["*"] },
        { action: "shell", resources: [script], save: [script], metadata: { command: script } },
      ]
    }
    case "manage_task": {
      if (["list", "status", "kill"].includes(text(args.Action))) return []
      // Input is typed into a running program, which may be a shell.
      const input = text(args.Input) || `manage_task ${text(args.Action)}`
      return [{ ...shellQuestion(input), save: [input] }]
    }
    case "schedule": {
      const when = args.CronExpression ? `cron ${args.CronExpression}` : `timer ${args.DurationSeconds ?? ""}s`
      return [{ action: "schedule", resources: [when], save: ["*"], metadata: { prompt: text(args.Prompt) } }]
    }
    case "read_resource":
      return [{ action: `${args.ServerName}_read_resource`, resources: [text(args.Uri) || "*"], save: ["*"] }]
    case "read_url":
    case "read_url_content":
      return [{ action: "webfetch", resources: [text(args.Url) || "*"], save: ["*"] }]
    case "generate_image": {
      const images = Array.isArray(args.ImagePaths) ? args.ImagePaths : []
      return [
        ...images.flatMap((Path) => questionsFor("read_file", { Path }, cwd, home, conversations)),
        { action: "generate_image", resources: [text(args.ImageName) || "*"], save: ["*"] },
      ]
    }
    case "call_mcp_tool":
      return [{ action: `${args.ServerName}_${args.ToolName}`, resources: ["*"], save: ["*"] }]
    default:
      if (SEARCH_TOOLS.has(name)) {
        const Path = text(args.Path ?? args.DirectoryPath ?? args.SearchPath ?? args.SearchDirectory) || cwd
        return questionsFor("read_file", { Path }, cwd, home, conversations)
      }
      if (name.startsWith("browser_")) return [{ action: "browser", resources: [text(args.Url) || "*"], save: ["*"] }]
      // MCP servers from the project's own `agy` settings.
      return name.startsWith("mcp_") ? [{ action: name.slice(4), resources: ["*"], save: ["*"] }] : []
  }
}

function previewEdit(name: string, args: Record<string, unknown>, path: string, resource: string) {
  const current = readOrEmpty(path)
  const lines = (text: string, sign: string) => (text ? text.split("\n").map((line) => sign + line) : [])
  const added = (text: string) => lines(text.replace(/\n$/, ""), "+")
  let hunks: Array<{ start: number; removed: string[]; added: string[] }>
  if (name === "edit_file") {
    hunks = editsOf(args)
      .map(({ target, replacement }) => {
        const at = target ? current.indexOf(target) : -1
        const start = at < 0 ? 1 : current.slice(0, at).split("\n").length
        return { start, removed: lines(target, "-"), added: lines(replacement, "+") }
      })
      .sort((a, b) => a.start - b.start)
  } else if (args.Append === true) {
    const count = current ? current.replace(/\n$/, "").split("\n").length : 0
    hunks = [{ start: count + 1, removed: [], added: added(String(args.Content ?? "")) }]
  } else {
    hunks = [{ start: 1, removed: lines(current, "-"), added: lines(String(args.Content ?? ""), "+") }]
  }
  let shift = 0
  const body = hunks.flatMap((hunk) => {
    const [before, after] = [hunk.removed.length, hunk.added.length]
    const header = `@@ -${before ? hunk.start : hunk.start - 1},${before} +${hunk.start + shift},${after} @@`
    shift += after - before
    return [header, ...hunk.removed, ...hunk.added]
  })
  return {
    file: resource,
    patch: [`--- ${resource}`, `+++ ${resource}`, ...body].join("\n"),
    additions: hunks.reduce((sum, hunk) => sum + hunk.added.length, 0),
    deletions: hunks.reduce((sum, hunk) => sum + hunk.removed.length, 0),
    status: current ? "modified" : "added",
  }
}

function readOrEmpty(path: string): string {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return ""
  }
}

/** Checks `agy`'s tool calls against OpenCode's permission rules, asking the user where they say so. */
export function createAuthorizer(ctx: Plugin.Context, options: AgyPluginOptions = {}): Authorize {
  const home = buildAgyEnv(options).HOME ?? homedir()
  return async ({ sessionID, callId, name, args, signal, conversations }) => {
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
    if (!isKnownTool(name)) {
      console.warn(`[${PLUGIN_ID}] refused an agy tool it does not know: ${name}`)
      return { decision: "deny", reason: `The plugin does not know the tool "${name}", so it was not run. Use another tool.` }
    }
    signal.addEventListener("abort", onAbort, { once: true })
    try {
      for (const question of questionsFor(name, args, ctx.location.directory, home, conversations)) {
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

/** How `permission.assert` rejects when the user says no without feedback (seen on OpenCode 2.7.0). */
const isDecline = (error: unknown) => (error as { _tag?: unknown } | undefined)?._tag === "Permission.DeclinedError"

export function toRefusal(error: unknown): Verdict {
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
  if (isDecline(error)) return { decision: "deny", reason: "The user declined this tool call.", stop: true }
  // Something broke. Refuse and end the reply all the same, but do not blame the user.
  console.warn(`[${PLUGIN_ID}] permission check failed:`, error)
  return {
    decision: "deny",
    reason: `OpenCode could not check this tool call: ${message || String(tag ?? error)}`,
    stop: true,
  }
}
