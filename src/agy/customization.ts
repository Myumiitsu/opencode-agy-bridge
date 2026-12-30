import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import type { LanguageModelV3FunctionTool, LanguageModelV3Prompt } from "@ai-sdk/provider"
import { realPath } from "../permissions.ts"

const HOOK_PATH = fileURLToPath(new URL("../../bin/agy-permission-hook.mjs", import.meta.url))
/** Permission questions wait for the user, so the hook may run for a day. */
const HOOK_TIMEOUT_SECONDS = 86_400
/** Keeps each rule file well below the size at which `agy` would shorten it. */
const MAX_RULE_CHARS = 11_000

const TOOL_NOTES = `The \`opencode\` MCP server adds the user's extra tools, such as their skills, subagents and connected services.

For a server, watcher or any other command that should keep running after your reply, use its \`shell\` tool with \`background: true\`. Commands started with \`run_command\` hold up your reply until they end.`

export function systemText(prompt: LanguageModelV3Prompt): string {
  return prompt.flatMap((msg) => (msg.role === "system" ? [msg.content] : [])).join("\n\n")
}

/** `agy` reads `AGENTS.md` and `GEMINI.md` itself, from the working folder up to the repository root. */
function isReadByAgy(path: string, cwd: string): boolean {
  if (!["AGENTS.md", "GEMINI.md"].includes(basename(path))) return false
  // Compare real folders, so that for example `/var` and `/private/var` count as one.
  const folder = realPath(dirname(path))
  let dir = realPath(resolve(cwd))
  const chain = [dir]
  while (!existsSync(join(dir, ".git"))) {
    const parent = dirname(dir)
    if (parent === dir) return folder === chain[0]
    chain.push((dir = parent))
  }
  return chain.includes(folder)
}

/** The user's instruction files that OpenCode loaded and `agy` would not find on its own. */
export function personalInstructions(
  prompt: LanguageModelV3Prompt,
  cwd: string,
): Array<{ readonly path: string; readonly text: string }> {
  const paths = [...systemText(prompt).matchAll(/^(?:Instructions from: )(.+)$/gm)].map((match) =>
    match[1]!.trim().replace(/^~(?=[\\/])/, homedir()),
  )
  return [...new Set(paths)].flatMap((path) => {
    if (isReadByAgy(path, cwd)) return []
    try {
      return [{ path, text: readFileSync(path, "utf8").trim() }]
    } catch {
      return []
    }
  })
}

/** OpenCode lists skills and Code Mode functions outside the tools that use them; put them with the tool. */
export function describeTools(
  tools: readonly LanguageModelV3FunctionTool[],
  prompt: LanguageModelV3Prompt,
): LanguageModelV3FunctionTool[] {
  const system = systemText(prompt)
  const extra: Record<string, string | undefined> = {
    skill: /<available_skills>[\s\S]*?<\/available_skills>/.exec(system)?.[0],
    execute: /^# Code Mode\n[\s\S]*?(?=\nSkills provide |\nInstructions from: |\n# |(?![\s\S]))/m.exec(system)?.[0],
  }
  return tools.map((tool) =>
    extra[tool.name] ? { ...tool, description: `${tool.description ?? ""}\n\n${extra[tool.name]}`.trim() } : tool,
  )
}

function splitRule(text: string): string[] {
  const parts: string[] = []
  let rest = text
  while (rest.length > MAX_RULE_CHARS) {
    const cut = rest.lastIndexOf("\n", MAX_RULE_CHARS)
    const end = cut > MAX_RULE_CHARS / 2 ? cut : MAX_RULE_CHARS
    parts.push(rest.slice(0, end))
    rest = rest.slice(end)
  }
  return [...parts, rest]
}

/**
 * A private folder that `agy` loads as an extra workspace folder. It holds the hook that lets OpenCode
 * check each tool call, and the user's own instructions as rules. The user's `agy` settings are untouched.
 */
export class AgyCustomization {
  readonly dir = mkdtempSync(join(tmpdir(), "opencode-agy-"))
  private written = ""

  constructor(endpoint: { readonly url: string; readonly token: string }) {
    chmodSync(this.dir, 0o700)
    mkdirSync(join(this.dir, ".agents", "rules"), { recursive: true })
    const endpointPath = join(this.dir, "endpoint.json")
    writeFileSync(endpointPath, JSON.stringify(endpoint), { mode: 0o600 })
    // Stock OpenCode is a compiled Bun executable; this makes it run the script. Node ignores it.
    const bun = process.platform === "win32" ? 'set "BUN_BE_BUN=1"&& ' : "BUN_BE_BUN=1 "
    const command = bun + [process.execPath, HOOK_PATH, endpointPath].map(quote).join(" ")
    const hook = { type: "command", command, timeout: HOOK_TIMEOUT_SECONDS }
    writeFileSync(
      join(this.dir, ".agents", "hooks.json"),
      JSON.stringify({ "opencode-permissions": { PreToolUse: [{ matcher: "*", hooks: [hook] }] } }),
    )
  }

  /** `agy` rereads rules before each turn, so changed instructions apply to the next message. */
  setInstructions(instructions: ReadonlyArray<{ readonly path: string; readonly text: string }>): void {
    const rules = [
      TOOL_NOTES,
      ...instructions.flatMap(({ path, text }) => splitRule(text).map((part) => `Instructions from: ${path}\n\n${part}`)),
    ]
    const key = JSON.stringify(rules)
    if (key === this.written) return
    const folder = join(this.dir, ".agents", "rules")
    rmSync(folder, { recursive: true, force: true })
    mkdirSync(folder)
    rules.forEach((rule, i) => {
      const name = `opencode-${String(i).padStart(2, "0")}.md`
      writeFileSync(
        join(folder, name),
        `---\ntrigger: always_on\ndescription: The user's instructions\n---\n\n${rule}\n`,
        { mode: 0o600 },
      )
    })
    this.written = key
  }

  remove(): void {
    rmSync(this.dir, { recursive: true, force: true })
  }
}

function quote(value: string): string {
  return process.platform === "win32" ? `"${value}"` : `'${value.replace(/'/g, "'\\''")}'`
}
