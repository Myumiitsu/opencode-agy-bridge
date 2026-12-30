import { readFileSync } from "node:fs"
import type { LanguageModelV3Prompt, LanguageModelV3ToolResultPart } from "@ai-sdk/provider"
import type { AcpAgent } from "./agent.ts"
import type { AcpContentBlock } from "./client.ts"
import { historyAnchor } from "./resume.ts"
import { toBridgeToolName } from "./tool-bridge.ts"
import { MAX_INLINE_RESULT_BYTES } from "./tool-output.ts"

export type ReplayAgent = Pick<AcpAgent, "name" | "promptLimitBytes" | "mediaType">

/** First text of the user message OpenCode adds after tool results that returned images or PDFs. */
const TOOL_MEDIA_MARKER = "Attached media from tool result:"
/** Ignore small shrinkage, such as reminders that plugins add to one request and drop from the next. */
const MIN_HISTORY_DROP_CHARS = 4_000
/** Rebuild once the agent holds roughly 10K stale tokens that make up at least a fifth of its history. */
const REBUILD_STALE_CHARS = 40_000
const REBUILD_STALE_RATIO = 0.2
/** Limits for replaying older tool activity. The newest tool results are always replayed in full. */
const REPLAY_TOOL_INPUT_BYTES = 2_000
const REPLAY_TOOL_RESULT_BYTES = 8_000
export interface ExtractedToolResult {
  readonly toolCallId: string
  readonly text: string
  readonly isError: boolean
}

export function extractTrailingToolResults(prompt: LanguageModelV3Prompt): ExtractedToolResult[] {
  const results: ExtractedToolResult[] = []
  const end = extractToolMedia(prompt) ? prompt.length - 1 : prompt.length
  for (let i = end - 1; i >= 0; i--) {
    const msg = prompt[i]!
    if (msg.role !== "tool") break
    const msgResults: ExtractedToolResult[] = []
    for (const part of msg.content) {
      if (part.type !== "tool-result") continue
      msgResults.push({ toolCallId: part.toolCallId, ...renderToolOutput(part.output) })
    }
    results.unshift(...msgResults)
  }
  return results
}

type UserContent = Extract<LanguageModelV3Prompt[number], { role: "user" }>["content"]

/** The media OpenCode moved out of the newest tool results, if the request ends with it. */
export function extractToolMedia(prompt: LanguageModelV3Prompt): UserContent | undefined {
  const last = prompt[prompt.length - 1]
  if (last?.role !== "user" || prompt[prompt.length - 2]?.role !== "tool") return undefined
  const first = last.content[0]
  return first?.type === "text" && first.text === TOOL_MEDIA_MARKER ? last.content : undefined
}

export function formatToolMediaPrompt(
  agent: ReplayAgent,
  results: readonly ExtractedToolResult[],
  media: UserContent,
  fit: (text: string) => string,
): AcpContentBlock[] {
  const record = results.map(
    (result) => `Tool ${result.isError ? "error" : "result"} (${result.toolCallId}):\n${fit(result.text)}`,
  )
  return coalesceTextBlocks([
    {
      type: "text",
      text: `These tool calls completed. Continue the user's request without repeating them.\n\n${record.join("\n\n")}`,
    },
    ...renderUserBlocks(agent, media),
  ])
}

export function renderToolOutput(output: LanguageModelV3ToolResultPart["output"]): { text: string; isError: boolean } {
  switch (output.type) {
    case "text":
      return { text: output.value, isError: false }
    case "error-text":
      return { text: output.value, isError: true }
    case "json":
      return { text: JSON.stringify(output.value), isError: false }
    case "error-json":
      return { text: JSON.stringify(output.value), isError: true }
    case "execution-denied":
      return { text: output.reason ?? "Tool execution denied by user.", isError: true }
    case "content":
      return {
        text: output.value.map((item) => (item.type === "text" ? item.text : `[${item.type}]`)).join("\n"),
        isError: false,
      }
    default:
      return { text: "", isError: false }
  }
}

function renderToolInput(input: unknown): string {
  return typeof input === "string" ? input : (JSON.stringify(input) ?? "")
}

