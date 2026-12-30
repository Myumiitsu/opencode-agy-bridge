import { createHash } from "node:crypto"
import type { LanguageModelV3Prompt } from "@ai-sdk/provider"

/** Where the agent's saved copy of a conversation stands. Holds IDs, sizes and hashes, never message text. */
export interface ResumeRecord {
  readonly agentSessionId: string
  /** Hashes of the last messages the agent had received. */
  readonly anchor: readonly string[]
  /** The turn finished, so the agent also holds the reply that follows the anchor. */
  readonly finished: boolean
  readonly historyChars: number
  readonly staleHistoryChars: number
  readonly toolSignature: string
  /** Hashes of the tools the agent last heard about, by name. Missing in older records. */
  readonly tools?: Readonly<Record<string, string>>
}

/** The part of OpenCode's plugin storage used here. */
export interface ResumeStorage {
  get(key: string): Promise<unknown>
  set(key: string, value: any): Promise<unknown>
  remove(key: string): Promise<unknown>
}

const KEY_PREFIX = "session:"
const ANCHOR_MESSAGES = 3
/** Plugins append notes to messages and trim old results, so only the start and the call IDs identify one. */
const KEY_TEXT_CHARS = 64

export class ResumeStore {
  private readonly storage: ResumeStorage | undefined
  private queue: Promise<unknown> = Promise.resolve()

  constructor(storage: ResumeStorage | undefined) {
    this.storage = storage
  }

  async load(sessionID: string): Promise<ResumeRecord | undefined> {
    await this.queue
    const raw = await this.storage?.get(KEY_PREFIX + sessionID).catch(() => undefined)
    // Records written before the rename use `agySessionId`.
    const record =
      raw && typeof raw === "object" && "agySessionId" in raw ? { ...raw, agentSessionId: raw.agySessionId } : raw
    return isRecord(record) ? record : undefined
  }

  save(sessionID: string, record: ResumeRecord): void {
    this.enqueue((storage) => storage.set(KEY_PREFIX + sessionID, { ...record, anchor: [...record.anchor] }))
  }

  forget(sessionID: string): void {
    this.enqueue((storage) => storage.remove(KEY_PREFIX + sessionID))
  }

  /** Waits for writes, so a reloaded plugin reads the newest record. */
  async flush(): Promise<void> {
    await this.queue
  }

  private enqueue(write: (storage: ResumeStorage) => Promise<unknown>): void {
    const storage = this.storage
    if (!storage) return
    // Losing a record only costs a history replay, so storage errors must not fail the turn.
    this.queue = this.queue.then(() => write(storage)).catch(() => {})
  }
}

function isRecord(raw: unknown): raw is ResumeRecord {
  if (!raw || typeof raw !== "object") return false
  const item = raw as Partial<ResumeRecord>
  return (
    typeof item.agentSessionId === "string" &&
    Array.isArray(item.anchor) &&
    item.anchor.length > 0 &&
    typeof item.finished === "boolean" &&
    typeof item.historyChars === "number" &&
    typeof item.staleHistoryChars === "number" &&
    typeof item.toolSignature === "string"
  )
}

function messageKey(msg: LanguageModelV3Prompt[number]): string {
  const hash = createHash("sha256").update(msg.role)
  if (typeof msg.content !== "string") {
    let text: string | undefined
    for (const part of msg.content) {
      if (part.type === "tool-call" || part.type === "tool-result") hash.update(`\0${part.toolCallId}`)
      else if (part.type === "text") text ??= part.text.trim().slice(0, KEY_TEXT_CHARS)
    }
    hash.update(`\0${text ?? ""}`)
  }
  return hash.digest("hex").slice(0, 16)
}

const conversation = (prompt: LanguageModelV3Prompt) => prompt.filter((msg) => msg.role !== "system")

export function historyAnchor(prompt: LanguageModelV3Prompt): string[] {
  return conversation(prompt).slice(-ANCHOR_MESSAGES).map(messageKey)
}

/**
 * The messages the agent has not seen yet, or undefined if the saved point is no longer in the history
 * (for example after a revert) or nothing follows it. the agent must then start from a full replay.
 */
export function messagesSince(prompt: LanguageModelV3Prompt, record: ResumeRecord): LanguageModelV3Prompt | undefined {
  const messages = conversation(prompt)
  const keys = messages.map(messageKey)
  const size = record.anchor.length
  for (let end = keys.length; end >= size; end--) {
    if (!record.anchor.every((key, i) => keys[end - size + i] === key)) continue
    // A short anchor is the whole conversation, so it can only match at the start.
    if (size < ANCHOR_MESSAGES && end !== size) continue
    const rest = messages.slice(end)
    if (record.finished && rest[0]?.role === "assistant") rest.shift()
    return rest.length > 0 ? rest : undefined
  }
  return undefined
}
