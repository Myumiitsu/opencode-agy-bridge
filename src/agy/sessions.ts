import { readFileSync } from "node:fs"
import { restoreAudioType } from "../audio.ts"
import type { LanguageModelV3FunctionTool, LanguageModelV3Prompt, LanguageModelV3ToolResultPart } from "@ai-sdk/provider"
import type { AgyPluginOptions, EffortLevel } from "../constants.ts"
import { AgyAcpClient, type AcpContentBlock, type AcpPromptResult, type AcpUsage } from "./acp-client.ts"
import { resolveAgyBinary } from "./binary.ts"
import { resolveAgyModelId, type CatalogModel } from "./catalog.ts"
import { historyAnchor, messagesSince, ResumeStore, type ResumeStorage } from "./resume.ts"
import {
  computeToolCatalogSignature,
  formatToolCatalogChanges,
  formatToolCatalogForPrompt,
  OpenCodeToolBridge,
  toBridgeToolName,
  type BridgedToolCallEvent,
} from "./tool-bridge.ts"
import { MAX_INLINE_RESULT_BYTES } from "./tool-output.ts"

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
  cumulativeTurnUsage: AcpUsage | undefined
  pendingStepUsage: AcpUsage | undefined
  /** Last measured context size, for steps that get no usage event of their own. */
  lastContextUsed: number | undefined
  queuedToolCalls: BridgedToolCallEvent[]
  toolBatchTimer: ReturnType<typeof setTimeout> | undefined
  idleTimer: ReturnType<typeof setTimeout> | undefined
  initializedWithPrompt: boolean
  lastToolCatalogSignature: string
  lastTools: readonly LanguageModelV3FunctionTool[]
  /** Size of the history in OpenCode's previous request. */
  lastHistoryChars: number
  /** History OpenCode has since pruned or compressed, but which `agy` still holds. */
  staleHistoryChars: number
  /** Set on a worker that reopened a saved conversation: the messages `agy` has not seen yet. */
  unseen: LanguageModelV3Prompt | undefined
  /** Saves how far `agy` has got, called when a step completes. */
  saveProgress: ((finished: boolean) => void) | undefined
}

const DEFAULT_IDLE_MS = 10 * 60_000
const INTERRUPT_TIMEOUT_MS = 10_000
const MEDIA_INTERRUPT_REASON =
  "Interrupted to deliver media. Finished results are in the next message; repeat any other call."
/** First text of the user message OpenCode adds after tool results that returned images or PDFs. */
const TOOL_MEDIA_MARKER = "Attached media from tool result:"
const TOOL_BATCH_WINDOW_MS = 15

/** Ignore small shrinkage, such as reminders that plugins add to one request and drop from the next. */
const MIN_HISTORY_DROP_CHARS = 4_000
/** Rebuild once `agy` holds roughly 10K stale tokens that make up at least a fifth of its history. */
const REBUILD_STALE_CHARS = 40_000
const REBUILD_STALE_RATIO = 0.2