/**
 * Approximate text size of the conversation as the agent holds it: tool results are capped at the inline
 * limit, and system messages and attachments are excluded.
 */
export function estimateHistoryChars(prompt: LanguageModelV3Prompt): number {
  let total = 0
  for (const msg of prompt) {
    if (msg.role === "system") continue
    for (const part of msg.content) {
      if (part.type === "text") total += part.text.length
      else if (part.type === "tool-call") total += renderToolInput(part.input).length
      else if (part.type === "tool-result") {
        total += Math.min(renderToolOutput(part.output).text.length, MAX_INLINE_RESULT_BYTES)
      }
    }
  }
  return total
}

export function nextStaleHistoryChars(stale: number, previousChars: number, currentChars: number): number {
  const drop = previousChars - currentChars
  return drop >= MIN_HISTORY_DROP_CHARS ? stale + drop : stale
}

export function shouldRebuildForStaleHistory(stale: number, currentChars: number): boolean {
  return stale >= REBUILD_STALE_CHARS && stale >= (currentChars + stale) * REBUILD_STALE_RATIO
}

/** Shortens `text` to at most `limit` UTF-8 bytes, keeping its start and end. */
export function truncateMiddle(text: string, limit: number): string {
  const bytes = Buffer.from(text)
  if (bytes.length <= limit) return text
  const marker = (omitted: number) => `\n[... ${omitted} bytes omitted from replay; run the tool again if needed ...]\n`
  const room = Math.max(0, limit - Buffer.byteLength(marker(bytes.length)))
  const inside = (at: number) => (bytes[at]! & 0xc0) === 0x80
  let head = Math.ceil(room * 0.7)
  let tail = bytes.length - (room - head)
  // Never cut a character in half.
  while (head > 0 && inside(head)) head--
  while (tail < bytes.length && inside(tail)) tail++
  return `${bytes.toString("utf8", 0, head)}${marker(tail - head)}${bytes.toString("utf8", tail)}`
}

/** `notice` is text to put before the messages. */
export function formatPrompt(
  agent: ReplayAgent,
  prompt: LanguageModelV3Prompt,
  sessionAlreadyInitialized: boolean,
  notice = "",
  lastReceived?: string,
): AcpContentBlock[] {
  if (!sessionAlreadyInitialized) {
    return withNotice(agent, notice, prompt, "Record of the conversation so far, including tools already run.")
  }
  // The agent holds the conversation up to its last reply, so send only what came after it.
  let tail = prompt.slice(prompt.findLastIndex((msg) => msg.role === "assistant") + 1)
  // Without a reply in between, that includes the message of a turn the user stopped.
  const received = tail.findLastIndex((msg) => msg.role === "user" && historyAnchor([msg])[0] === lastReceived)
  if (tail.slice(received + 1).some((msg) => msg.role !== "system")) tail = tail.slice(received + 1)
  if (tail.some((msg) => msg.role === "tool")) return formatResumedPrompt(agent, tail, notice)
  return coalesceTextBlocks([
    { type: "text", text: notice },
    ...tail.flatMap((msg) => (msg.role === "user" ? renderUserBlocks(agent, msg.content) : [])),
  ])
}

/** The next prompt after a gap: only what the agent missed since. */
export function formatResumedPrompt(agent: ReplayAgent, unseen: LanguageModelV3Prompt, notice: string): AcpContentBlock[] {
  return withNotice(
    agent,
    notice,
    unseen,
    "What happened since your last reply, including tools already run. You may remember parts of it.",
  )
}

function withNotice(agent: ReplayAgent, notice: string, prompt: LanguageModelV3Prompt, intro: string): AcpContentBlock[] {
  return coalesceTextBlocks([
    { type: "text", text: notice },
    ...renderReplay(agent, prompt, intro, Buffer.byteLength(notice)),
  ])
}

