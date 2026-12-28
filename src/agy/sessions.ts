import { readFileSync } from "node:fs"
import type { LanguageModelV3FunctionTool, LanguageModelV3Prompt } from "@ai-sdk/provider"
import type { AgyPluginOptions, EffortLevel } from "../constants.ts"
import { AgyAcpClient, type AcpContentBlock, type AcpPromptResult, type AcpUsage } from "./acp-client.ts"
import { resolveAgyBinary } from "./binary.ts"
import { resolveAgyModelId, type CatalogModel } from "./catalog.ts"
import {
  computeToolCatalogSignature,
  formatToolCatalogForPrompt,
  OpenCodeToolBridge,
  type BridgedToolCallEvent,
} from "./tool-bridge.ts"

export type StepEvent =
  | { readonly type: "text-delta"; readonly text: string }
  | { readonly type: "reasoning-delta"; readonly text: string }
  | { readonly type: "tool-call"; readonly toolCallId: string; readonly toolName: string; readonly input: string }
  | { readonly type: "finish"; readonly reason: "stop" | "tool-calls" | "length"; readonly usage?: AcpUsage }
  | { readonly type: "error"; readonly error: Error }

export interface SessionRunRequest {
  readonly sessionID?: string
  readonly modelId: string
  readonly effort?: EffortLevel
  readonly prompt: LanguageModelV3Prompt
  readonly tools: readonly LanguageModelV3FunctionTool[]
  readonly emit: (event: StepEvent) => void
  readonly signal?: AbortSignal
}

interface ActiveStep {
  readonly emit: (event: StepEvent) => void
  readonly resolve: () => void
  readonly reject: (error: Error) => void
  latestUsage: AcpUsage | undefined
  settled: boolean
}

interface WorkerEntry {
  readonly client: AgyAcpClient
  readonly bridge: OpenCodeToolBridge
  inFlightTurn: Promise<AcpPromptResult> | undefined
  activeStep: ActiveStep | undefined
  queuedToolCalls: BridgedToolCallEvent[]
  toolBatchTimer: ReturnType<typeof setTimeout> | undefined
  idleTimer: ReturnType<typeof setTimeout> | undefined
  initializedWithPrompt: boolean
  lastToolCatalogSignature: string
}

const DEFAULT_IDLE_MS = 10 * 60_000
const TOOL_BATCH_WINDOW_MS = 15

/**
 * Coordinates long-lived `agy acp` workers per OpenCode session so multi-step tool calls
 * seamlessly pause on `tools/call`, let OpenCode execute the tool under its permission
 * policy, and resume the exact same `agy` turn when OpenCode sends back the `tool-result`.
 */
export class AgySessionManager {
  private readonly workers = new Map<string, WorkerEntry>()
  private catalog: readonly CatalogModel[] = []
  private binaryPath: string | undefined

  private readonly cwd: string
  private readonly options: AgyPluginOptions

  constructor(cwd: string, options: AgyPluginOptions) {
    this.cwd = cwd
    this.options = options
  }

  setCatalog(models: readonly CatalogModel[], binaryPath?: string): void {
    this.catalog = models
    if (binaryPath) this.binaryPath = binaryPath
  }

