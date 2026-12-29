import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import type { LanguageModelV3FunctionTool, LanguageModelV3Prompt } from "@ai-sdk/provider"
import { AgySessionManager, type StepEvent } from "../src/agy/sessions.ts"

type Message = LanguageModelV3Prompt[number]
const say = (text: string): Message => ({ role: "user", content: [{ type: "text", text }] })
const reply = (text: string): Message => ({ role: "assistant", content: [{ type: "text", text }] })
const readTool: LanguageModelV3FunctionTool = { type: "function", name: "grep", inputSchema: { type: "object" } }

/** Each `run` uses a new manager on the same storage, as after an OpenCode restart. */
async function withRestarts(
  body: (tools_: {
    run: (prompt: LanguageModelV3Prompt, tools?: LanguageModelV3FunctionTool[]) => Promise<StepEvent[]>
    calls: () => string[]
    lastPrompt: () => string
    stored: Map<string, unknown>
    forget: () => Promise<void>
  }) => Promise<void>,
) {
  const dir = mkdtempSync(join(tmpdir(), "agy-resume-"))
  const logPath = join(dir, "log.jsonl")
  process.env.FAKE_AGY_LOG = logPath
  const stored = new Map<string, unknown>()
  const storage = {
    get: async (key: string) => stored.get(key),
    set: async (key: string, value: unknown) => void stored.set(key, JSON.parse(JSON.stringify(value))),
    remove: async (key: string) => void stored.delete(key),
  }
  const manager = () =>
    new AgySessionManager(dir, { agyPath: fileURLToPath(new URL("./fixtures/fake-agy.mjs", import.meta.url)) }, { storage })
  const log = () => readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line))
  try {
    await body({
      stored,
      run: async (prompt, tools = [readTool]) => {
        const sessions = manager()
        const events: StepEvent[] = []
        try {
          await sessions.run({ sessionID: "s", modelId: "gemini-4-neon", prompt, tools, emit: (e) => events.push(e) })
        } finally {
          await sessions.disposeAll()
        }
        return events
      },
      calls: () => log().map((entry) => entry.method).filter((method) => ["session/new", "session/resume", "session/prompt"].includes(method)),
      lastPrompt: () => log().filter((entry) => entry.prompt).at(-1).prompt.map((b: { text?: string }) => b.text ?? "").join("\n"),
      forget: async () => {
        const sessions = manager()
        await sessions.forget("s")
        await sessions.disposeAll()
      },
    })
  } finally {
    delete process.env.FAKE_AGY_RESUME
    rmSync(dir, { recursive: true, force: true })
  }
}

test("after a restart only the new message is sent", async () => {
  await withRestarts(async ({ run, calls, lastPrompt }) => {
    await run([say("secret plan")])
    await run([say("secret plan"), reply("done"), say("next")])
    assert.deepEqual(calls(), ["session/new", "session/prompt", "session/resume", "session/prompt"])
    assert.equal(lastPrompt(), "next")
  })
})

test("a restart during a tool call resumes with the tool result", async () => {
  await withRestarts(async ({ run, calls, lastPrompt }) => {
    const call = (await run([say("please read")])).find((event) => event.type === "tool-call")!
    await run([
      say("please read"),
      { role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: "grep", input: {} }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: "grep", output: { type: "text", value: "file body" } }] },
      say("continue"),
    ])
    assert.equal(calls()[2], "session/resume")
    assert.match(lastPrompt(), /file body/)
    assert.match(lastPrompt(), /continue$/)
    assert.doesNotMatch(lastPrompt(), /User:\n+please read/)
  })
})

test("turns answered by another model are included", async () => {
  await withRestarts(async ({ run, lastPrompt }) => {
    await run([say("one")])
    await run([say("one"), reply("done"), say("two"), reply("other model's answer"), say("three")])
    assert.match(lastPrompt(), /two[\s\S]*other model's answer[\s\S]*three$/)
    assert.doesNotMatch(lastPrompt(), /\bone\b/)
  })
})

test("a reverted history starts a new agy session", async () => {
  await withRestarts(async ({ run, calls, lastPrompt }) => {
    await run([say("one"), reply("a"), say("two")])
    await run([say("one"), reply("a"), say("different")])
    assert.equal(calls()[2], "session/new")
    assert.match(lastPrompt(), /one[\s\S]*different$/)
  })
})

test("heavily compressed history starts a new agy session", async () => {
  await withRestarts(async ({ run, calls }) => {
    await run([say("x".repeat(50_000)), reply("a"), say("one"), reply("b"), say("two")])
    await run([say("summary"), reply("a"), say("one"), reply("b"), say("two"), reply("done"), say("three")])
    assert.equal(calls()[2], "session/new")
  })
})

test("notes that plugins append to messages do not prevent resuming", async () => {
  await withRestarts(async ({ run, calls }) => {
    const text = "a message long enough that its first characters identify it reliably"
    await run([say(`${text}\n\nreminder`)])
    await run([say(text), reply("done"), say("next")])
    assert.equal(calls()[2], "session/resume")
  })
})

test("an unreadable agy session falls back to a full replay", async () => {
  await withRestarts(async ({ run, calls, lastPrompt }) => {
    await run([say("one")])
    process.env.FAKE_AGY_RESUME = "fail"
    await run([say("one"), reply("done"), say("two")])
    assert.deepEqual(calls().slice(2), ["session/resume", "session/new", "session/prompt"])
    assert.match(lastPrompt(), /one[\s\S]*two$/)
  })
})

test("tools added across a restart are announced", async () => {
  await withRestarts(async ({ run, lastPrompt }) => {
    await run([say("one")])
    await run([say("one"), reply("done"), say("two")], [readTool, { ...readTool, name: "added_tool" }])
    assert.match(lastPrompt(), /added_tool/)
  })
})

test("records hold no message text and are removed with the session", async () => {
  await withRestarts(async ({ run, stored, forget }) => {
    await run([say("secret plan")])
    assert.equal(stored.size, 1)
    assert.doesNotMatch(JSON.stringify([...stored.values()]), /secret/)
    await forget()
    assert.equal(stored.size, 0)
  })
})
