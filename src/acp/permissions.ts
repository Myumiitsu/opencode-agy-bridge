import { existsSync, realpathSync } from "node:fs"
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"
import type { Plugin } from "@opencode/plugin"

export interface ToolCheck {
  readonly sessionID: string
  readonly callId: string
  readonly name: string
  readonly args: Record<string, unknown>
  readonly signal: AbortSignal
  /** The agent's conversations making the call, whose working folders are its own. */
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

export function isInside(parent: string, path: string): boolean {
  const rel = relative(parent, path)
  return rel === "" || (!isAbsolute(rel) && rel.split(/[\\/]/)[0] !== "..")
}

export const slashes = (path: string) => path.replaceAll("\\", "/")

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
export function shellQuestion(command: string): PermissionQuestion {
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

/** How an agent's tools map onto OpenCode's permissions. */
export interface ToolPolicy {
  /** Prefix for warnings. */
  readonly label: string
  /** Anything unknown is refused rather than run unchecked. */
  isKnownTool(name: string): boolean
  /** What to ask before the call runs. An empty list means nothing to ask. */
  questions(check: ToolCheck, cwd: string): PermissionQuestion[]
}

/** Checks the agent's tool calls against OpenCode's permission rules, asking the user where they say so. */
export function createAcpAuthorizer(ctx: Plugin.Context, policy: ToolPolicy): Authorize {
  return async (check) => {
    const { sessionID, callId, name, signal } = check
    // A question nobody can answer any more must not stay on screen.
    const withdraw = async () => {
      const pending = await ctx.permission.list({ sessionID })
      for (const request of pending) {
        if (request.metadata?.acpCall === callId) {
          await ctx.permission.reply({ sessionID, requestID: request.id, decision: "reject" })
        }
      }
    }
    const onAbort = () => void withdraw().catch(() => {})
    if (!policy.isKnownTool(name)) {
      console.warn(`[${policy.label}] refused a tool it does not know: ${name}`)
      return { decision: "deny", reason: `The plugin does not know the tool "${name}", so it was not run. Use another tool.` }
    }
    signal.addEventListener("abort", onAbort, { once: true })
    try {
      for (const question of policy.questions(check, ctx.location.directory)) {
        if (signal.aborted) return { decision: "deny", reason: "Stopped by the user.", stop: true }
        await ctx.permission.assert({ ...question, sessionID, metadata: { ...question.metadata, acpCall: callId } })
      }
      return { decision: "allow" }
    } catch (error) {
      return toRefusal(error, policy.label)
    } finally {
      signal.removeEventListener("abort", onAbort)
    }
  }
}

/** How `permission.assert` rejects when the user says no without feedback (seen on OpenCode 2.7.0). */
const isDecline = (error: unknown) => (error as { _tag?: unknown } | undefined)?._tag === "Permission.DeclinedError"

export function toRefusal(error: unknown, label = "acp"): Verdict {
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
  console.warn(`[${label}] permission check failed:`, error)
  return {
    decision: "deny",
    reason: `OpenCode could not check this tool call: ${message || String(tag ?? error)}`,
    stop: true,
  }
}