/** Earlier turns as a record, followed by the newest user message. */
function renderReplay(agent: ReplayAgent, prompt: LanguageModelV3Prompt, intro: string, usedBytes: number): AcpContentBlock[] {
  const blocks: AcpContentBlock[] = []
  // First turn in this ACP worker: replay earlier turns when resuming, switching or rebuilding mid-session.
  const nonSystem = prompt.filter((msg) => msg.role !== "system")
  const last = nonSystem[nonSystem.length - 1]
  const history = last?.role === "user" ? nonSystem.slice(0, -1) : nonSystem
  const suffixBlocks: AcpContentBlock[] =
    last?.role === "user"
      ? renderUserBlocks(agent, last.content)
      : last
        ? [
            {
              type: "text",
              text: "Continue the user's latest request from where this record ends. Do not repeat completed work.",
            },
          ]
        : []

  if (history.length > 0) {
    const historyOpen =
      `<opencode_history>\n${intro} Make new tool calls normally, never by writing them in this format.`
    const historyClose = "</opencode_history>"
    const overheadBytes =
      usedBytes +
      textBlocksByteLength(suffixBlocks) +
      Buffer.byteLength(historyOpen) +
      Buffer.byteLength(historyClose) +
      128
    const historyBudget = Math.max(0, agent.promptLimitBytes - overheadBytes)
    const historyBlocks = renderHistoryBlocks(agent, history, historyBudget)
    if (historyBlocks.length > 0) {
      blocks.push({ type: "text", text: historyOpen })
      blocks.push(...historyBlocks)
      blocks.push({ type: "text", text: historyClose })
    }
  }
  blocks.push(...suffixBlocks)

  return blocks
}

function textBlocksByteLength(blocks: readonly AcpContentBlock[]): number {
  let total = 0
  for (const block of blocks) {
    if (block.type === "text" && block.text) {
      total += Buffer.byteLength(block.text) + 2
    }
  }
  return total
}

function renderHistoryBlocks(agent: ReplayAgent, history: LanguageModelV3Prompt, maxBytes: number): AcpContentBlock[] {
  const entries: AcpContentBlock[][] = []
  let trailingToolStart = history.length
  while (trailingToolStart > 0 && history[trailingToolStart - 1]!.role === "tool") trailingToolStart--

  history.forEach((msg, index) => {
    if (msg.role === "user") {
      const userBlocks = renderUserBlocks(agent, msg.content)
      if (userBlocks.length > 0) entries.push([{ type: "text", text: "User:" }, ...userBlocks])
      return
    }
    if (msg.role === "system") return
    const entry: AcpContentBlock[] = []
    for (const part of msg.content) {
      if (part.type === "text" && part.text) {
        entry.push({ type: "text", text: `Assistant:\n${part.text}` })
      } else if (part.type === "tool-call") {
        const input = truncateMiddle(renderToolInput(part.input), REPLAY_TOOL_INPUT_BYTES)
        entry.push({ type: "text", text: `Tool called: ${toBridgeToolName(part.toolName)} (${part.toolCallId})\n${input}` })
      } else if (part.type === "tool-result") {
        const { text, isError } = renderToolOutput(part.output)
        const body = index >= trailingToolStart ? text : truncateMiddle(text, REPLAY_TOOL_RESULT_BYTES)
        entry.push({ type: "text", text: `Tool ${isError ? "error" : "result"} (${part.toolCallId}):\n${body}` })
      }
    }
    if (entry.length > 0) entries.push(entry)
  })

  if (entries.length === 0) return []

  const kept: AcpContentBlock[][] = []
  let usedBytes = 0
  let omittedCount = 0

  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!
    const entryBytes = textBlocksByteLength(entry)
    if (usedBytes + entryBytes <= maxBytes) {
      kept.push(entry)
      usedBytes += entryBytes
      continue
    }
    if (kept.length === 0 && maxBytes >= 512) {
      // Even the single newest history entry exceeds the budget; trim its text so the latest user message stays intact.
      const perBlockLimit = Math.max(256, Math.floor((maxBytes - 128) / Math.max(1, entry.length)) - 2)
      const trimmedEntry = entry.map((block) =>
        block.type === "text" ? { type: "text" as const, text: truncateMiddle(block.text, perBlockLimit) } : block,
      )
      // With very many blocks the minimum size per block adds up, so the oldest go.
      while (trimmedEntry.length > 1 && textBlocksByteLength(trimmedEntry) > maxBytes - 128) trimmedEntry.shift()
      kept.push(trimmedEntry)
      omittedCount = i
      break
    }
    omittedCount = i + 1
    break
  }

  kept.reverse()
  const blocks: AcpContentBlock[] = []
  if (omittedCount > 0) {
    blocks.push({
      type: "text",
      text: `[... ${omittedCount} earlier history message(s) omitted to stay within ${agent.name}'s prompt limit ...]`,
    })
  }
  for (const entry of kept) {
    blocks.push(...entry)
  }
  return blocks
}

