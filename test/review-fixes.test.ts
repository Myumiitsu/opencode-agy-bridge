import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import type { LanguageModelV3FunctionTool, LanguageModelV3Prompt } from "@ai-sdk/provider"
import { AcpClient } from "../src/acp/client.ts"
import { mergeCatalogModels, parseAgyModelsOutput, resolveAgyModelId } from "../src/agy/catalog.ts"
import { personalInstructions } from "../src/agy/customization.ts"
import { toOpenCodeDisplay } from "../src/agy/native-tools.ts"
import { ResumeStore } from "../src/acp/resume.ts"
import { AgySessionManager, type SessionHost } from "../src/agy/sessions.ts"
import { formatPrompt, truncateMiddle } from "../src/acp/replay.ts"
import { createAgyAgent } from "../src/agy/agent.ts"
import { createAuthorizer, questionsFor, splitCommands, toRefusal, type ToolCheck } from "../src/agy/permissions.ts"
import { registerProvider } from "../src/provider.ts"

const formatPromptForAgy = (...args: Parameters<typeof formatPrompt> extends [unknown, ...infer Rest] ? Rest : never) =>
  formatPrompt(createAgyAgent({}), ...args)

const FAKE_AGY = fileURLToPath(new URL("./fixtures/fake-agy.mjs", import.meta.url))
type Message = LanguageModelV3Prompt[number]
const say = (text: string): Message => ({ role: "user", content: [{ type: "text", text }] })
const tool = (name: string): LanguageModelV3FunctionTool => ({ type: "function", name, inputSchema: { type: "object" } })

function temp<T>(body: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "agy-fix-"))
  const done = () => rmSync(dir, { recursive: true, force: true })
  const result = body(dir)
  if (result instanceof Promise) return result.finally(done) as T
  done()
  return result
}

const preview = (name: string, args: Record<string, unknown>, cwd: string) =>
  questionsFor(name, args, cwd).find((q) => q.action === "edit")!.metadata!.files as Array<{
    patch: string
    additions: number
    deletions: number
    status: string
  }>

test("an edit with several replacements shows all of them", () =>
  temp((dir) => {
    writeFileSync(join(dir, "a.txt"), "alpha\nbeta\ngamma\n")
    const args = { Path: "a.txt", Edits: [{ Target: "gamma", Replacement: "G\nH" }, { Target: "alpha", Replacement: "A" }] }
    const [file] = preview("edit_file", args, dir)
    assert.deepEqual([file!.additions, file!.deletions], [3, 2])
    assert.match(file!.patch, /@@ -1,1 \+1,1 @@\n-alpha\n\+A\n@@ -3,1 \+3,2 @@\n-gamma\n\+G\n\+H/)
    const { input } = toOpenCodeDisplay("edit_file", args)
    assert.equal(input.oldString, "gamma\n…\nalpha")
    assert.equal(input.newString, "G\nH\n…\nA")
  }))

test("an append shows only what is added", () =>
  temp((dir) => {
    writeFileSync(join(dir, "a.txt"), "one\ntwo\n")
    const args = { Path: "a.txt", Content: "three\n", Append: true }
    const [file] = preview("write_file", args, dir)
    assert.deepEqual([file!.additions, file!.deletions, file!.status], [1, 0, "modified"])
    assert.match(file!.patch, /@@ -2,0 \+3,1 @@\n\+three$/)
    assert.deepEqual(toOpenCodeDisplay("write_file", args), {
      toolName: "edit",
      input: { path: "a.txt", oldString: "", newString: "three\n" },
    })
  }))

