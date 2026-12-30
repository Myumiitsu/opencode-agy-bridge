import { readFileSync } from "node:fs"
import { restoreAudioType } from "../audio.ts"
import type { LanguageModelV3FunctionTool, LanguageModelV3Prompt, LanguageModelV3ToolResultPart } from "@ai-sdk/provider"
import type { AgyPluginOptions, EffortLevel } from "../constants.ts"
import type { Authorize, Verdict } from "../permissions.ts"
import { AgyAcpClient, type AgyToolCall, type AcpContentBlock, type AcpPromptResult, type AcpUsage } from "./acp-client.ts"
import { resolveAgyBinary } from "./binary.ts"
import { resolveAgyModelId, type CatalogModel } from "./catalog.ts"
import { AgyCustomization, describeTools, personalInstructions, systemText } from "./customization.ts"
import { EDIT_TOOLS, isOpenCodeTool, toOpenCodeDisplay, toolsForAgy, type NativeToolUpdate } from "./native-tools.ts"
import { historyAnchor, messagesSince, ResumeStore, type ResumeStorage } from "./resume.ts"
import {
  computeToolCatalogSignature,
  formatToolCatalogChanges,
  OpenCodeToolBridge,
  toBridgeToolName,
  toolCatalogHashes,
  type BridgedToolCallEvent,
} from "./tool-bridge.ts"
import { MAX_INLINE_RESULT_BYTES } from "./tool-output.ts"

export type StepEvent =
  | { readonly type: "text-delta"; readonly text: string }
  | { readonly type: "reasoning-delta"; readonly text: string }
  | { readonly type: "tool-call"; readonly toolCallId: string; readonly toolName: string; readonly input: string }
  /** A tool that `agy` runs itself, shown in OpenCode. */
  | { readonly type: "native-call"; readonly toolCallId: string; readonly toolName: string; readonly input: string }
  | {
      readonly type: "native-result"
      readonly toolCallId: string
      readonly toolName: string
      readonly output: string
      readonly isError: boolean
    }
  | { readonly type: "finish"; readonly reason: "stop" | "tool-calls" | "length"; readonly usage?: AcpUsage }
  | { readonly type: "error"; readonly error: Error }

/** What the plugin needs from OpenCode. Without `authorize`, every tool of `agy`'s own is refused. */
export interface SessionHost {
  readonly storage?: ResumeStorage
  readonly authorize?: Authorize
  /** The prompt of an OpenCode agent such as `explore` or one the user defined, if it has one. */
  readonly agentPrompt?: (agent: string) => Promise<string | undefined>
  /** `agy` reported the size of a model's context window. */
  readonly onContextSize?: (modelId: string, size: number) => void
}