function coalesceTextBlocks(blocks: readonly AcpContentBlock[]): AcpContentBlock[] {
  const merged: AcpContentBlock[] = []
  for (const block of blocks) {
    if (block.type === "text") {
      if (!block.text) continue
      const prev = merged[merged.length - 1]
      if (prev && prev.type === "text") {
        merged[merged.length - 1] = { type: "text", text: `${prev.text}\n\n${block.text}` }
      } else {
        merged.push(block)
      }
    } else {
      merged.push(block)
    }
  }
  return merged
}

const TEXT_MEDIA_TYPES = new Set([
  "application/json",
  "application/xml",
  "application/javascript",
  "application/typescript",
  "application/x-yaml",
  "application/yaml",
])

function isTextMediaType(mediaType: string): boolean {
  const base = mediaType.split(";")[0]?.trim().toLowerCase() ?? ""
  return base.startsWith("text/") || TEXT_MEDIA_TYPES.has(base)
}

function extractBase64Data(data: URL | Uint8Array | string): string | undefined {
  if (data instanceof Uint8Array) {
    return Buffer.from(data).toString("base64")
  }
  if (typeof data === "string") {
    const trimmed = data.trim()
    if (!trimmed) return undefined
    if (trimmed.startsWith("data:")) {
      const idx = trimmed.indexOf(";base64,")
      return idx !== -1 ? trimmed.slice(idx + ";base64,".length).replace(/\s+/g, "") : undefined
    }
    return trimmed.replace(/\s+/g, "")
  }
  if (data instanceof URL) {
    if (data.protocol === "data:") {
      const idx = data.href.indexOf(";base64,")
      return idx !== -1 ? data.href.slice(idx + ";base64,".length).replace(/\s+/g, "") : undefined
    }
    if (data.protocol === "file:") {
      try {
        return readFileSync(data).toString("base64")
      } catch {
        return undefined
      }
    }
  }
  return undefined
}

function renderUserBlocks(
  agent: ReplayAgent,
  content: Extract<LanguageModelV3Prompt[number], { role: "user" }>["content"],
): AcpContentBlock[] {
  const blocks: AcpContentBlock[] = []
  let textBuffer: string[] = []

  const flushText = () => {
    if (textBuffer.length === 0) return
    blocks.push({ type: "text", text: textBuffer.join("\n") })
    textBuffer = []
  }

  for (const part of content) {
    if (part.type === "text") {
      if (part.text) textBuffer.push(part.text)
      continue
    }
    if (part.type === "file") {
      const mediaType = agent.mediaType(part.mediaType || "application/octet-stream")
      const base64 = extractBase64Data(part.data)
      if (!base64) {
        const label = part.filename ? `${part.filename} (${mediaType})` : mediaType
        textBuffer.push(`[Attached file: ${label}]`)
        continue
      }

      flushText()
      if (mediaType.startsWith("image/")) {
        blocks.push({ type: "image", data: base64, mimeType: mediaType })
      } else if (mediaType.startsWith("audio/")) {
        blocks.push({ type: "audio", data: base64, mimeType: mediaType })
      } else {
        const uri = part.filename ? `file:///${encodeURI(part.filename)}` : "attachment://file"
        if (isTextMediaType(mediaType)) {
          blocks.push({
            type: "resource",
            resource: { uri, mimeType: mediaType, text: Buffer.from(base64, "base64").toString("utf8") },
          })
        } else {
          blocks.push({
            type: "resource",
            resource: { uri, mimeType: mediaType, blob: base64 },
          })
        }
      }
    }
  }

  flushText()
  return blocks
}

export function systemText(prompt: LanguageModelV3Prompt): string {
  return prompt.flatMap((msg) => (msg.role === "system" ? [msg.content] : [])).join("\n\n")
}