test("commands inside substitutions and groups are checked too", () => {
  assert.deepEqual(splitCommands("echo $(rm -rf a)"), ["rm -rf a", "echo $(rm -rf a)"])
  assert.deepEqual(splitCommands('echo "x `rm a` $(cat b | wc)"'), ["rm a", "cat b", "wc", 'echo "x `rm a` $(cat b | wc)"'])
  assert.deepEqual(splitCommands("(cd a && rm b); { ls; }"), ["cd a", "rm b", "ls"])
  assert.deepEqual(splitCommands("diff <(sort a) b"), ["sort a", "diff <(sort a) b"])
  assert.deepEqual(splitCommands("echo $((1 + $(rm c)))"), ["rm c", "echo $((1 + $(rm c)))"])
  assert.deepEqual(splitCommands("echo '$(rm a)' \\$\\(x\\)"), ["echo '$(rm a)' \\$\\(x\\)"])
})

test("saved shell patterns never stand for more than a plain command", () => {
  const ask = (CommandLine: string) => questionsFor("run_command", { CommandLine }, "/w")[0]!
  assert.deepEqual(ask("echo $(rm a)").save, ["rm *", "echo $(rm a)"])
  assert.deepEqual(ask("(rm a)").save, ["rm *", "(rm a)"])
  const env = ask("FOO=bar BAZ='a b' rm x")
  assert.deepEqual(env.save, ["FOO=bar BAZ='a b' rm x", "rm *"])
  assert.ok(env.resources.includes("rm x"), "rules about rm still apply")
  assert.deepEqual(ask("X=$(date)").save, ["date *", "X=$(date)"])
  assert.deepEqual(ask("cd a && ls").save, ["cd *", "ls *"])
})

test("agy writes unasked only in its own conversation's folder", () => {
  const inBrain = (name: string, id: string) =>
    questionsFor(name, { Path: `/h/.gemini/antigravity-cli/brain/${id}/n.md`, Content: "x" }, "/w", "/h", ["mine", "..", "a/b"])
  assert.deepEqual(inBrain("write_file", "mine"), [])
  assert.deepEqual(inBrain("read_file", "other"), [])
  assert.equal(inBrain("write_file", "other")[0]!.action, "external_directory")
  assert.equal(inBrain("write_file", "a/b")[0]!.action, "external_directory")
})

test("a custom agy home is where the brain folder is looked for", async () => {
  const asked: string[] = []
  const ctx = {
    location: { directory: "/w" },
    permission: { assert: async (q: { action: string }) => void asked.push(q.action), list: async () => [], reply: async () => {} },
  }
  const check: ToolCheck = {
    sessionID: "s",
    callId: "c",
    name: "write_file",
    args: { Path: "/custom/.gemini/antigravity-cli/brain/mine/n.md" },
    conversations: ["mine"],
    signal: new AbortController().signal,
  }
  await createAuthorizer(ctx as never, { agyHome: "/custom" })(check)
  assert.deepEqual(asked, [])
})

test("an unexpected permission failure is logged, not blamed on the user", (t) => {
  const warn = t.mock.method(console, "warn", () => {})
  const verdict = toRefusal(new TypeError("boom"))
  assert.ok(verdict.decision === "deny" && verdict.stop && /could not check.*boom/.test(verdict.reason))
  assert.equal(warn.mock.callCount(), 1)
})

async function withSessions(
  host: SessionHost,
  body: (sessions: AgySessionManager, run: (text: string) => Promise<void>) => Promise<void>,
) {
  await temp(async (dir) => {
    process.env.FAKE_AGY_LOG = join(dir, "log.jsonl")
    const sessions = new AgySessionManager(dir, { agyPath: FAKE_AGY, idleTimeoutMs: 100 }, host)
    try {
      await body(sessions, (text) =>
        sessions.run({ sessionID: "s", modelId: "gemini-4-neon", prompt: [say(text)], tools: [], emit: () => {} }),
      )
    } finally {
      delete process.env.FAKE_AGY_MODEL
      await sessions.disposeAll()
    }
  })
}

const workers = (sessions: AgySessionManager) => (sessions as unknown as { workers: Map<string, unknown> }).workers.size

test("a worker whose model cannot be set is still retired when idle", () =>
  withSessions({}, async (sessions, run) => {
    process.env.FAKE_AGY_MODEL = "fail"
    await assert.rejects(run("hi"), /Unknown model/)
    await sleep(300)
    assert.equal(workers(sessions), 0)
  }))