  async run(request: SessionRunRequest): Promise<void> {
    const binary = this.binaryPath ?? resolveAgyBinary(this.options)?.path
    if (!binary) {
      throw new Error(
        "Antigravity CLI (`agy`) was not found. Install `agy` (or set `agyPath` in plugin options) and run `agy login`.",
      )
    }

    const { agyModelId, effort } = resolveAgyModelId(request.modelId, request.effort, this.catalog)

    // Stateless one-shot requests (e.g., title generation, no sessionID) use a disposable worker.
    if (!request.sessionID) {
      await this.runOneShot(binary, agyModelId, effort, request)
      return
    }

    let worker = this.workers.get(request.sessionID)
    if (worker && !worker.client.isAlive) {
      await this.retire(request.sessionID)
      worker = undefined
    }

    if (!worker) {
      worker = await this.createWorker(request.sessionID, binary, request.tools)
    }

    this.clearIdleTimer(worker)
    worker.bridge.setTools(request.tools)

    // Case 1: Resuming an in-flight ACP turn with new OpenCode tool-results.
    const toolResults = extractTrailingToolResults(request.prompt)
    if (worker.inFlightTurn && (worker.bridge.hasPending() || worker.queuedToolCalls.length > 0) && toolResults.length > 0) {
      await this.runStep(worker, request.emit, request.signal, () => {
        for (const result of toolResults) {
          worker!.bridge.resolveToolResult(result.toolCallId, result.text, result.isError)
        }
        if (worker!.queuedToolCalls.length > 0) {
          this.flushQueuedToolCalls(worker!)
        }
      })
      return
    }

    // If a stale in-flight turn exists without matching tool results, reset the worker cleanly.
    if (worker.inFlightTurn) {
      await this.retire(request.sessionID)
      worker = await this.createWorker(request.sessionID, binary, request.tools)
      worker.bridge.setTools(request.tools)
    }

    await worker.client.ensureModel(agyModelId, effort)
    const toolSig = computeToolCatalogSignature(request.tools)
    const toolsChanged = worker.initializedWithPrompt && toolSig !== worker.lastToolCatalogSignature
    const promptBlocks = formatPromptForAgy(
      request.prompt,
      worker.initializedWithPrompt,
      request.tools,
      toolsChanged,
    )
    worker.initializedWithPrompt = true
    worker.lastToolCatalogSignature = toolSig

    await this.runStep(worker, request.emit, request.signal, () => {
      const turn = worker!.client.prompt(promptBlocks, request.signal)
      worker!.inFlightTurn = turn
      turn.then(
        (result) => {
          worker!.inFlightTurn = undefined
          const step = worker!.activeStep
          if (step && !step.settled) {
            step.settled = true
            worker!.activeStep = undefined
            const reason = result.stopReason === "max_tokens" ? "length" : "stop"
            step.emit({ type: "finish", reason, usage: mergeAcpUsage(step.latestUsage, result.usage) })
            step.resolve()
          }
          this.scheduleIdle(request.sessionID!, worker!)
        },
        (error) => {
          worker!.inFlightTurn = undefined
          const err = error instanceof Error ? error : new Error(String(error))
          const step = worker!.activeStep
          if (step && !step.settled) {
            step.settled = true
            worker!.activeStep = undefined
            step.reject(err)
          }
        },
      )
    })
  }

  idle(sessionID: string): void {
    const worker = this.workers.get(sessionID)
    if (worker && !worker.inFlightTurn) {
      this.scheduleIdle(sessionID, worker)
    }
  }

  async retire(sessionID: string): Promise<void> {
    const worker = this.workers.get(sessionID)
    if (!worker) return
    this.workers.delete(sessionID)
    this.clearIdleTimer(worker)
    this.clearToolBatchTimer(worker)
    worker.queuedToolCalls.length = 0
    worker.bridge.cancelAll("Session retired.")
    await Promise.allSettled([worker.client.stop(), worker.bridge.close()])
  }

  async disposeAll(): Promise<void> {
    const ids = [...this.workers.keys()]
    await Promise.allSettled(ids.map((id) => this.retire(id)))
  }

  private async createWorker(
    sessionID: string,
    binaryPath: string,
    tools: readonly LanguageModelV3FunctionTool[],
  ): Promise<WorkerEntry> {
    const bridge = new OpenCodeToolBridge()
    bridge.setTools(tools)
    await bridge.start()

    const client = new AgyAcpClient(binaryPath, this.cwd, this.options)
    const worker: WorkerEntry = {
      client,
      bridge,
      inFlightTurn: undefined,
      activeStep: undefined,
      queuedToolCalls: [],
      toolBatchTimer: undefined,
      idleTimer: undefined,
      initializedWithPrompt: false,
      lastToolCatalogSignature: "",
    }

    client.setUpdateHandler((event) => {
      const step = worker.activeStep
      if (!step || step.settled) return
      if (event.type === "usage") {
        step.latestUsage = mergeAcpUsage(step.latestUsage, event.usage)
        return
      }
      step.emit(event)
    })

    bridge.setToolCallHandler((call) => {
      worker.queuedToolCalls.push(call)
      if (!worker.activeStep || worker.activeStep.settled) return
      if (!worker.toolBatchTimer) {
        worker.toolBatchTimer = setTimeout(() => {
          worker.toolBatchTimer = undefined
          this.flushQueuedToolCalls(worker)
        }, TOOL_BATCH_WINDOW_MS)
        worker.toolBatchTimer.unref?.()
      }
    })

    try {
      await client.start([bridge.mcpServerConfig()])
    } catch (error) {
      await bridge.close()
      throw error
    }

    this.workers.set(sessionID, worker)
    return worker
  }

