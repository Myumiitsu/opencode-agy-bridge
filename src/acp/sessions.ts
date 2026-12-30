import type { LanguageModelV3FunctionTool, LanguageModelV3Prompt } from "@ai-sdk/provider"
import type { AcpAgent, AgentWorkspace, NativeToolUpdate } from "./agent.ts"
import { AcpClient, type AgentToolCall, type AcpContentBlock, type AcpPromptResult, type AcpUsage } from "./client.ts"
import type { AcpOptions, EffortLevel } from "./constants.ts"
import type { Authorize, Verdict } from "./permissions.ts"
import {
  estimateHistoryChars,
  extractToolMedia,
  extractTrailingToolResults,
  formatPrompt,
  formatResumedPrompt,
  formatToolMediaPrompt,
  nextStaleHistoryChars,
  shouldRebuildForStaleHistory,
  systemText,
} from "./replay.ts"
import { historyAnchor, messagesSince, ResumeStore, type ResumeStorage } from "./resume.ts"
import {
  computeToolCatalogSignature,
  formatToolCatalogChanges,
  OpenCodeToolBridge,
  toolCatalogHashes,
  type BridgedToolCallEvent,
} from "./tool-bridge.ts"
import { accumulateStepUsage, diffTurnUsage, mergeAcpUsage, stepUsageOrCarried } from "./usage.ts"

export type StepEvent =
  | { readonly type: "text-delta"; readonly text: string }
  | { readonly type: "reasoning-delta"; readonly text: string }
  | { readonly type: "tool-call"; readonly toolCallId: string; readonly toolName: string; readonly input: string }
  /** A tool that the agent runs itself, shown in OpenCode. */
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

/** What the plugin needs from OpenCode. Without `authorize`, every tool of the agent's own is refused. */
export interface SessionHost {
  readonly storage?: ResumeStorage
  readonly authorize?: Authorize
  /** The prompt of an OpenCode agent such as `explore` or one the user defined, if it has one. */
  readonly agentPrompt?: (agent: string) => Promise<string | undefined>
  /** the agent reported the size of a model's context window. */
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
  readonly client: AcpClient
  readonly bridge: OpenCodeToolBridge
  readonly workspace: AgentWorkspace
  /** Calls of the agent's own tools in this turn, by call ID. */
  readonly nativeCalls: Map<string, NativeCall>
  /** OpenCode's answers for those calls. */
  readonly verdicts: Map<string, Promise<Verdict>>
  readonly allowed: Set<string>
  /** Aborted when the turn is cancelled, to withdraw open permission questions. */
  checks: AbortController
  /** The turn was cancelled; whatever the agent still sends for it is ignored. */
  cancelled: boolean
  /** The user sent a message while the agent works, so end the step after the current tool. */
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
  /** History OpenCode has since pruned or compressed, but which the agent still holds. */
  staleHistoryChars: number
  /** Identifies the newest message the agent received, which a stopped turn leaves without a reply. */
  lastReceived: string | undefined
  /** Set on a worker that reopened a saved conversation: the messages the agent has not seen yet. */
  unseen: LanguageModelV3Prompt | undefined
  /** Saves how far the agent has got, called when a step completes. */
  saveProgress: ((finished: boolean) => void) | undefined
}

const DEFAULT_IDLE_MS = 10 * 60_000
const INTERRUPT_TIMEOUT_MS = 10_000
const MEDIA_INTERRUPT_REASON =
  "Interrupted to deliver media. Finished results are in the next message; repeat any other call."
const TOOL_BATCH_WINDOW_MS = 15
/** How long OpenCode's tools wait for the agent's own tools from the same round, so one step shows both. */
const NATIVE_WAIT_MS = 20_000

/**
 * Coordinates long-lived ACP agent workers per OpenCode session so multi-step tool calls
 * seamlessly pause on `tools/call`, let OpenCode execute the tool under its permission
 * policy, and resume the exact same agent turn when OpenCode sends back the `tool-result`.
 */
export class AcpSessionManager {
  private readonly workers = new Map<string, WorkerEntry>()

  private readonly cwd: string
  private readonly options: AcpOptions
  readonly agent: AcpAgent
  private readonly host: SessionHost
  private readonly resumeStore: ResumeStore

  constructor(agent: AcpAgent, cwd: string, options: AcpOptions, host: SessionHost = {}) {
    this.agent = agent
    this.cwd = cwd
    this.options = options
    this.host = host
    this.resumeStore = new ResumeStore(host.storage)
  }