test("a worker whose turn fails is still retired when idle", () =>
  withSessions({}, async (sessions, run) => {
    await assert.rejects(run("please reject"), /Model overloaded/)
    assert.equal(workers(sessions), 1)
    await sleep(300)
    assert.equal(workers(sessions), 0)
  }))

test("the context size agy reports is passed on with its model", async () => {
  const seen: unknown[] = []
  await withSessions({ onContextSize: (model, size) => seen.push([model, size]) }, async (_sessions, run) => {
    await run("please measure")
    assert.deepEqual(seen, [["gemini-4-neon", 200000]])
  })
})

test("a new context size is saved once, reloads the provider and survives a model refresh", async () => {
  const stored = new Map<string, unknown>([["catalog", { models: parseAgyModelsOutput("claude-x-medium\tX (Medium)") }]])
  let reloads = 0
  let models: Array<{ limit: { context: number } }> = []
  let transform: (editor: { add: (entry: { models: typeof models }) => void }) => void = () => {}
  const apply = () => transform({ add: (entry) => (models = entry.models) })
  const ctx = {
    storage: { get: async (k: string) => stored.get(k), set: async (k: string, v: unknown) => void stored.set(k, v) },
    provider: {
      transform: async (fn: typeof transform) => ((transform = fn), apply()),
      reload: async () => (reloads++, apply()),
    },
  }
  const provider = await registerProvider(ctx as never, { setCatalog: () => {} } as never)
  await Promise.all([provider.observeContextSize("claude-x", 200000), provider.observeContextSize("claude-x", 200000)])
  assert.equal(reloads, 1)
  assert.equal(models[0]!.limit.context, 200000)
  const found = parseAgyModelsOutput("claude-x-medium\tX (Medium)")
  assert.equal(mergeCatalogModels(found, (stored.get("catalog") as { models: typeof found }).models)[0]!.contextWindow, 200000)
  await provider.applyStatus({ type: "ready", binaryPath: "agy", models: found })
  assert.equal(models[0]!.limit.context, 200000)
})

test("truncation counts bytes and keeps characters whole", () => {
  const short = truncateMiddle("é€😀".repeat(500), 400)
  assert.ok(Buffer.byteLength(short) <= 400)
  assert.ok(!short.includes("\ufffd"))
})

test("a huge non-ASCII history stays within agy's prompt limit", () => {
  const prompt: LanguageModelV3Prompt = [
    say("start"),
    { role: "assistant", content: Array.from({ length: 3 }, () => ({ type: "text" as const, text: "漢😀".repeat(30_000) })) },
    say("the latest question"),
  ]
  const text = formatPromptForAgy(prompt, false).map((block) => (block.type === "text" ? block.text : "")).join("\n\n")
  assert.ok(Buffer.byteLength(text) <= 60_000, String(Buffer.byteLength(text)))
  assert.ok(text.endsWith("the latest question"))
  assert.ok(!text.includes("\ufffd"))
})

test("other model families are listed once, and complete IDs are left alone", () => {
  const models = parseAgyModelsOutput("gpt-6.2-high\tGPT (High)\nnova-orchestrator\tNova\nnova-orchestrator\tNova\n")
  assert.deepEqual(models.map((m) => m.id), ["gpt-6.2", "nova-orchestrator"])
  assert.equal(resolveAgyModelId("gemini-pro-orchestrator", undefined, []).agyModelId, "gemini-pro-orchestrator")
  assert.equal(resolveAgyModelId("gemini-4-neon", undefined, []).agyModelId, "gemini-4-neon-medium")
})