export interface SessionRunRequest {
  readonly sessionID?: string
  readonly agent?: string
  readonly isTitle?: boolean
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

interface NativeCall {
  readonly toolName: string
  /** Whether a step should wait for this call before it hands other calls to OpenCode. */
  readonly holdsStep: boolean
  done: boolean
}

interface WorkerEntry {
  readonly client: AgyAcpClient
  readonly bridge: OpenCodeToolBridge
  readonly customization: AgyCustomization
  /** Calls of `agy`'s own tools in this turn, by call ID. */
  readonly nativeCalls: Map<string, NativeCall>
  /** OpenCode's answers for those calls. */
  readonly verdicts: Map<string, Promise<Verdict>>
  readonly allowed: Set<string>
  /** Aborted when the turn is cancelled, to withdraw open permission questions. */
  checks: AbortController
  /** The turn was cancelled; whatever `agy` still sends for it is ignored. */
  cancelled: boolean
  /** The user sent a message while `agy` works, so end the step after the current tool. */
  steered: boolean
  /** Events that arrived while OpenCode was running a tool, for the next step. */
  betweenSteps: StepEvent[]
  inFlightTurn: Promise<AcpPromptResult> | undefined
  activeStep: ActiveStep | undefined
  cumulativeTurnUsage: AcpUsage | undefined
  pendingStepUsage: AcpUsage | undefined
  /** Last measured context size, for steps that get no usage event of their own. */
  lastContextUsed: number | undefined
  /** The model of the current turn. */
  modelId: string
  queuedToolCalls: BridgedToolCallEvent[]
  toolBatchTimer: ReturnType<typeof setTimeout> | undefined
  idleTimer: ReturnType<typeof setTimeout> | undefined
  initializedWithPrompt: boolean
  lastToolCatalogSignature: string
  lastToolHashes: Readonly<Record<string, string>>
  /** Size of the history in OpenCode's previous request. */
  lastHistoryChars: number
  /** History OpenCode has since pruned or compressed, but which `agy` still holds. */
  staleHistoryChars: number
  /** Identifies the newest message `agy` received, which a stopped turn leaves without a reply. */
  lastReceived: string | undefined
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
/** How long OpenCode's tools wait for `agy`'s own tools from the same round, so one step shows both. */
const NATIVE_WAIT_MS = 20_000
const STEP_HOLDING_TOOLS = new Set(["read_file", "write_file", "edit_file", "run_command", "search_web"])

/** Ignore small shrinkage, such as reminders that plugins add to one request and drop from the next. */
const MIN_HISTORY_DROP_CHARS = 4_000
/** Rebuild once `agy` holds roughly 10K stale tokens that make up at least a fifth of its history. */
const REBUILD_STALE_CHARS = 40_000
const REBUILD_STALE_RATIO = 0.2

/** Limits for replaying older tool activity. The newest tool results are always replayed in full. */
const REPLAY_TOOL_INPUT_BYTES = 2_000
const REPLAY_TOOL_RESULT_BYTES = 8_000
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
  private readonly host: SessionHost
  private readonly resumeStore: ResumeStore

  constructor(cwd: string, options: AgyPluginOptions, host: SessionHost = {}) {
    this.cwd = cwd
    this.options = options
    this.host = host
    this.resumeStore = new ResumeStore(host.storage)
  }

  setCatalog(models: readonly CatalogModel[], binaryPath?: string): void {
    this.catalog = models
    if (binaryPath) this.binaryPath = binaryPath
  }

  async run(input: SessionRunRequest): Promise<void> {
    const request = { ...input, tools: describeTools(toolsForAgy(input.tools), input.prompt) }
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
      toolResults.some((result) => worker!.bridge.isPending(result.toolCallId))

    // `agy` keeps its own copy of the conversation, so history that OpenCode compresses or prunes
    // stays in `agy`'s context until the worker is replaced and seeded with the shorter history.
    const historyChars = estimateHistoryChars(request.prompt)
    const staleChars = nextStaleHistoryChars(worker.staleHistoryChars, worker.lastHistoryChars, historyChars)
    // A turn that was just aborted may still be cancelling. Wait for it so this prompt can reuse the worker.
    const unfinished =
      worker.inFlightTurn !== undefined &&
      !canResume &&
      (worker.activeStep !== undefined || !(await this.interrupt(worker, "Aborted by user.")))

    const needsRebuild = shouldRebuildForStaleHistory(staleChars, historyChars) || unfinished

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
    worker.modelId = request.modelId
    worker.steered = false
    worker.bridge.setTools(request.tools)
    await this.writeInstructions(worker, request)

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
        worker.modelId = request.modelId
        await this.writeInstructions(worker, request)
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

    try {
      await worker.client.ensureModel(agyModelId, effort)
    } catch (error) {
      // No turn will start to schedule the idle timeout.
      this.releaseIdle(request.sessionID, worker)
      throw error
    }
    const toolSig = computeToolCatalogSignature(request.tools)
    const toolsChanged = worker.initializedWithPrompt && toolSig !== worker.lastToolCatalogSignature
    const changes = toolsChanged ? formatToolCatalogChanges(worker.lastToolHashes, request.tools) : ""
    const notice = changes ? `The tools of the \`opencode\` MCP server changed. Call new ones with \`call_mcp_tool\`.\n${changes}` : ""
    const unseen = worker.unseen
    worker.unseen = undefined
    const promptBlocks =
      mediaPrompt ??
      (unseen
        ? formatResumedPrompt(unseen, notice)
        : formatPromptForAgy(request.prompt, worker.initializedWithPrompt, notice, worker.lastReceived))
    worker.lastReceived = historyAnchor(request.prompt).at(-1)
    // A media prompt carries no tool notice, so leave the signature for the next regular prompt.
    if (!mediaPrompt) {
      worker.initializedWithPrompt = true
      worker.lastToolCatalogSignature = toolSig
      worker.lastToolHashes = toolCatalogHashes(request.tools)
    }

    await this.runStep(worker, request.emit, request.signal, () => {
      worker!.cumulativeTurnUsage = undefined
      worker!.pendingStepUsage = undefined
      worker!.cancelled = false
      worker!.nativeCalls.clear()
      worker!.verdicts.clear()
      worker!.allowed.clear()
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
          if (step) {
            step.latestUsage = accumulateStepUsage(step.latestUsage, finalDelta)
            if (result.stopReason !== "cancelled") worker!.saveProgress?.(true)
            this.finishStep(worker!, result.stopReason === "max_tokens" ? "length" : "stop")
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
          this.releaseIdle(request.sessionID!, worker!)
        },
      )
    })
  }