  private flushQueuedToolCalls(worker: WorkerEntry): void {
    this.clearToolBatchTimer(worker)
    const step = worker.activeStep
    if (!step || step.settled || worker.queuedToolCalls.length === 0) return
    const batch = worker.queuedToolCalls.splice(0, worker.queuedToolCalls.length)
    step.settled = true
    worker.activeStep = undefined
    for (const call of batch) {
      step.emit({
        type: "tool-call",
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        input: call.input,
      })
    }
    step.emit({ type: "finish", reason: "tool-calls", usage: step.latestUsage })
    step.resolve()
  }

  private clearToolBatchTimer(worker: WorkerEntry): void {
    if (worker.toolBatchTimer) {
      clearTimeout(worker.toolBatchTimer)
      worker.toolBatchTimer = undefined
    }
  }

  private runStep(
    worker: WorkerEntry,
    emit: (event: StepEvent) => void,
    signal: AbortSignal | undefined,
    trigger: () => void,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let cleanedUp = false
      const cleanup = () => {
        if (cleanedUp) return
        cleanedUp = true
        signal?.removeEventListener("abort", onAbort)
      }

      const step: ActiveStep = {
        emit,
        resolve: () => {
          cleanup()
          resolve()
        },
        reject: (error: Error) => {
          cleanup()
          reject(error)
        },
        latestUsage: undefined,
        settled: false,
      }
      worker.activeStep = step

      const onAbort = () => {
        if (step.settled) return
        step.settled = true
        worker.activeStep = undefined
        this.clearToolBatchTimer(worker)
        worker.queuedToolCalls.length = 0
        worker.bridge.cancelAll("Aborted by user.")
        worker.client.cancel()
        cleanup()
        reject(new Error("Aborted"))
      }
      signal?.addEventListener("abort", onAbort, { once: true })

      try {
        trigger()
      } catch (error) {
        if (!step.settled) {
          step.settled = true
          worker.activeStep = undefined
          step.reject(error instanceof Error ? error : new Error(String(error)))
        }
      }
    })
  }

  private async runOneShot(
    binaryPath: string,
    agyModelId: string,
    effort: EffortLevel,
    request: SessionRunRequest,
  ): Promise<void> {
    const client = new AgyAcpClient(binaryPath, this.cwd, this.options)
    let latestUsage: AcpUsage | undefined
    client.setUpdateHandler((event) => {
      if (event.type === "usage") {
        latestUsage = mergeAcpUsage(latestUsage, event.usage)
        return
      }
      request.emit(event)
    })
    try {
      await client.start([])
      await client.ensureModel(agyModelId, effort)
      const promptBlocks = formatPromptForAgy(request.prompt, false, false)
      const result = await client.prompt(promptBlocks, request.signal)
      request.emit({
        type: "finish",
        reason: result.stopReason === "max_tokens" ? "length" : "stop",
        usage: mergeAcpUsage(latestUsage, result.usage),
      })
    } finally {
      await client.stop()
    }
  }

  private clearIdleTimer(worker: WorkerEntry): void {
    if (worker.idleTimer) {
      clearTimeout(worker.idleTimer)
      worker.idleTimer = undefined
    }
  }

  private scheduleIdle(sessionID: string, worker: WorkerEntry): void {
    this.clearIdleTimer(worker)
    const timeoutMs = this.options.idleTimeoutMs ?? DEFAULT_IDLE_MS
    worker.idleTimer = setTimeout(() => {
      void this.retire(sessionID)
    }, timeoutMs)
    worker.idleTimer.unref?.()
  }
}

export interface ExtractedToolResult {
  readonly toolCallId: string
  readonly text: string
  readonly isError: boolean
}

export function extractTrailingToolResults(prompt: LanguageModelV3Prompt): ExtractedToolResult[] {
  const results: ExtractedToolResult[] = []
  for (let i = prompt.length - 1; i >= 0; i--) {
    const msg = prompt[i]!
    if (msg.role !== "tool") break
    const msgResults: ExtractedToolResult[] = []
    for (const part of msg.content) {
      if (part.type !== "tool-result") continue
      const output = part.output
      let text = ""
      let isError = false
      if (output.type === "text") {
        text = output.value
      } else if (output.type === "error-text") {
        text = output.value
        isError = true
      } else if (output.type === "json") {
        text = JSON.stringify(output.value)
      } else if (output.type === "error-json") {
        text = JSON.stringify(output.value)
        isError = true
      } else if (output.type === "execution-denied") {
        text = output.reason ?? "Tool execution denied by user."
        isError = true
      } else if (output.type === "content") {
        text = output.value
          .map((item) => (item.type === "text" ? item.text : `[${item.type}]`))
          .join("\n")
      }
      msgResults.push({ toolCallId: part.toolCallId, text, isError })
    }
    results.unshift(...msgResults)
  }
  return results
}

