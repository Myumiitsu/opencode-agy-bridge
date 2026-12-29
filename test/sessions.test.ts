import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import type { LanguageModelV3FunctionTool, LanguageModelV3Prompt } from "@ai-sdk/provider"
import type { AgyPluginOptions } from "../src/constants.ts"
import { AgySessionManager, type StepEvent } from "../src/agy/sessions.ts"

const tools: LanguageModelV3FunctionTool[] = [{ type: "function", name: "grep", inputSchema: { type: "object" } }]
const user: LanguageModelV3Prompt[number] = { role: "user", content: [{ type: "text", text: "please read" }] }

/** Runs a tool-call step, then the follow-up step that returns the tool result. */
async function toolRoundTrip(followUp: (callId: string) => LanguageModelV3Prompt) {
  const dir = mkdtempSync(join(tmpdir(), "agy-fake-"))
  process.env.FAKE_AGY_LOG = join(dir, "log.jsonl")
  const sessions = new AgySessionManager(dir, {
    agyPath: fileURLToPath(new URL("./fixtures/fake-agy.mjs", import.meta.url)),
  })
  const run = async (prompt: LanguageModelV3Prompt) => {
    const events: StepEvent[] = []
    await sessions.run({ sessionID: "s", modelId: "gemini-4-neon", prompt, tools, emit: (e) => events.push(e) })
    return events
  }
  try {
    const call = (await run([user])).find((event) => event.type === "tool-call")
    assert.ok(call)
    const events = await run(followUp(call.toolCallId))
    const log = readFileSync(process.env.FAKE_AGY_LOG, "utf8").trim().split("\n").map((line) => JSON.parse(line))
      .filter((entry) => !["initialize", "session/new"].includes(entry.method))
    return { events, log }
  } finally {
    await sessions.disposeAll()
    rmSync(dir, { recursive: true, force: true })
  }
}

const result = (callId: string, value: string): LanguageModelV3Prompt => [
  user,
  { role: "assistant", content: [{ type: "tool-call", toolCallId: callId, toolName: "grep", input: {} }] },
  {
    role: "tool",
    content: [{ type: "tool-result", toolCallId: callId, toolName: "grep", output: { type: "text", value } }],
  },
]

test("a tool result resumes the paused turn", async () => {
  const { events, log } = await toolRoundTrip((id) => result(id, "file text"))
  assert.equal(events.at(-1)?.type, "finish")
  assert.deepEqual(log.map((entry) => entry.method), ["session/prompt"])
})

test("tool media continues in the same agy process", async () => {
  const { events, log } = await toolRoundTrip((id) => [
    ...result(id, "see attachment"),
    {
      role: "user",
      content: [
        { type: "text", text: "Attached media from tool result:" },
        { type: "file", mediaType: "image/png", data: "AAAA" },
      ],
    },
  ])
  assert.ok(events.some((event) => event.type === "text-delta"))
  assert.equal(events.at(-1)?.type, "finish")
  assert.deepEqual(log.map((entry) => entry.method), ["session/prompt", "session/cancel", "session/prompt"])
  assert.equal(new Set(log.map((entry) => entry.pid)).size, 1)
  const second = log[2].prompt
  assert.ok(second[0].text.includes("see attachment"))
  assert.ok(second.some((block: { type: string; data?: string }) => block.type === "image" && block.data === "AAAA"))
})

const fake = fileURLToPath(new URL("./fixtures/fake-agy.mjs", import.meta.url))
const say = (text: string): LanguageModelV3Prompt[number] => ({ role: "user", content: [{ type: "text", text }] })

/** Gives a test a session manager on the fake `agy` and a view of what the fake received. */
async function withFake(
  options: AgyPluginOptions,
  body: (tools_: {
    run: (prompt: LanguageModelV3Prompt, signal?: AbortSignal) => Promise<StepEvent[]>
    sessions: AgySessionManager
    log: () => Array<{ pid: number; method: string; prompt?: Array<{ text?: string }> }>
  }) => Promise<void>,
) {
  const dir = mkdtempSync(join(tmpdir(), "agy-fake-"))
  const logPath = join(dir, "log.jsonl")
  process.env.FAKE_AGY_LOG = logPath
  const sessions = new AgySessionManager(dir, { agyPath: fake, ...options })
  const run = async (prompt: LanguageModelV3Prompt, signal?: AbortSignal) => {
    const events: StepEvent[] = []
    await sessions.run({ sessionID: "s", modelId: "gemini-4-neon", prompt, tools, emit: (e) => events.push(e), signal })
    return events
  }
  const log = () => readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line))
  try {
    await body({ run, sessions, log })
  } finally {
    delete process.env.FAKE_AGY_START
    await sessions.disposeAll()
    rmSync(dir, { recursive: true, force: true })
  }
}

