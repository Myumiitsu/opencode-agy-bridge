import assert from "node:assert/strict"
import test from "node:test"
import type { LanguageModelV3FunctionTool, LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { parseAcpUsage } from "../src/agy/acp-client.ts"
import { AgyLanguageModel, toLanguageModelUsage } from "../src/language-model.ts"
import {
  extractTrailingToolResults,
  formatPromptForAgy,
  type AgySessionManager,
  type SessionRunRequest,
} from "../src/agy/sessions.ts"
import { computeToolCatalogSignature, formatToolCatalogForPrompt } from "../src/agy/tool-bridge.ts"

test("AgyLanguageModel streams reasoning, text, tool-call, usage, and finish parts in v3 format", async () => {
  const fakeSessions = {
    async run(request: SessionRunRequest) {
      assert.equal(request.modelId, "gemini-4-neon")
      assert.equal(request.effort, "high")
      request.emit({ type: "reasoning-delta", text: "Thinking..." })
      request.emit({ type: "text-delta", text: "Hello " })
      request.emit({ type: "text-delta", text: "world" })
      request.emit({
        type: "finish",
        reason: "stop",
        usage: {
          inputTokens: 13697,
          outputTokens: 154,
          cachedReadTokens: 1000,
          cachedWriteTokens: 200,
          thoughtTokens: 151,
          totalTokens: 13851,
        },
      })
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
  if (parts[9]?.type === "finish") {
    assert.deepEqual(parts[9].usage, {
      inputTokens: { total: 13697, noCache: 12497, cacheRead: 1000, cacheWrite: 200 },
      outputTokens: { total: 154, text: 3, reasoning: 151 },
    })
  }
})

test("parseAcpUsage parses turnUsage and ignores empty initial usage_update", () => {
  assert.equal(parseAcpUsage(undefined, 0, 1048576), undefined)
  assert.deepEqual(
    parseAcpUsage(
      {
        inputTokens: 500,
        outputTokens: 80,
        cachedReadTokens: 100,
        cachedWriteTokens: 0,
        thoughtTokens: 30,
        totalTokens: 580,
      },
      580,
      1048576,
    ),
    {
      inputTokens: 500,
      outputTokens: 80,
      cachedReadTokens: 100,
      cachedWriteTokens: 0,
      thoughtTokens: 30,
      totalTokens: 580,
      contextUsed: 580,
      contextSize: 1048576,
    },
  )
  assert.deepEqual(toLanguageModelUsage({ contextUsed: 4200, contextSize: 1048576 }), {
    inputTokens: { total: 4200, noCache: 4200, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: undefined, text: undefined, reasoning: undefined },
  })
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
  assert.equal(first.length, 1)
  assert.equal(first[0]?.type, "text")
  if (first[0]?.type === "text") {
    assert.match(first[0].text, /<opencode_system>\nBe concise\.\n<\/opencode_system>/)
    assert.match(first[0].text, /Use ONLY the MCP tools/)
    assert.match(first[0].text, /Second question/)
  }

  const followUp = formatPromptForAgy(prompt, true, true)
  assert.deepEqual(followUp, [{ type: "text", text: "Second question" }])
})

test("formatPromptForAgy converts image, text, and binary file attachments into ACP content blocks", () => {
  const bytes = new Uint8Array([1, 2, 3, 4])
  const prompt: LanguageModelV3Prompt = [
    {
      role: "user",
      content: [
        { type: "text", text: "Inspect these attachments" },
        { type: "file", mediaType: "image/png", data: bytes, filename: "shot.png" },
        { type: "file", mediaType: "text/plain", data: Buffer.from("hello world").toString("base64"), filename: "notes.txt" },
        { type: "file", mediaType: "application/pdf", data: "data:application/pdf;base64,JVBERi0=", filename: "doc.pdf" },
      ],
    },
  ]

  const blocks = formatPromptForAgy(prompt, true, false)
  assert.deepEqual(blocks, [
    { type: "text", text: "Inspect these attachments" },
    { type: "image", data: Buffer.from(bytes).toString("base64"), mimeType: "image/png" },
    {
      type: "resource",
      resource: { uri: "file:///notes.txt", mimeType: "text/plain", text: "hello world" },
    },
    {
      type: "resource",
      resource: { uri: "file:///doc.pdf", mimeType: "application/pdf", blob: "JVBERi0=" },
    },
  ])
})

test("formatToolCatalogForPrompt and formatPromptForAgy inline exact tool parameter signatures", () => {
  const tools: LanguageModelV3FunctionTool[] = [
    {
      type: "function",
      name: "read",
      description: "Read the contents of a file or directory. Supports text files.",
      inputSchema: {
        type: "object",
        properties: {
          limit: { type: "integer" },
          path: { type: "string" },
          offset: { type: "integer" },
        },
        required: ["path"],
      },
    },
    {
      type: "function",
      name: "compress",
      description: "Collapse a range in the conversation into a summary.",
      inputSchema: {
        type: "object",
        properties: {
          topic: { type: "string" },
          content: {
            type: "array",
            items: {
              type: "object",
              properties: {
                startId: { type: "string" },
                endId: { type: "string" },
              },
              required: ["startId", "endId"],
            },
          },
        },
        required: ["topic", "content"],
      },
    },
  ]

  const catalog = formatToolCatalogForPrompt(tools)
  assert.match(catalog, /`read\(path: string, limit\?: integer, offset\?: integer\)` — Read the contents of a file or directory\./)
  assert.match(catalog, /`compress\(topic: string, content: Array<\{ startId: string, endId: string \}>\)`/)
  assert.ok(computeToolCatalogSignature(tools).length > 0)

  const prompt: LanguageModelV3Prompt = [
    { role: "system", content: "System rules." },
    { role: "user", content: [{ type: "text", text: "Check README" }] },
  ]
  const first = formatPromptForAgy(prompt, false, tools)
  assert.equal(first.length, 1)
  assert.equal(first[0]?.type, "text")
  if (first[0]?.type === "text") {
    assert.match(first[0].text, /<opencode_tools>/)
    assert.match(first[0].text, /`read\(path: string/)
  }

  const unchanged = formatPromptForAgy(prompt, true, tools, false)
  assert.deepEqual(unchanged, [{ type: "text", text: "Check README" }])

  const updated = formatPromptForAgy(prompt, true, tools, true)
  assert.equal(updated.length, 1)
  assert.equal(updated[0]?.type, "text")
  if (updated[0]?.type === "text") {
    assert.match(updated[0].text, /<opencode_tools_updated>/)
    assert.match(updated[0].text, /`read\(path: string/)
  }
})
