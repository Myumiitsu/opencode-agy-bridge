import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import type { LanguageModelV3FunctionTool, LanguageModelV3Prompt } from "@ai-sdk/provider"
import { describeTools, personalInstructions } from "../src/agy/customization.ts"
import { toolsForAgy } from "../src/agy/native-tools.ts"
import { AgySessionManager, type SessionHost, type StepEvent } from "../src/agy/sessions.ts"
import { createAuthorizer, questionsFor, splitCommands, type ToolCheck } from "../src/agy/permissions.ts"

type Message = LanguageModelV3Prompt[number]
const say = (text: string): Message => ({ role: "user", content: [{ type: "text", text }] })
const tool = (name: string): LanguageModelV3FunctionTool => ({ type: "function", name, inputSchema: { type: "object" } })
const edit = { id: "e1", name: "edit_file", args: { Path: "a.txt", Target: "x", Replacement: "y" } }
const command = (id: string, extra = {}) => ({ id, name: "run_command", args: { CommandLine: "ls" }, ...extra })
const native = (...calls: object[]) => say(`native ${JSON.stringify(calls)}`)

async function withAgy(
  host: SessionHost,
  body: (kit: {
    sessions: AgySessionManager
    run: (prompt: LanguageModelV3Prompt, options?: { signal?: AbortSignal; oneShot?: boolean; events?: StepEvent[]; agent?: string }) => Promise<StepEvent[]>
    log: () => any[]
    dir: string
  }) => Promise<void>,
) {
  const dir = mkdtempSync(join(tmpdir(), "agy-native-"))
  process.env.FAKE_AGY_LOG = join(dir, "log.jsonl")
  const sessions = new AgySessionManager(
    dir,
    { agyPath: fileURLToPath(new URL("./fixtures/fake-agy.mjs", import.meta.url)) },
    host,
  )
  try {
    await body({
      sessions,
      dir,
      log: () => readFileSync(join(dir, "log.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line)),
      run: async (prompt, { signal, oneShot, events = [], agent } = {}) => {
        await sessions.run({
          sessionID: oneShot ? undefined : "s",
          modelId: "gemini-4-neon",
          prompt,
          agent,
          tools: [tool("grep"), tool("read"), tool("edit")],
          signal,
          emit: (event) => events.push(event),
        })
        return events
      },
    })
  } finally {
    await sessions.disposeAll()
    rmSync(dir, { recursive: true, force: true })
  }
}

const allowAll: SessionHost = { authorize: async () => ({ decision: "allow" }) }
const types = (events: StepEvent[]) => events.map((event) => event.type)

test("agy's own tools run after OpenCode allows them and are shown as OpenCode's", async () => {
  const checks: ToolCheck[] = []
  const host: SessionHost = { authorize: async (check) => (checks.push(check), { decision: "allow" }) }
  await withAgy(host, async ({ run, log }) => {
    const events = await run([native(edit, command("c1", { ask: true }))])
    assert.deepEqual(checks.map((check) => check.callId).sort(), ["c1", "e1"], "each call is checked once")
    assert.equal(log().find((entry) => entry.method === "asked").outcome, "yes")
    const calls = events.filter((event) => event.type === "native-call")
    assert.deepEqual(calls.map((call) => call.toolName).sort(), ["edit", "shell"])
    assert.equal(events.filter((event) => event.type === "native-result" && !event.isError).length, 2)
    assert.equal(events.at(-1)?.type, "finish")
  })
})

test("a deny rule reaches agy with its reason and the turn goes on", async () => {
  await withAgy({ authorize: async () => ({ decision: "deny", reason: "rule says no" }) }, async ({ run, log }) => {
    const events = await run([native(edit)])
    assert.equal(log().find((entry) => entry.method === "hook").reason, "rule says no")
    assert.ok(events.some((event) => event.type === "native-result" && event.isError))
    assert.ok(types(events).includes("text-delta"))
  })
})

test("a call the user declines ends the step, and the next message continues the session", async () => {
  await withAgy({ authorize: async () => ({ decision: "deny", reason: "declined", stop: true }) }, async ({ run, log }) => {
    const events = await run([native(edit)])
    assert.deepEqual(types(events), ["native-call", "native-result", "finish"])
    const next = await run([native(edit), { role: "assistant", content: [{ type: "text", text: "partial" }] }, say("go on")])
    assert.deepEqual(types(next), ["text-delta", "finish"])
    assert.equal(log().filter((entry) => entry.method === "session/new").length, 1)
    assert.equal(log().at(-1).prompt[0].text, "go on")
  })
})

test("without OpenCode's permissions every tool is refused", async () => {
  await withAgy({}, async ({ run, log }) => {
    await run([native(edit, command("c1"))])
    assert.ok(log().filter((entry) => entry.method === "hook").every((entry) => entry.decision === "deny"))
  })
})

test("an edit that skipped the permission check stops the turn with an error", async () => {
  await withAgy(allowAll, async ({ run }) => {
    await assert.rejects(run([native({ ...edit, hook: false })]), /a\.txt without OpenCode's permission check/)
  })
})

test("a command that skipped the hook is still checked when agy asks", async () => {
  await withAgy({ authorize: async () => ({ decision: "deny", reason: "no" }) }, async ({ run, log }) => {
    await run([native(command("c1", { hook: false, ask: true }))])
    assert.equal(log().find((entry) => entry.method === "asked").outcome, "no")
  })
})

test("one-shot requests cannot use tools", async () => {
  await withAgy(allowAll, async ({ run, log }) => {
    const events = await run([native(edit)], { oneShot: true })
    assert.equal(log().find((entry) => entry.method === "hook").decision, "deny")
    assert.deepEqual(types(events), ["text-delta", "finish"])
  })
})

test("stopping withdraws an open permission question", async () => {
  let withdrawn = false
  const host: SessionHost = {
    authorize: ({ signal }) =>
      new Promise((resolve) =>
        signal.addEventListener("abort", () => {
          withdrawn = true
          resolve({ decision: "deny", reason: "stopped", stop: true })
        }),
      ),
  }
  await withAgy(host, async ({ run }) => {
    const abort = new AbortController()
    const running = run([native(edit)], { signal: abort.signal })
    setTimeout(() => abort.abort(), 700)
    await assert.rejects(running, /Aborted/)
    assert.ok(withdrawn)
    assert.deepEqual(types(await run([native(edit), say("again")])).at(-1), "finish")
  })
})

test("a message sent while agy works ends the step after the current tool", async () => {
  await withAgy(allowAll, async ({ sessions, run, log }) => {
    const events: StepEvent[] = []
    const running = run([native(command("c1", { ms: 600 }))], { events })
    while (!events.length) await sleep(10)
    sessions.steer("s")
    await running
    assert.deepEqual(types(events), ["native-call", "native-result", "finish"])
    while (!log().some((entry) => entry.method === "session/cancel")) await sleep(10)
  })
})

test("a step waits for agy's own tools before handing calls to OpenCode", async () => {
  await withAgy(allowAll, async ({ run }) => {
    const prompt = [say(`please read native ${JSON.stringify([command("c1", { ms: 300 })])}`)]
    const events = await run(prompt)
    assert.deepEqual(types(events), ["native-call", "native-result", "tool-call", "finish"])
  })
})

test("agy is told who is calling, and gets instructions as rules instead of a system prompt", async () => {
  await withAgy({ ...allowAll, agentPrompt: async (agent) => `You are ${agent}.` }, async ({ run, log, dir }) => {
    const path = join(dir, "personal.md")
    writeFileSync(path, "Always say please.")
    await run([{ role: "system", content: `OPENCODE BASE PROMPT\nInstructions from: ${path}\nAlways say please.` }, say("hi")], {
      agent: "explore",
    })
    const entries = log()
    assert.equal(entries.find((entry) => entry.method === "initialize").clientInfo.name, "opencode-antigravity-cli-acp")
    const { args } = entries.find((entry) => entry.method === "session/new")
    assert.ok(!args.includes("--disable-telemetry") && !args.includes("--sandbox"))
    const { prompt, rules } = entries.at(-1)
    assert.deepEqual(prompt, [{ type: "text", text: "hi" }])
    assert.match(rules.join("\n"), /Always say please\.[\s\S]*You are explore\./)
    assert.doesNotMatch(JSON.stringify(entries), /OPENCODE BASE PROMPT/)
  })
})

test("the private folder is removed with the session", async () => {
  await withAgy(allowAll, async ({ sessions, run, log }) => {
    await run([say("hi")])
    const { args } = log().find((entry) => entry.method === "session/new")
    const folder = args[args.indexOf("--add-dir") + 1]
    assert.ok(existsSync(folder))
    await sessions.retire("s")
    assert.ok(!existsSync(folder))
  })
})

test("agy keeps its own versions of file and search tools", () => {
  const names = toolsForAgy(["read", "edit", "write", "grep", "shell", "skill"].map(tool)).map((item) => item.name)
  assert.deepEqual(names, ["grep", "shell", "skill"])
})

test("skills move to the tool that uses them", () => {
  const system = "Base\n<available_skills>\n  <skill>pdf</skill>\n</available_skills>\nMore"
  const [skill] = describeTools([tool("skill")], [{ role: "system", content: system }])
  assert.match(skill!.description!, /<skill>pdf<\/skill>/)
})

test("instruction files agy reads itself are not repeated", () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-rules-"))
  try {
    mkdirSync(join(dir, ".git"))
    for (const name of ["AGENTS.md", "own.md"]) writeFileSync(join(dir, name), name)
    const content = `Instructions from: ${join(dir, "AGENTS.md")}\n\nInstructions from: ${join(dir, "own.md")}\n`
    assert.deepEqual(personalInstructions([{ role: "system", content }], dir).map((item) => item.text), ["own.md"])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("commands are split where the shell would, for permission rules", () => {
  assert.deepEqual(splitCommands("cd a && rm -rf b; echo 'x; y' | wc 2>&1 & ls"), ["cd a", "rm -rf b", "echo 'x; y'", "wc 2>&1", "ls"])
})

test("file questions use the paths OpenCode's rules expect", () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-paths-"))
  const outside = mkdtempSync(join(tmpdir(), "agy-outside-"))
  try {
    symlinkSync(outside, join(dir, "link"))
    const ask = (Path: string) => questionsFor("write_file", { Path, Content: "x" }, dir, "/home/u")
    assert.deepEqual(ask("src/a.ts").map(({ action, resources }) => [action, resources]), [["edit", ["src/a.ts"]]])
    assert.deepEqual(ask("../b.ts").map((question) => question.action), ["external_directory", "edit"])
    assert.equal(ask("link/c.ts")[0]!.action, "external_directory", "a link out of the project counts as outside")
    assert.deepEqual(questionsFor("read_file", { Path: "/home/u/.gemini/antigravity-cli/brain/p.md" }, dir, "/home/u"), [])
  } finally {
    for (const path of [dir, outside]) rmSync(path, { recursive: true, force: true })
  }
})

test("refusals tell a rule from a user who declined", async () => {
  const context = (error: unknown) => ({
    location: { directory: tmpdir() },
    permission: { assert: async () => Promise.reject(error), list: async () => [], reply: async () => {} },
  })
  const check: ToolCheck = { sessionID: "s", callId: "c", name: "run_command", args: { CommandLine: "ls" }, signal: new AbortController().signal }
  const verdict = (error: unknown) => createAuthorizer(context(error) as never)(check)
  const rule = await verdict(Object.assign(new Error("Permission denied: read"), { _tag: "Tool.Error" }))
  assert.ok(rule.decision === "deny" && !rule.stop && rule.reason.includes("do not try another way"))
  const declined = await verdict(Object.assign(new Error(""), { _tag: "Permission.DeclinedError" }))
  assert.ok(declined.decision === "deny" && declined.stop && declined.reason === "The user declined this tool call.")
})