async function until(check: () => boolean) {
  for (let i = 0; i < 500 && !check(); i++) await sleep(10)
  assert.ok(check(), "condition not reached")
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test("aborting cancels the turn and the same process serves the next prompt", async () => {
  await withFake({}, async ({ run, log }) => {
    const abort = new AbortController()
    const hung = run([say("please hang")], abort.signal)
    await until(() => {
      try {
        return log().some((entry) => entry.method === "session/prompt")
      } catch {
        return false
      }
    })
    abort.abort()
    await assert.rejects(hung, /Aborted/)
    await until(() => log().some((entry) => entry.method === "session/cancel"))
    const events = await run([say("please hang"), say("hello")])
    assert.equal(events.at(-1)?.type, "finish")
    assert.equal(new Set(log().map((entry) => entry.pid)).size, 1)
  })
})

test("an already aborted request does not reach agy", async () => {
  await withFake({}, async ({ run, log }) => {
    await assert.rejects(run([say("hello")], AbortSignal.abort()), /Aborted/)
    assert.ok(!log().some((entry) => entry.method === "session/prompt"))
  })
})

test("interrupting during a tool call cancels the paused turn", async () => {
  await withFake({}, async ({ run, sessions, log }) => {
    await run([user])
    await sessions.interrupted("s")
    assert.deepEqual(log().map((entry) => entry.method).slice(1), ["session/new", "session/prompt", "session/cancel"])
  })
})

test("compressed history replaces the worker and replays the shorter history", async () => {
  await withFake({}, async ({ run, log }) => {
    const long: LanguageModelV3Prompt = [
      say("x".repeat(50_000)),
      { role: "assistant", content: [{ type: "text", text: "noted" }] },
      say("hello"),
    ]
    await run(long)
    await run([say("summary of before"), say("hello again")])
    const prompts = log().filter((entry) => entry.method === "session/prompt")
    assert.equal(new Set(prompts.map((entry) => entry.pid)).size, 2)
    assert.ok(prompts[1]!.prompt![0]!.text!.includes("summary of before"))
  })
})

test("an idle worker is retired and the next prompt starts a new one", async () => {
  await withFake({ idleTimeoutMs: 50 }, async ({ run, log }) => {
    await run([say("hello")])
    const first = log()[0]!.pid
    await until(() => !alive(first))
    const events = await run([say("hello"), say("again")])
    assert.equal(events.at(-1)?.type, "finish")
    assert.notEqual(log().at(-1)!.pid, first)
  })
})

test("a crash reports agy's error and the next prompt recovers", async () => {
  await withFake({}, async ({ run, log }) => {
    await assert.rejects(run([say("please crash")]), /exited unexpectedly \(code=3.*fake crash detail/s)
    const events = await run([say("earlier"), say("hello")])
    assert.equal(events.at(-1)?.type, "finish")
    assert.equal(new Set(log().map((entry) => entry.pid)).size, 2)
  })
})

test("a killed agy does not stall the next prompt", async () => {
  await withFake({}, async ({ run }) => {
    await assert.rejects(run([say("please die")]), /signal=SIGKILL/)
    const started = Date.now()
    const events = await run([say("earlier"), say("hello")])
    assert.equal(events.at(-1)?.type, "finish")
    assert.ok(Date.now() - started < 1_000)
  })
})

test("a signed-out agy says how to sign in and leaves no process behind", async () => {
  await withFake({}, async ({ run, log }) => {
    process.env.FAKE_AGY_START = "signed-out"
    await assert.rejects(run([say("hello")]), /Run `agy login`/)
    await until(() => !alive(log()[0]!.pid))
  })
})

test("an agy that hangs at startup times out", async () => {
  await withFake({ startTimeoutMs: 500 }, async ({ run, log }) => {
    process.env.FAKE_AGY_START = "hang"
    await assert.rejects(run([say("hello")]), /did not start within/)
    await until(() => !alive(log()[0]!.pid))
  })
})