function mergeAcpUsage(prev: AcpUsage | undefined, next: AcpUsage | undefined): AcpUsage | undefined {
  if (!prev) return next
  if (!next) return prev
  return {
    inputTokens: next.inputTokens ?? prev.inputTokens,
    outputTokens: next.outputTokens ?? prev.outputTokens,
    cachedReadTokens: next.cachedReadTokens ?? prev.cachedReadTokens,
    cachedWriteTokens: next.cachedWriteTokens ?? prev.cachedWriteTokens,
    thoughtTokens: next.thoughtTokens ?? prev.thoughtTokens,
    totalTokens: next.totalTokens ?? prev.totalTokens,
    contextUsed: next.contextUsed ?? prev.contextUsed,
    contextSize: next.contextSize ?? prev.contextSize,
  }
}

export function formatPromptForAgy(
  prompt: LanguageModelV3Prompt,
  sessionAlreadyInitialized: boolean,
  toolsOrHasTools: boolean | readonly LanguageModelV3FunctionTool[],
  toolsChanged = false,
): AcpContentBlock[] {
  const blocks: AcpContentBlock[] = []
  const tools = Array.isArray(toolsOrHasTools) ? toolsOrHasTools : []
  const hasOpenCodeTools = Array.isArray(toolsOrHasTools) ? tools.length > 0 : Boolean(toolsOrHasTools)

  if (!sessionAlreadyInitialized) {
    const systemTexts = prompt
      .filter((msg) => msg.role === "system")
      .map((msg) => msg.content.trim())
      .filter(Boolean)

    if (systemTexts.length > 0) {
      blocks.push({ type: "text", text: `<opencode_system>\n${systemTexts.join("\n\n")}\n</opencode_system>` })
    }

    if (hasOpenCodeTools) {
      const catalog = formatToolCatalogForPrompt(tools)
      const toolGuide = catalog
        ? `Use ONLY the MCP tools provided by the \`opencode\` MCP server for workspace file access, shell commands, and external MCP integrations. Never use built-in local tools directly.\n\n<opencode_tools>\nCall these via \`call_mcp_tool\` with \`ServerName: "opencode"\` and \`ToolName: "<name>"\`. Use these exact parameter names directly instead of guessing or reading schema files:\n${catalog}\n</opencode_tools>`
        : "Use ONLY the MCP tools provided by the `opencode` MCP server for workspace file access, shell commands, and external MCP integrations. Never use built-in local tools directly."
      blocks.push({ type: "text", text: toolGuide })
    }
  } else if (toolsChanged && tools.length > 0) {
    const catalog = formatToolCatalogForPrompt(tools)
    if (catalog) {
      blocks.push({
        type: "text",
        text: `<opencode_tools_updated>\nAvailable \`opencode\` MCP tools updated (call via \`call_mcp_tool\` with \`ServerName: "opencode"\`):\n${catalog}\n</opencode_tools_updated>`,
      })
    }
  }

  // If the ACP session already holds conversation state, send only the latest user message.
  if (sessionAlreadyInitialized) {
    for (let i = prompt.length - 1; i >= 0; i--) {
      const msg = prompt[i]!
      if (msg.role === "user") {
        blocks.push(...renderUserBlocks(msg.content))
        break
      }
    }
    return coalesceTextBlocks(blocks)
  }

  // First turn in this ACP worker: include prior non-system turns if resuming/switching mid-session.
  const nonSystem = prompt.filter((msg) => msg.role !== "system")
  if (nonSystem.length === 1 && nonSystem[0]?.role === "user") {
    blocks.push(...renderUserBlocks(nonSystem[0].content))
  } else if (nonSystem.length > 0) {
    for (const msg of nonSystem) {
      if (msg.role === "user") {
        const userBlocks = renderUserBlocks(msg.content)
        if (userBlocks.length === 0) continue
        const first = userBlocks[0]!
        if (first.type === "text") {
          blocks.push({ type: "text", text: `User:\n${first.text}` }, ...userBlocks.slice(1))
        } else {
          blocks.push({ type: "text", text: "User:" }, ...userBlocks)
        }
      } else if (msg.role === "assistant") {
        const text = msg.content
          .map((part) => (part.type === "text" ? part.text : ""))
          .filter(Boolean)
          .join("\n")
        if (text) blocks.push({ type: "text", text: `Assistant:\n${text}` })
      }
    }
  }

  return coalesceTextBlocks(blocks)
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
      const mediaType = part.mediaType || "application/octet-stream"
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
