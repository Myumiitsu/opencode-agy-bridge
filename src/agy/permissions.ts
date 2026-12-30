import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, relative, resolve } from "node:path"
import type { Plugin } from "@opencode/plugin"
import {
  createAcpAuthorizer,
  isInside,
  realPath,
  shellQuestion,
  slashes,
  type Authorize,
  type PermissionQuestion,
} from "../acp/permissions.ts"
import { PLUGIN_ID, type AgyPluginOptions } from "../constants.ts"
import { buildAgyEnv } from "./binary.ts"
import { editsOf } from "./native-tools.ts"

export { splitCommands, toRefusal, type ToolCheck } from "../acp/permissions.ts"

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

/** Checks `agy`'s tool calls against OpenCode's permission rules. */
export function createAuthorizer(ctx: Plugin.Context, options: AgyPluginOptions = {}): Authorize {
  const home = buildAgyEnv(options).HOME ?? homedir()
  return createAcpAuthorizer(ctx, {
    label: PLUGIN_ID,
    isKnownTool,
    questions: ({ name, args, conversations }, cwd) => questionsFor(name, args, cwd, home, conversations),
  })
}