/** Limits for replaying older tool activity. The newest tool results are always replayed in full. */
const REPLAY_TOOL_INPUT_CHARS = 2_000
const REPLAY_TOOL_RESULT_CHARS = 8_000
/** `agy acp` truncates a single `<USER_REQUEST>` past 64 KiB, which clips the latest user message at the end. */
const MAX_INITIAL_PROMPT_BYTES = 60_000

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
  private readonly resumeStore: ResumeStore

  constructor(cwd: string, options: AgyPluginOptions, storage?: ResumeStorage) {
    this.cwd = cwd
    this.options = options
    this.resumeStore = new ResumeStore(storage)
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
      worker = await this.openWorker(request.sessionID, binary, request)
    }

    const toolResults = extractTrailingToolResults(request.prompt)
    const canResume =
      worker.inFlightTurn !== undefined &&
      (worker.bridge.hasPending() || worker.queuedToolCalls.length > 0) &&
      toolResults.length > 0

    // `agy` keeps its own copy of the conversation, so history that OpenCode compresses or prunes
    // stays in `agy`'s context until the worker is replaced and seeded with the shorter history.
    const historyChars = estimateHistoryChars(request.prompt)
    const staleChars = nextStaleHistoryChars(worker.staleHistoryChars, worker.lastHistoryChars, historyChars)
    // A turn that was just aborted may still be cancelling. Wait for it so this prompt can reuse the worker.
    const unfinished =
      worker.inFlightTurn !== undefined &&
      !canResume &&
      (worker.activeStep !== undefined || !(await this.interrupt(worker, "Aborted by user.")))

    const needsRebuild =
      shouldRebuildForStaleHistory(staleChars, historyChars) ||
      unfinished ||
      // Tool results with no paused call to receive them would otherwise be lost.
      (worker.initializedWithPrompt && !worker.unseen && !canResume && toolResults.length > 0)

    if (needsRebuild) {
      await this.retire(request.sessionID)
      if (shouldRebuildForStaleHistory(staleChars, historyChars)) this.resumeStore.forget(request.sessionID)
      worker = await this.openWorker(request.sessionID, binary, request)
    } else {
      worker.staleHistoryChars = staleChars
    }
    worker.lastHistoryChars = historyChars
    this.trackProgress(request.sessionID, worker, request)

    this.clearIdleTimer(worker)
    worker.bridge.setTools(request.tools)

    // Case 1: Resuming an in-flight ACP turn with new OpenCode tool-results.
    const media = extractToolMedia(request.prompt)
    let mediaPrompt: AcpContentBlock[] | undefined
    if (canResume && !needsRebuild && media) {
      // `agy` hides large MCP results, so media cannot answer the paused call. Stop that turn and
      // send the results and media as the next prompt of the same session, which keeps its cache.
      if (await this.interrupt(worker, MEDIA_INTERRUPT_REASON)) {
        mediaPrompt = formatToolMediaPrompt(toolResults, media, (text) => worker!.bridge.fit(text))
      } else {
        await this.retire(request.sessionID)
        worker = await this.openWorker(request.sessionID, binary, request)
        worker.lastHistoryChars = historyChars
        this.trackProgress(request.sessionID, worker, request)
      }
    } else if (canResume && !needsRebuild) {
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

    await worker.client.ensureModel(agyModelId, effort)
    const toolSig = computeToolCatalogSignature(request.tools)
    const toolsChanged = worker.initializedWithPrompt && toolSig !== worker.lastToolCatalogSignature
    const unseen = worker.unseen
    worker.unseen = undefined
    const promptBlocks =
      mediaPrompt ??
      (unseen
        ? formatResumedPrompt(unseen, toolsChanged ? request.tools : [])
        : formatPromptForAgy(request.prompt, worker.initializedWithPrompt, request.tools, toolsChanged, worker.lastTools))
    // A media prompt carries no tool notice, so leave the signature for the next regular prompt.
    if (!mediaPrompt) {
      worker.initializedWithPrompt = true
      worker.lastToolCatalogSignature = toolSig
      worker.lastTools = request.tools
    }

    await this.runStep(worker, request.emit, request.signal, () => {
      worker!.cumulativeTurnUsage = undefined
      worker!.pendingStepUsage = undefined
      const turn = worker!.client.prompt(promptBlocks, request.signal)
      worker!.inFlightTurn = turn
      turn.then(
        (result) => {
          worker!.inFlightTurn = undefined
          const finalDelta = diffTurnUsage(worker!.cumulativeTurnUsage, result.usage)
          if (result.usage) {
            worker!.cumulativeTurnUsage = mergeAcpUsage(worker!.cumulativeTurnUsage, result.usage)
          }
          const step = worker!.activeStep
          if (step && !step.settled) {
            step.settled = true
            worker!.activeStep = undefined
            if (result.stopReason !== "cancelled") worker!.saveProgress?.(true)
            const reason = result.stopReason === "max_tokens" ? "length" : "stop"
            const measured = accumulateStepUsage(step.latestUsage, finalDelta)
            step.emit({ type: "finish", reason, usage: stepUsageOrCarried(measured, worker!.lastContextUsed) })
            step.resolve()
          }
          worker!.cumulativeTurnUsage = undefined
          worker!.pendingStepUsage = undefined
          this.scheduleIdle(request.sessionID!, worker!)
        },
        (error) => {
          worker!.inFlightTurn = undefined
          worker!.cumulativeTurnUsage = undefined
          worker!.pendingStepUsage = undefined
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

  /** Cancels the in-flight turn but keeps the worker. Returns false if the worker is unusable. */
  private async interrupt(worker: WorkerEntry, reason: string): Promise<boolean> {
    const turn = worker.inFlightTurn
    // Cancel first so releasing paused tool calls cannot start another model request.
    worker.client.cancel()
    worker.bridge.cancelAll(reason)
    this.clearToolBatchTimer(worker)

    let timer: ReturnType<typeof setTimeout> | undefined
    const settled = await Promise.race([
      Promise.resolve(turn).then(
        () => true,
        () => true,
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), INTERRUPT_TIMEOUT_MS)
      }),
    ])
    clearTimeout(timer)

    worker.queuedToolCalls.length = 0
    worker.pendingStepUsage = undefined
    // The settled turn scheduled an idle timeout.
    this.clearIdleTimer(worker)
    return settled && worker.client.isAlive
  }

  /**
   * The user stopped the session. A turn paused on a tool call has no abort signal attached,
   * so cancel it here; otherwise its `agy` process would stay alive until the next prompt.
   */
  async interrupted(sessionID: string): Promise<void> {
    const worker = this.workers.get(sessionID)
    if (!worker || worker.activeStep) return
    if (worker.inFlightTurn && !(await this.interrupt(worker, "Aborted by user."))) {
      // A newer request may have replaced the worker while this one was cancelling.
      if (this.workers.get(sessionID) === worker) await this.retire(sessionID)
      return
    }
    this.scheduleIdle(sessionID, worker)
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
    // Cancel first so releasing paused tool calls cannot start another model request.
    if (worker.inFlightTurn) worker.client.cancel()
    worker.bridge.cancelAll("Session retired.")
    await Promise.allSettled([worker.client.stop(), worker.bridge.close()])
  }

  async disposeAll(): Promise<void> {
    const ids = [...this.workers.keys()]
    await Promise.allSettled(ids.map((id) => this.retire(id)))
    await this.resumeStore.flush()
  }

  /** The OpenCode session was deleted. */
  async forget(sessionID: string): Promise<void> {
    await this.retire(sessionID)
    this.resumeStore.forget(sessionID)
  }

  /** Starts a worker, reopening the conversation `agy` saved earlier when it still matches the history. */
  private async openWorker(sessionID: string, binaryPath: string, request: SessionRunRequest): Promise<WorkerEntry> {
    const record = await this.resumeStore.load(sessionID)
    if (!record) return this.createWorker(sessionID, binaryPath, request.tools)

    const historyChars = estimateHistoryChars(request.prompt)
    const staleChars = nextStaleHistoryChars(record.staleHistoryChars, record.historyChars, historyChars)
    const unseen = shouldRebuildForStaleHistory(staleChars, historyChars)
      ? undefined
      : messagesSince(request.prompt, record)
    // Until the next step completes, a failure must not lead back to this record.
    this.resumeStore.forget(sessionID)
    if (!unseen) return this.createWorker(sessionID, binaryPath, request.tools)

    const worker = await this.createWorker(sessionID, binaryPath, request.tools, record.agySessionId)
    if (worker.client.resumed) {
      worker.unseen = unseen
      worker.initializedWithPrompt = true
      worker.lastToolCatalogSignature = record.toolSignature
      worker.lastHistoryChars = historyChars
      worker.staleHistoryChars = staleChars
    }
    return worker
  }

  private trackProgress(sessionID: string, worker: WorkerEntry, request: SessionRunRequest): void {
    worker.saveProgress = (finished) => {
      const agySessionId = worker.client.agySessionId
      if (!agySessionId || this.workers.get(sessionID) !== worker) return
      this.resumeStore.save(sessionID, {
        agySessionId,
        anchor: historyAnchor(request.prompt),
        finished,
        historyChars: worker.lastHistoryChars,
        staleHistoryChars: worker.staleHistoryChars,
        toolSignature: worker.lastToolCatalogSignature,
      })
    }
  }

  private async createWorker(
    sessionID: string,
    binaryPath: string,
    tools: readonly LanguageModelV3FunctionTool[],
    resumeSessionId?: string,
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
      cumulativeTurnUsage: undefined,
      pendingStepUsage: undefined,
      lastContextUsed: undefined,
      queuedToolCalls: [],
      toolBatchTimer: undefined,
      idleTimer: undefined,
      initializedWithPrompt: false,
      lastToolCatalogSignature: "",
      lastTools: [],
      lastHistoryChars: 0,
      staleHistoryChars: 0,
      unseen: undefined,
      saveProgress: undefined,
    }

    client.setUpdateHandler((event) => {
      if (event.type === "usage") {
        if (event.usage.contextUsed) worker.lastContextUsed = event.usage.contextUsed
        const delta = diffTurnUsage(worker.cumulativeTurnUsage, event.usage)
        worker.cumulativeTurnUsage = mergeAcpUsage(worker.cumulativeTurnUsage, event.usage)
        if (!delta) return
        const step = worker.activeStep
        if (step && !step.settled) {
          step.latestUsage = accumulateStepUsage(step.latestUsage, delta)
        } else {
          worker.pendingStepUsage = accumulateStepUsage(worker.pendingStepUsage, delta)
        }
        return
      }
      const step = worker.activeStep
      if (!step || step.settled) return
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
      await client.start([bridge.mcpServerConfig()], resumeSessionId)
    } catch (error) {
      await Promise.allSettled([client.stop(), bridge.close()])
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
    worker.saveProgress?.(false)
    for (const call of batch) {
      step.emit({
        type: "tool-call",
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        input: call.input,
      })
    }
    step.emit({
      type: "finish",
      reason: "tool-calls",
      usage: stepUsageOrCarried(step.latestUsage, worker.lastContextUsed),
    })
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
        latestUsage: worker.pendingStepUsage,
        settled: false,
      }
      worker.pendingStepUsage = undefined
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

      // An already-aborted signal never fires the listener above.
      if (signal?.aborted) {
        onAbort()
        return
      }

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
    // A replaced worker can still settle its last turn; it must not retire its successor.
    if (this.workers.get(sessionID) !== worker) return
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

function formatToolMediaPrompt(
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
    ...renderUserBlocks(media),
  ])
}

function renderToolOutput(output: LanguageModelV3ToolResultPart["output"]): { text: string; isError: boolean } {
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
 * Approximate text size of the conversation as `agy` holds it: tool results are capped at the inline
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

function truncateMiddle(text: string, limit: number): string {
  if (text.length <= limit) return text
  const head = Math.ceil(limit * 0.7)
  const tail = limit - head
  return `${text.slice(0, head)}\n[... ${text.length - limit} characters omitted from replay; run the tool again if needed ...]\n${text.slice(-tail)}`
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

function deltaCounter(next: number | undefined, prev: number | undefined): number | undefined {
  if (next === undefined) return undefined
  return Math.max(0, next - (prev ?? 0))
}

function sumCounter(prev: number | undefined, next: number | undefined): number | undefined {
  if (prev === undefined) return next
  if (next === undefined) return prev
  return prev + next
}

/**
 * `agy acp` reports cumulative `turnUsage` across all LLM steps inside a single `session/prompt`
 * turn (including tool-call rounds), while `contextUsed` is point-in-time. Subtracting the
 * previous cumulative snapshot yields the true single-step token usage for OpenCode's meter.
 */
export function diffTurnUsage(
  prevCumulative: AcpUsage | undefined,
  nextCumulative: AcpUsage | undefined,
): AcpUsage | undefined {
  if (!nextCumulative) return undefined
  if (!prevCumulative) return nextCumulative

  const inputTokens = deltaCounter(nextCumulative.inputTokens, prevCumulative.inputTokens)
  const outputTokens = deltaCounter(nextCumulative.outputTokens, prevCumulative.outputTokens)
  const cachedReadTokens = deltaCounter(nextCumulative.cachedReadTokens, prevCumulative.cachedReadTokens)
  const cachedWriteTokens = deltaCounter(nextCumulative.cachedWriteTokens, prevCumulative.cachedWriteTokens)
  const thoughtTokens = deltaCounter(nextCumulative.thoughtTokens, prevCumulative.thoughtTokens)
  const totalTokens = deltaCounter(nextCumulative.totalTokens, prevCumulative.totalTokens)

  const hasPositiveDelta =
    (inputTokens ?? 0) > 0 ||
    (outputTokens ?? 0) > 0 ||
    (cachedReadTokens ?? 0) > 0 ||
    (cachedWriteTokens ?? 0) > 0 ||
    (thoughtTokens ?? 0) > 0 ||
    (totalTokens ?? 0) > 0

  if (!hasPositiveDelta) return undefined

  return {
    inputTokens,
    outputTokens,
    cachedReadTokens,
    cachedWriteTokens,
    thoughtTokens,
    totalTokens,
    contextUsed: nextCumulative.contextUsed ?? prevCumulative.contextUsed,
    contextSize: nextCumulative.contextSize ?? prevCumulative.contextSize,
  }
}

/**
 * Combines multiple internal LLM-call deltas that occur within a single OpenCode step
 * (e.g. if `agy` retries after a rejected built-in tool). Keeps the latest LLM call's
 * input/context counts so the context meter reflects actual occupancy, while summing outputs.
 */
export function accumulateStepUsage(
  prev: AcpUsage | undefined,
  next: AcpUsage | undefined,
): AcpUsage | undefined {
  if (!prev) return next
  if (!next) return prev
  return {
    inputTokens: next.inputTokens ?? prev.inputTokens,
    cachedReadTokens: next.cachedReadTokens ?? prev.cachedReadTokens,
    cachedWriteTokens: next.cachedWriteTokens ?? prev.cachedWriteTokens,
    outputTokens: sumCounter(prev.outputTokens, next.outputTokens),
    thoughtTokens: sumCounter(prev.thoughtTokens, next.thoughtTokens),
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
  previousTools: readonly LanguageModelV3FunctionTool[] = [],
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
    const catalog = formatToolCatalogChanges(previousTools, tools)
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

  blocks.push(...renderReplay(
    prompt,
    "Record of the conversation so far, including tools already run.",
    textBlocksByteLength(blocks),
  ))
  return coalesceTextBlocks(blocks)
}

/** The first prompt after reopening a saved conversation: only what `agy` missed since. */
function formatResumedPrompt(
  unseen: LanguageModelV3Prompt,
  changedTools: readonly LanguageModelV3FunctionTool[],
): AcpContentBlock[] {
  const notice = changedTools.length > 0 ? formatPromptForAgy([], true, changedTools, true) : []
  return coalesceTextBlocks([
    ...notice,
    ...renderReplay(
      unseen,
      "What happened since your last reply, including tools already run. You may remember parts of it.",
      textBlocksByteLength(notice),
    ),
  ])
}

/** Earlier turns as a record, followed by the newest user message. */
function renderReplay(prompt: LanguageModelV3Prompt, intro: string, usedBytes: number): AcpContentBlock[] {
  const blocks: AcpContentBlock[] = []
  // First turn in this ACP worker: replay earlier turns when resuming, switching or rebuilding mid-session.
  const nonSystem = prompt.filter((msg) => msg.role !== "system")
  const last = nonSystem[nonSystem.length - 1]
  const history = last?.role === "user" ? nonSystem.slice(0, -1) : nonSystem
  const suffixBlocks: AcpContentBlock[] =
    last?.role === "user"
      ? renderUserBlocks(last.content)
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
      `<opencode_history>\n${intro} Make new tool calls through MCP, never by writing them in this format.`
    const historyClose = "</opencode_history>"
    const overheadBytes =
      usedBytes +
      textBlocksByteLength(suffixBlocks) +
      Buffer.byteLength(historyOpen) +
      Buffer.byteLength(historyClose) +
      128
    const historyBudget = Math.max(0, MAX_INITIAL_PROMPT_BYTES - overheadBytes)
    const historyBlocks = renderHistoryBlocks(history, historyBudget)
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

function renderHistoryBlocks(history: LanguageModelV3Prompt, maxBytes: number): AcpContentBlock[] {
  const entries: AcpContentBlock[][] = []
  let trailingToolStart = history.length
  while (trailingToolStart > 0 && history[trailingToolStart - 1]!.role === "tool") trailingToolStart--

  history.forEach((msg, index) => {
    if (msg.role === "user") {
      const userBlocks = renderUserBlocks(msg.content)
      if (userBlocks.length > 0) entries.push([{ type: "text", text: "User:" }, ...userBlocks])
      return
    }
    if (msg.role === "system") return
    const entry: AcpContentBlock[] = []
    for (const part of msg.content) {
      if (part.type === "text" && part.text) {
        entry.push({ type: "text", text: `Assistant:\n${part.text}` })
      } else if (part.type === "tool-call") {
        const input = truncateMiddle(renderToolInput(part.input), REPLAY_TOOL_INPUT_CHARS)
        entry.push({ type: "text", text: `Tool called: ${toBridgeToolName(part.toolName)} (${part.toolCallId})\n${input}` })
      } else if (part.type === "tool-result") {
        const { text, isError } = renderToolOutput(part.output)
        const body = index >= trailingToolStart ? text : truncateMiddle(text, REPLAY_TOOL_RESULT_CHARS)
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
      const perBlockLimit = Math.max(256, Math.floor((maxBytes - 128) / Math.max(1, entry.length)))
      const trimmedEntry = entry.map((block) =>
        block.type === "text" ? { type: "text" as const, text: truncateMiddle(block.text, perBlockLimit) } : block,
      )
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
      text: `[... ${omittedCount} earlier history message(s) omitted to stay within agy's prompt limit ...]`,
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
      const mediaType = restoreAudioType(part.mediaType || "application/octet-stream")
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

/**
 * `agy` can request several tool rounds from one model call, so some OpenCode steps have no
 * usage of their own. Report the unchanged context size as cached input for those steps;
 * a finish without tokens leaves OpenCode's context meter with nothing to show.
 */
export function stepUsageOrCarried(
  measured: AcpUsage | undefined,
  lastContextUsed: number | undefined,
): AcpUsage | undefined {
  if (measured || !lastContextUsed) return measured
  return {
    inputTokens: 0,
    outputTokens: 0,
    cachedReadTokens: lastContextUsed,
    cachedWriteTokens: 0,
    thoughtTokens: 0,
    totalTokens: lastContextUsed,
    contextUsed: lastContextUsed,
  }
}
