import assert from "node:assert/strict"
import test from "node:test"
import type { LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { AgyLanguageModel } from "../src/language-model.ts"
import {
  extractTrailingToolResults,
  formatPromptForAgy,
  type AgySessionManager,
  type SessionRunRequest,
} from "../src/agy/sessions.ts"

test("AgyLanguageModel streams reasoning, text, tool-call, and finish parts in v3 format", async () => {
  const fakeSessions = {
    async run(request: SessionRunRequest) {
      assert.equal(request.modelId, "gemini-4-neon")
      assert.equal(request.effort, "high")
      request.emit({ type: "reasoning-delta", text: "Thinking..." })
      request.emit({ type: "text-delta", text: "Hello " })
      request.emit({ type: "text-delta", text: "world" })
      request.emit({ type: "finish", reason: "stop" })
    },
  } as unknown as AgySessionManager

  const model = new AgyLanguageModel("gemini-4-neon", fakeSessions)
  const { stream } = await model.doStream({
    prompt: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
    providerOptions: { "agy-bridge": { effort: "high" } },
  })

  const parts: LanguageModelV3StreamPart[] = []
  for await (const part of stream) {
    parts.push(part)
  }

  assert.equal(parts[0]?.type, "stream-start")
  assert.equal(parts[1]?.type, "response-metadata")
  assert.equal(parts[2]?.type, "reasoning-start")
  assert.equal(parts[3]?.type, "reasoning-delta")
  assert.equal(parts[4]?.type, "reasoning-end")
  assert.equal(parts[5]?.type, "text-start")
  assert.equal(parts[6]?.type, "text-delta")
  assert.equal(parts[7]?.type, "text-delta")
  assert.equal(parts[8]?.type, "text-end")
  assert.equal(parts[9]?.type, "finish")
})

test("extractTrailingToolResults extracts tool outputs from trailing tool messages", () => {
  const prompt: LanguageModelV3Prompt = [
    { role: "user", content: [{ type: "text", text: "Read file" }] },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "call_1",
          toolName: "read",
          output: { type: "text", value: "hello" },
        },
        {
          type: "tool-result",
          toolCallId: "call_2",
          toolName: "bash",
          output: { type: "error-text", value: "denied" },
        },
      ],
    },
  ]

  const extracted = extractTrailingToolResults(prompt)
  assert.deepEqual(extracted, [
    { toolCallId: "call_1", text: "hello", isError: false },
    { toolCallId: "call_2", text: "denied", isError: true },
  ])
})

test("formatPromptForAgy includes system prompt on first turn and only latest user message after", () => {
  const prompt: LanguageModelV3Prompt = [
    { role: "system", content: "Be concise." },
    { role: "user", content: [{ type: "text", text: "First question" }] },
    { role: "assistant", content: [{ type: "text", text: "First answer" }] },
    { role: "user", content: [{ type: "text", text: "Second question" }] },
  ]

  const first = formatPromptForAgy(prompt, false, true)
  assert.match(first, /<opencode_system>\nBe concise\.\n<\/opencode_system>/)
  assert.match(first, /Use ONLY the MCP tools/)
  assert.match(first, /Second question/)

  const followUp = formatPromptForAgy(prompt, true, true)
  assert.equal(followUp, "Second question")
})
