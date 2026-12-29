import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import type { LanguageModelV3FunctionTool, LanguageModelV3Prompt } from "@ai-sdk/provider"
import { AgySessionManager, type StepEvent } from "../src/agy/sessions.ts"

const tools: LanguageModelV3FunctionTool[] = [{ type: "function", name: "read", inputSchema: { type: "object" } }]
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
    return { events, log }
  } finally {
    await sessions.disposeAll()
    rmSync(dir, { recursive: true, force: true })
  }
}

const result = (callId: string, value: string): LanguageModelV3Prompt => [
  user,
  { role: "assistant", content: [{ type: "tool-call", toolCallId: callId, toolName: "read", input: {} }] },
  {
    role: "tool",
    content: [{ type: "tool-result", toolCallId: callId, toolName: "read", output: { type: "text", value } }],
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