  async run(input: SessionRunRequest): Promise<void> {
    const request = { ...input, tools: this.agent.offeredTools(input.tools, input.prompt) }
    const binary = this.agent.command()
    if (!binary) throw new Error(this.agent.notFoundMessage)

    const { agentModelId, effort } = this.agent.resolveModel(request.modelId, request.effort)

    // Stateless one-shot requests (e.g., title generation, no sessionID) use a disposable worker.
    if (!request.sessionID) {
      await this.runOneShot(binary, agentModelId, effort, request)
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

    // the agent keeps its own copy of the conversation, so history that OpenCode compresses or prunes
    // stays in the agent's context until the worker is replaced and seeded with the shorter history.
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
      // the agent hides large MCP results, so media cannot answer the paused call. Stop that turn and
      // send the results and media as the next prompt of the same session, which keeps its cache.
      if (await this.interrupt(worker, MEDIA_INTERRUPT_REASON)) {
        mediaPrompt = formatToolMediaPrompt(this.agent, toolResults, media, (text) => worker!.bridge.fit(text))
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
      await worker.client.ensureModel(agentModelId, effort)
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
        ? formatResumedPrompt(this.agent, unseen, notice)
        : formatPrompt(this.agent, request.prompt, worker.initializedWithPrompt, notice, worker.lastReceived))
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

  /** Tells the agent to stop and withdraws everything that waits for an answer. */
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
   * so cancel it here; otherwise its the agent process would stay alive until the next prompt.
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
    worker.workspace.remove()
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

  /** Starts a worker, reopening the conversation the agent saved earlier when it still matches the history. */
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

    const worker = await this.createWorker(sessionID, binaryPath, request.tools, record.agentSessionId)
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
      const agentSessionId = worker.client.agentSessionId
      if (!agentSessionId || this.workers.get(sessionID) !== worker) return
      this.resumeStore.save(sessionID, {
        agentSessionId,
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

    const workspace = this.agent.createWorkspace({ url: bridge.url, token: bridge.token })
    const check = (call: AgentToolCall) => this.check(sessionID, worker, call)
    bridge.setPermissionHandler(check)
    const client = new AcpClient(this.agent, binaryPath, this.cwd, this.options, {
      customizationDir: workspace.dir,
      // The hook has normally answered for this call already.
      approve: async (call) => (await (worker.verdicts.get(call.id) ?? check(call))).decision === "allow",
    })
    const worker: WorkerEntry = {
      client,
      bridge,
      workspace,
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
      // Rules present when the agent starts are certain to apply to the first message.
      workspace.setInstructions([])
      await client.start([bridge.mcpServerConfig()], resumeSessionId)
    } catch (error) {
      await Promise.allSettled([client.stop(), bridge.close()])
      workspace.remove()
      throw error
    }

    this.workers.set(sessionID, worker)
    return worker
  }

  /** Gives the user's own instruction files, and the agent's if it has any, to the agent as rules. */
  private async writeInstructions(worker: WorkerEntry, request: SessionRunRequest): Promise<void> {
    const role = request.agent ? await this.host.agentPrompt?.(request.agent).catch(() => undefined) : undefined
    worker.workspace.setInstructions([
      ...this.agent.instructions(request.prompt, this.cwd),
      ...(role ? [{ path: `the "${request.agent}" agent`, text: role }] : []),
    ])
  }

  private deliver(worker: WorkerEntry, event: StepEvent): void {
    if (worker.cancelled) return
    if (worker.activeStep) worker.activeStep.emit(event)
    else worker.betweenSteps.push(event)
  }

  /** Asks OpenCode whether the agent may run one of its own tools. */
  private check(sessionID: string, worker: WorkerEntry, call: AgentToolCall): Promise<Verdict> {
    if (this.agent.isBridgeTool(call.name, call.args)) return Promise.resolve({ decision: "allow" })
    const verdict = this.decide(sessionID, worker, call)
    worker.verdicts.set(call.id, verdict)
    return verdict
  }

  private async decide(sessionID: string, worker: WorkerEntry, call: AgentToolCall): Promise<Verdict> {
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
      conversations: [...(call.conversations ?? []), worker.client.agentSessionId ?? ""].filter(Boolean),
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
    // Some calls, such as a question the agent also writes as text, have nothing to show.
    if (worker.cancelled || this.agent.hiddenTools.has(update.name)) return
    const finished = update.status !== "running"
    let call = worker.nativeCalls.get(update.id)
    if (!call) {
      if (!finished && Object.keys(update.input).length === 0) return
      const { toolName, input } = this.agent.displayTool(update.name, update.input)
      call = { toolName, holdsStep: this.agent.stepHoldingTools.has(update.name), done: false }
      worker.nativeCalls.set(update.id, call)
      this.deliver(worker, { type: "native-call", toolCallId: update.id, toolName, input: JSON.stringify(input) })
    }
    if (!finished) return

    if (update.status === "completed" && this.agent.editTools.has(update.name) && !worker.allowed.has(update.id)) {
      // the agent runs a tool anyway if its permission hook breaks. Stop at once and say so.
      this.closeNativeCall(worker, update.id, call, "This edit ran without OpenCode's permission check.", true)
      const step = worker.activeStep
      this.cancelTurn(worker, "Stopped: the permission check did not run.")
      this.failStep(
        worker,
        step,
        new Error(`${this.agent.name} changed ${String(update.input.Path)} without OpenCode's permission check, so it was stopped. Review that file.`),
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
    this.closeOpenNativeCalls(worker, `Still running when this step ended. \`${this.agent.name}\` receives the result itself.`, false)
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
    agentModelId: string,
    effort: EffortLevel,
    request: SessionRunRequest,
  ): Promise<void> {
    // Titles and summaries need no tools, so all of the agent's own are refused.
    const bridge = new OpenCodeToolBridge()
    bridge.setPermissionHandler(async () => ({ decision: "deny", reason: "Answer without using tools." }))
    await bridge.start()
    const workspace = this.agent.createWorkspace({ url: bridge.url, token: bridge.token })
    const client = new AcpClient(this.agent, binaryPath, this.cwd, this.options, {
      customizationDir: workspace.dir,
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
      await client.ensureModel(agentModelId, effort)
      const promptBlocks = formatPrompt(this.agent, request.prompt, false, request.isTitle ? systemText(request.prompt) : "")
      const result = await client.prompt(promptBlocks, request.signal)
      request.emit({
        type: "finish",
        reason: result.stopReason === "max_tokens" ? "length" : "stop",
        usage: mergeAcpUsage(latestUsage, result.usage),
      })
    } finally {
      await Promise.allSettled([client.stop(), bridge.close()])
      workspace.remove()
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