test("stopping a client leaves no kill timer or line reader behind", async (t) => {
  await temp(async (dir) => {
    // Stays alive after stdin closes, so stop() has to send SIGTERM.
    const script = join(dir, "stubborn.mjs")
    writeFileSync(
      script,
      `#!/usr/bin/env node
import readline from "node:readline"

setInterval(() => {}, 1000)
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line)
  const result = method === "initialize" ? { protocolVersion: 1 } : { sessionId: "x" }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n")
})
`,
      { mode: 0o755 },
    )
    const client = new AcpClient(createAgyAgent({}), script, dir, {}, { customizationDir: dir, approve: async () => false })
    await client.start([])
    const lines = (client as unknown as { lines: { close: () => void } }).lines
    const closed = t.mock.method(lines, "close")
    const started: unknown[] = []
    const cleared = new Set<unknown>()
    const { setTimeout: set, clearTimeout: clear } = globalThis
    t.mock.method(globalThis, "setTimeout", (fn: () => void, ms: number) => {
      const timer = set(fn, ms)
      if (ms === 2_000) started.push(timer)
      return timer
    })
    t.mock.method(globalThis, "clearTimeout", (timer: Parameters<typeof clear>[0]) => (cleared.add(timer), clear(timer)))
    await client.stop()
    assert.equal(started.length, 1)
    assert.ok(cleared.has(started[0]))
    assert.ok(closed.mock.callCount() > 0)
  })
})

test("a linked project folder does not repeat agy's own instruction files", () =>
  temp((dir) => {
    const real = join(dir, "real")
    mkdirSync(join(real, ".git"), { recursive: true })
    writeFileSync(join(real, "AGENTS.md"), "rules")
    symlinkSync(real, join(dir, "link"))
    const prompt: LanguageModelV3Prompt = [{ role: "system", content: `Instructions from: ${join(real, "AGENTS.md")}` }]
    assert.deepEqual(personalInstructions(prompt, join(dir, "link")), [])
  }))

test("after a restart only changed and removed tools are announced", async () => {
  await temp(async (dir) => {
    const logPath = join(dir, "log.jsonl")
    process.env.FAKE_AGY_LOG = logPath
    const stored = new Map<string, unknown>()
    const storage = {
      get: async (key: string) => stored.get(key),
      set: async (key: string, value: unknown) => void stored.set(key, value),
      remove: async (key: string) => void stored.delete(key),
    }
    const run = async (prompt: LanguageModelV3Prompt, tools: LanguageModelV3FunctionTool[]) => {
      const sessions = new AgySessionManager(dir, { agyPath: FAKE_AGY }, { storage })
      try {
        await sessions.run({ sessionID: "s", modelId: "gemini-4-neon", prompt, tools, emit: () => {} })
      } finally {
        await sessions.disposeAll()
      }
    }
    await run([say("one")], [tool("grep"), tool("glob")])
    assert.ok(await new ResumeStore(storage).load("s"))
    await run([say("one"), { role: "assistant", content: [{ type: "text", text: "done" }] }, say("two")], [tool("grep"), tool("skill")])
    const last = readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line)).at(-1)
    const text = last.prompt[0].text as string
    assert.match(text, /`skill\(/)
    assert.match(text, /No longer available: `glob`/)
    assert.doesNotMatch(text, /`grep\(/)
  })
})

test("the hook tells OpenCode which conversation is calling", async () => {
  const checks: ToolCheck[] = []
  await withSessions({ authorize: async (check) => (checks.push(check), { decision: "allow" }) }, async (_sessions, run) => {
    await run(`native ${JSON.stringify([{ id: "c1", name: "run_command", args: { CommandLine: "ls" } }])}`)
    assert.deepEqual(checks[0]!.conversations, ["conv-1", "root-1", "fake"])
  })
})

test("the MCP shim reports the package's version", async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../bin/opencode-mcp-bridge.mjs", import.meta.url))], {
    env: { ...process.env, OPENCODE_ACP_BRIDGE_URL: "http://127.0.0.1:1", OPENCODE_ACP_BRIDGE_TOKEN: "t" },
  })
  try {
    const reply = new Promise<string>((resolve) => child.stdout.once("data", (chunk) => resolve(String(chunk))))
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`)
    const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
    assert.equal(JSON.parse(await reply).result.serverInfo.version, version)
  } finally {
    child.stdin.end()
  }
})
