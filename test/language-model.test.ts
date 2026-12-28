import assert from "node:assert/strict"
import test from "node:test"
import type { LanguageModelV3FunctionTool, LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { parseAcpUsage } from "../src/agy/acp-client.ts"
import { AgyLanguageModel, toLanguageModelUsage } from "../src/language-model.ts"
import {
  accumulateStepUsage,
  diffTurnUsage,
  extractTrailingToolResults,
  formatPromptForAgy,
  nextStaleHistoryChars,
  shouldRebuildForStaleHistory,
  stepUsageOrCarried,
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
      inputTokens: { total: 14897, noCache: 13697, cacheRead: 1000, cacheWrite: 200 },
      outputTokens: { total: 154, text: 3, reasoning: 151 },
    })
  }
})

test("diffTurnUsage and accumulateStepUsage convert cumulative agy turnUsage into per-step usage", () => {
  // Real 3-step tool-calling sequence captured from `agy acp`:
  const step1Cum = {
    inputTokens: 22834,
    outputTokens: 171,
    cachedReadTokens: 0,
    cachedWriteTokens: 0,
    thoughtTokens: 136,
    totalTokens: 23005,
    contextUsed: 23005,
    contextSize: 1048576,
  }
  const step2Cum = {
    inputTokens: 25263,
    outputTokens: 217,
    cachedReadTokens: 20604,
    cachedWriteTokens: 0,
    thoughtTokens: 147,
    totalTokens: 46084,
    contextUsed: 23079,
    contextSize: 1048576,
  }
  const step3Cum = {
    inputTokens: 27386,
    outputTokens: 240,
    cachedReadTokens: 41588,
    cachedWriteTokens: 0,
    thoughtTokens: 168,
    totalTokens: 69214,
    contextUsed: 23130,
    contextSize: 1048576,
  }

  const d1 = diffTurnUsage(undefined, step1Cum)
  assert.deepEqual(toLanguageModelUsage(d1), {
    inputTokens: { total: 22834, noCache: 22834, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 171, text: 35, reasoning: 136 },
  })

  const d2 = diffTurnUsage(step1Cum, step2Cum)
  assert.deepEqual(toLanguageModelUsage(d2), {
    inputTokens: { total: 23033, noCache: 2429, cacheRead: 20604, cacheWrite: 0 },
    outputTokens: { total: 46, text: 35, reasoning: 11 },
  })

  const d3 = diffTurnUsage(step2Cum, step3Cum)
  assert.deepEqual(toLanguageModelUsage(d3), {
    inputTokens: { total: 23107, noCache: 2123, cacheRead: 20984, cacheWrite: 0 },
    outputTokens: { total: 23, text: 2, reasoning: 21 },
  })

  // Identical final result.usage produces no extra delta
  assert.equal(diffTurnUsage(step3Cum, step3Cum), undefined)

  // Multiple internal LLM calls in one OpenCode step keep latest input/context while summing outputs
  const combined = accumulateStepUsage(d1, d2)
  assert.deepEqual(toLanguageModelUsage(combined), {
    inputTokens: { total: 23033, noCache: 2429, cacheRead: 20604, cacheWrite: 0 },
    outputTokens: { total: 217, text: 70, reasoning: 147 },
  })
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

test("tool catalog updates send only the tools that changed", () => {
  const tool = (name: string, param: string): LanguageModelV3FunctionTool => ({
    type: "function",
    name,
    inputSchema: { type: "object", properties: { [param]: { type: "string" } }, required: [param] },
  })
  const prompt: LanguageModelV3Prompt = [{ role: "user", content: [{ type: "text", text: "Go" }] }]
  const before = [tool("read", "path"), tool("grep", "pattern"), tool("glob", "pattern")]
  const after = [tool("read", "path"), tool("grep", "query"), tool("write", "path")]
  const [block] = formatPromptForAgy(prompt, true, after, true, before)
  assert.equal(block?.type, "text")
  if (block?.type !== "text") return
  assert.match(block.text, /`grep\(query: string\)`/)
  assert.match(block.text, /`write\(path: string\)`/)
  assert.match(block.text, /No longer available: `glob`/)
  assert.doesNotMatch(block.text, /`read\(/)
})

test("history replay keeps tool activity, trims old results and leaves the newest results whole", () => {
  const result = (id: string, value: string): LanguageModelV3Prompt[number] => ({
    role: "tool",
    content: [{ type: "tool-result", toolCallId: id, toolName: "read", output: { type: "text", value } }],
  })
  const call = (id: string): LanguageModelV3Prompt[number] => ({
    role: "assistant",
    content: [{ type: "tool-call", toolCallId: id, toolName: "read", input: { path: `${id}.ts` } }],
  })
  const newest = "n".repeat(20_000)
  const blocks = formatPromptForAgy(
    [
      { role: "user", content: [{ type: "text", text: "Fix it" }] },
      call("old"),
      result("old", "o".repeat(20_000)),
      call("new"),
      result("new", newest),
    ],
    false,
    false,
  )
  assert.equal(blocks.length, 1)
  const text = blocks[0]?.type === "text" ? blocks[0].text : ""
  assert.match(text, /User:\n\nFix it/)
  assert.match(text, /Tool called: read \(old\)\n\{"path":"old\.ts"\}/)
  assert.match(text, /12000 characters omitted from replay/)
  assert.ok(text.includes(newest))
  assert.match(text, /Continue the user's latest request/)
})

test("stale history triggers a rebuild for real compression but not for small fluctuations", () => {
  assert.equal(nextStaleHistoryChars(0, 100_000, 98_000), 0)
  assert.equal(nextStaleHistoryChars(0, 100_000, 120_000), 0)
  const stale = nextStaleHistoryChars(0, 200_000, 120_000)
  assert.equal(stale, 80_000)
  assert.equal(shouldRebuildForStaleHistory(stale, 120_000), true)
  assert.equal(shouldRebuildForStaleHistory(20_000, 10_000), false)
  assert.equal(shouldRebuildForStaleHistory(50_000, 1_000_000), false)
})

test("stepUsageOrCarried keeps the context meter populated for steps without usage", () => {
  assert.deepEqual(toLanguageModelUsage(stepUsageOrCarried(undefined, 23079)), {
    inputTokens: { total: 23079, noCache: 0, cacheRead: 23079, cacheWrite: 0 },
    outputTokens: { total: 0, text: 0, reasoning: 0 },
  })
  const measured = { inputTokens: 10, outputTokens: 2 }
  assert.equal(stepUsageOrCarried(measured, 23079), measured)
  assert.equal(stepUsageOrCarried(undefined, undefined), undefined)
})

test("formatPromptForAgy caps oversized history replay so the latest user message is never truncated", () => {
  const prompt: LanguageModelV3Prompt = [
    { role: "system", content: "System instructions." },
    ...Array.from({ length: 12 }, (_, i) => [
      { role: "user" as const, content: [{ type: "text" as const, text: `Turn ${i}: ${"x".repeat(4_000)}` }] },
      { role: "assistant" as const, content: [{ type: "text" as const, text: `Reply ${i}: ${"y".repeat(4_000)}` }] },
    ]).flat(),
    { role: "user", content: [{ type: "text", text: "LATEST_USER_REQUEST_MUST_SURVIVE" }] },
  ]

  const blocks = formatPromptForAgy(prompt, false, true)
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0]?.type, "text")
  if (blocks[0]?.type !== "text") return
  assert.ok(Buffer.byteLength(blocks[0].text) <= 60_500, `expected <= 60500 bytes, got ${Buffer.byteLength(blocks[0].text)}`)
  assert.match(blocks[0].text, /earlier history message\(s\) omitted to stay within agy's prompt limit/)
  assert.doesNotMatch(blocks[0].text, /Turn 0:/)
  assert.match(blocks[0].text, /Reply 11:/)
  assert.match(blocks[0].text, /LATEST_USER_REQUEST_MUST_SURVIVE$/)
})