  /** Cancels the in-flight turn but keeps the worker. Returns false if the worker is unusable. */
  private async interrupt(worker: WorkerEntry, reason: string): Promise<boolean> {
    const turn = worker.inFlightTurn
    this.cancelTurn(worker, reason)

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

    worker.pendingStepUsage = undefined
    // The settled turn scheduled an idle timeout.
    this.clearIdleTimer(worker)
    return settled && worker.client.isAlive
  }

  /** Tells `agy` to stop and withdraws everything that waits for an answer. */
  private cancelTurn(worker: WorkerEntry, reason: string): void {
    worker.cancelled = true
    // Cancel first so releasing paused tool calls cannot start another model request.
    worker.client.cancel()
    worker.bridge.cancelAll(reason)
    worker.checks.abort()
    worker.checks = new AbortController()
    this.clearToolBatchTimer(worker)
    worker.queuedToolCalls.length = 0
    worker.betweenSteps.length = 0
  }

  /** The user sent a message that should reach the model as soon as the current tool ends. */
  steer(sessionID: string): void {
    const worker = this.workers.get(sessionID)
    if (!worker?.activeStep) return
    worker.steered = true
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
    if (worker.inFlightTurn) this.cancelTurn(worker, "Session retired.")
    await Promise.allSettled([worker.client.stop(), worker.bridge.close()])
    worker.customization.remove()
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
      worker.lastToolHashes = record.tools ?? {}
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
        tools: worker.lastToolHashes,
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

    const customization = new AgyCustomization({ url: bridge.url, token: bridge.token })
    const check = (call: AgyToolCall) => this.check(sessionID, worker, call)
    bridge.setPermissionHandler(check)
    const client = new AgyAcpClient(binaryPath, this.cwd, this.options, {
      customizationDir: customization.dir,
      // The hook has normally answered for this call already.
      approve: async (call) => (await (worker.verdicts.get(call.id) ?? check(call))).decision === "allow",
    })
    const worker: WorkerEntry = {
      client,
      bridge,
      customization,
      nativeCalls: new Map(),
      verdicts: new Map(),
      allowed: new Set(),
      checks: new AbortController(),
      cancelled: false,
      steered: false,
      betweenSteps: [],
      inFlightTurn: undefined,
      activeStep: undefined,
      cumulativeTurnUsage: undefined,
      pendingStepUsage: undefined,
      lastContextUsed: undefined,
      modelId: "",
      queuedToolCalls: [],
      toolBatchTimer: undefined,
      idleTimer: undefined,
      initializedWithPrompt: false,
      lastToolCatalogSignature: "",
      lastToolHashes: {},
      lastHistoryChars: 0,
      staleHistoryChars: 0,
      lastReceived: undefined,
      unseen: undefined,
      saveProgress: undefined,
    }

    client.setUpdateHandler((event) => {
      if (event.type === "usage") {
        if (event.usage.contextUsed) worker.lastContextUsed = event.usage.contextUsed
        if (event.usage.contextSize) this.host.onContextSize?.(worker.modelId, event.usage.contextSize)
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
      if (event.type === "native-tool") this.handleNativeTool(worker, event.update)
      else this.deliver(worker, event)
    })

    bridge.setToolCallHandler((call) => {
      worker.queuedToolCalls.push(call)
      if (!worker.activeStep) return
      if (!worker.toolBatchTimer) {
        worker.toolBatchTimer = setTimeout(() => {
          worker.toolBatchTimer = undefined
          this.flushQueuedToolCalls(worker)
        }, TOOL_BATCH_WINDOW_MS)
        worker.toolBatchTimer.unref?.()
      }
    })

    try {
      // Rules present when `agy` starts are certain to apply to the first message.
      customization.setInstructions([])
      await client.start([bridge.mcpServerConfig()], resumeSessionId)
    } catch (error) {
      await Promise.allSettled([client.stop(), bridge.close()])
      customization.remove()
      throw error
    }

    this.workers.set(sessionID, worker)
    return worker
  }

  /** Gives the user's own instruction files, and the agent's if it has any, to `agy` as rules. */
  private async writeInstructions(worker: WorkerEntry, request: SessionRunRequest): Promise<void> {
    const role = request.agent ? await this.host.agentPrompt?.(request.agent).catch(() => undefined) : undefined
    worker.customization.setInstructions([
      ...personalInstructions(request.prompt, this.cwd),
      ...(role ? [{ path: `the "${request.agent}" agent`, text: role }] : []),
    ])
  }

  private deliver(worker: WorkerEntry, event: StepEvent): void {
    if (worker.cancelled) return
    if (worker.activeStep) worker.activeStep.emit(event)
    else worker.betweenSteps.push(event)
  }

  /** Asks OpenCode whether `agy` may run one of its own tools. */
  private check(sessionID: string, worker: WorkerEntry, call: AgyToolCall): Promise<Verdict> {
    if (isOpenCodeTool(call.name, call.args)) return Promise.resolve({ decision: "allow" })
    const verdict = this.decide(sessionID, worker, call)
    worker.verdicts.set(call.id, verdict)
    return verdict
  }

  private async decide(sessionID: string, worker: WorkerEntry, call: AgyToolCall): Promise<Verdict> {
    const refused = { decision: "deny", reason: "Stopped by the user." } as const
    const { signal } = worker.checks
    if (worker.cancelled) return refused
    if (!this.host.authorize) return { decision: "deny", reason: "OpenCode's permissions are not available." }
    const verdict = await this.host.authorize({
      sessionID,
      callId: call.id,
      name: call.name,
      args: call.args,
      signal,
      // The hook names the calling conversation, which for a subagent is not the session's own.
      conversations: [...(call.conversations ?? []), worker.client.agySessionId ?? ""].filter(Boolean),
    })
    if (signal.aborted) return refused
    if (verdict.decision === "allow") worker.allowed.add(call.id)
    else if (verdict.stop) {
      const native = worker.nativeCalls.get(call.id)
      if (native) this.closeNativeCall(worker, call.id, native, verdict.reason, true)
      this.endTurnEarly(worker, "Stopped because the user declined a tool call.")
    }
    return verdict
  }

  private handleNativeTool(worker: WorkerEntry, update: NativeToolUpdate): void {
    // `agy` ends its turn with the question as text, so there is nothing to show for the call.
    if (worker.cancelled || update.name === "ask_question") return
    const finished = update.status !== "running"
    let call = worker.nativeCalls.get(update.id)
    if (!call) {
      if (!finished && Object.keys(update.input).length === 0) return
      const { toolName, input } = toOpenCodeDisplay(update.name, update.input)
      call = { toolName, holdsStep: STEP_HOLDING_TOOLS.has(update.name), done: false }
      worker.nativeCalls.set(update.id, call)
      this.deliver(worker, { type: "native-call", toolCallId: update.id, toolName, input: JSON.stringify(input) })
    }
    if (!finished) return

    if (update.status === "completed" && EDIT_TOOLS.has(update.name) && !worker.allowed.has(update.id)) {
      // `agy` runs a tool anyway if its permission hook breaks. Stop at once and say so.
      this.closeNativeCall(worker, update.id, call, "This edit ran without OpenCode's permission check.", true)
      const step = worker.activeStep
      this.cancelTurn(worker, "Stopped: the permission check did not run.")
      this.failStep(
        worker,
        step,
        new Error(`agy changed ${String(update.input.Path)} without OpenCode's permission check, so it was stopped. Review that file.`),
      )
      return
    }
    this.closeNativeCall(worker, update.id, call, update.output, update.status === "failed")
    if (this.waitsForNative(worker)) return
    if (worker.steered) this.endTurnEarly(worker, "Interrupted by a new message from the user.")
    else if (worker.queuedToolCalls.length > 0) this.flushQueuedToolCalls(worker)
  }

  private waitsForNative(worker: WorkerEntry): boolean {
    return [...worker.nativeCalls.values()].some((call) => call.holdsStep && !call.done)
  }

  private closeNativeCall(worker: WorkerEntry, id: string, call: NativeCall, output: string, isError: boolean): void {
    if (call.done) return
    call.done = true
    this.deliver(worker, {
      type: "native-result",
      toolCallId: id,
      toolName: call.toolName,
      output: worker.bridge.fit(output),
      isError,
    })
  }

  /** Cancels the turn but completes the step, so OpenCode keeps everything done so far. */
  private endTurnEarly(worker: WorkerEntry, reason: string): void {
    const step = worker.activeStep
    if (!step) return
    this.closeOpenNativeCalls(worker, reason, true)
    worker.saveProgress?.(true)
    this.cancelTurn(worker, reason)
    this.finishStep(worker, "stop")
  }

  /** OpenCode needs a result for every call before a step ends. */
  private closeOpenNativeCalls(worker: WorkerEntry, output: string, isError: boolean): void {
    for (const [id, call] of worker.nativeCalls) this.closeNativeCall(worker, id, call, output, isError)
  }

  private finishStep(worker: WorkerEntry, reason: "stop" | "tool-calls" | "length"): void {
    const step = worker.activeStep
    if (!step) return
    this.closeOpenNativeCalls(worker, "Still running when this step ended. `agy` receives the result itself.", false)
    step.settled = true
    worker.activeStep = undefined
    step.emit({ type: "finish", reason, usage: stepUsageOrCarried(step.latestUsage, worker.lastContextUsed) })
    step.resolve()
  }

  private failStep(worker: WorkerEntry, step: ActiveStep | undefined, error: Error): void {
    if (!step || step.settled) return
    step.settled = true
    worker.activeStep = undefined
    step.reject(error)
  }

  private flushQueuedToolCalls(worker: WorkerEntry, waited = false): void {
    this.clearToolBatchTimer(worker)
    const step = worker.activeStep
    if (!step || worker.queuedToolCalls.length === 0) return
    if (!waited && this.waitsForNative(worker)) {
      worker.toolBatchTimer = setTimeout(() => this.flushQueuedToolCalls(worker, true), NATIVE_WAIT_MS)
      worker.toolBatchTimer.unref?.()
      return
    }
    worker.saveProgress?.(false)
    for (const call of worker.queuedToolCalls.splice(0)) {
      step.emit({ type: "tool-call", toolCallId: call.toolCallId, toolName: call.toolName, input: call.input })
    }
    this.finishStep(worker, "tool-calls")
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
      if (!worker.cancelled) for (const event of worker.betweenSteps) emit(event)
      worker.betweenSteps.length = 0

      const onAbort = () => {
        if (step.settled) return
        step.settled = true
        worker.activeStep = undefined
        this.cancelTurn(worker, "Aborted by user.")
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
    // Titles and summaries need no tools, so all of `agy`'s own are refused.
    const bridge = new OpenCodeToolBridge()
    bridge.setPermissionHandler(async () => ({ decision: "deny", reason: "Answer without using tools." }))
    await bridge.start()
    const customization = new AgyCustomization({ url: bridge.url, token: bridge.token })
    const client = new AgyAcpClient(binaryPath, this.cwd, this.options, {
      customizationDir: customization.dir,
      approve: async () => false,
    })
    let latestUsage: AcpUsage | undefined
    client.setUpdateHandler((event) => {
      if (event.type === "usage") {
        if (event.usage.contextSize) this.host.onContextSize?.(request.modelId, event.usage.contextSize)
        latestUsage = mergeAcpUsage(latestUsage, event.usage)
        return
      }
      if (event.type !== "native-tool") request.emit(event)
    })
    try {
      await client.start([])
      await client.ensureModel(agyModelId, effort)
      const promptBlocks = formatPromptForAgy(request.prompt, false, request.isTitle ? systemText(request.prompt) : "")
      const result = await client.prompt(promptBlocks, request.signal)
      request.emit({
        type: "finish",
        reason: result.stopReason === "max_tokens" ? "length" : "stop",
        usage: mergeAcpUsage(latestUsage, result.usage),
      })
    } finally {
      await Promise.allSettled([client.stop(), bridge.close()])
      customization.remove()
    }
  }

  private clearIdleTimer(worker: WorkerEntry): void {
    if (worker.idleTimer) {
      clearTimeout(worker.idleTimer)
      worker.idleTimer = undefined
    }
  }

  /** After a failure: a live worker waits out the idle timeout, a dead one is removed now. */
  private releaseIdle(sessionID: string, worker: WorkerEntry): void {
    if (worker.client.isAlive) this.scheduleIdle(sessionID, worker)
    else if (this.workers.get(sessionID) === worker) void this.retire(sessionID)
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
 * (e.g. while `agy` uses its own tools). Keeps the latest LLM call's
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

/** `notice` is text to put before the messages. */
export function formatPromptForAgy(
  prompt: LanguageModelV3Prompt,
  sessionAlreadyInitialized: boolean,
  notice = "",
  lastReceived?: string,
): AcpContentBlock[] {
  if (!sessionAlreadyInitialized) {
    return withNotice(notice, prompt, "Record of the conversation so far, including tools already run.")
  }
  // `agy` holds the conversation up to its last reply, so send only what came after it.
  let tail = prompt.slice(prompt.findLastIndex((msg) => msg.role === "assistant") + 1)
  // Without a reply in between, that includes the message of a turn the user stopped.
  const received = tail.findLastIndex((msg) => msg.role === "user" && historyAnchor([msg])[0] === lastReceived)
  if (tail.slice(received + 1).some((msg) => msg.role !== "system")) tail = tail.slice(received + 1)
  if (tail.some((msg) => msg.role === "tool")) return formatResumedPrompt(tail, notice)
  return coalesceTextBlocks([
    { type: "text", text: notice },
    ...tail.flatMap((msg) => (msg.role === "user" ? renderUserBlocks(msg.content) : [])),
  ])
}

/** The next prompt after a gap: only what `agy` missed since. */
function formatResumedPrompt(unseen: LanguageModelV3Prompt, notice: string): AcpContentBlock[] {
  return withNotice(
    notice,
    unseen,
    "What happened since your last reply, including tools already run. You may remember parts of it.",
  )
}

function withNotice(notice: string, prompt: LanguageModelV3Prompt, intro: string): AcpContentBlock[] {
  return coalesceTextBlocks([
    { type: "text", text: notice },
    ...renderReplay(prompt, intro, Buffer.byteLength(notice)),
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
      `<opencode_history>\n${intro} Make new tool calls normally, never by writing them in this format.`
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
