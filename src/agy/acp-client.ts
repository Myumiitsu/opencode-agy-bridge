import { readFileSync } from "node:fs"
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import readline from "node:readline"
import { MCP_SERVER_NAME, PLUGIN_ID, type AgyPluginOptions, type EffortLevel } from "../constants.ts"
import { buildAgyEnv } from "./binary.ts"
import { isOpenCodeTool, parseNativeToolUpdate, type NativeToolUpdate } from "./native-tools.ts"

export interface AcpMcpServerConfig {
  readonly name: string
  readonly command: string
  readonly args: readonly string[]
  readonly env: ReadonlyArray<{ readonly name: string; readonly value: string }>
}

export type AcpContentBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string }
  | { readonly type: "audio"; readonly data: string; readonly mimeType: string }
  | {
      readonly type: "resource"
      readonly resource:
        | { readonly uri: string; readonly mimeType?: string; readonly text: string }
        | { readonly uri: string; readonly mimeType?: string; readonly blob: string }
    }

export interface AcpUsage {
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly cachedReadTokens?: number
  readonly cachedWriteTokens?: number
  readonly thoughtTokens?: number
  readonly totalTokens?: number
  readonly contextUsed?: number
  readonly contextSize?: number
}

export type AcpUpdateEvent =
  | { readonly type: "text-delta"; readonly text: string }
  | { readonly type: "reasoning-delta"; readonly text: string }
  | { readonly type: "usage"; readonly usage: AcpUsage }
  | { readonly type: "native-tool"; readonly update: NativeToolUpdate }

export interface AgyToolCall {
  readonly id: string
  readonly name: string
  readonly args: Record<string, unknown>
  /** `agy`'s ID for the calling conversation, and for the one that started it. */
  readonly conversations?: readonly string[]
}

export interface AcpClientHost {
  /** Folder with the permission hook and the user's instructions. */
  readonly customizationDir: string
  /** Decides a tool call that `agy` itself asks about. */
  readonly approve: (call: AgyToolCall) => Promise<boolean>
}

export interface AcpPromptResult {
  readonly stopReason: string
  readonly usage?: AcpUsage
}

const START_TIMEOUT_MS = 60_000
const CLIENT_INFO = {
  name: PLUGIN_ID,
  title: "AGY Bridge for OpenCode",
  version: (JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }).version,
}
/** Shows OpenCode's tools to the model directly instead of behind a lookup. */
const SESSION_META = { antigravity: { eagerMcpServers: [MCP_SERVER_NAME] } }
const SIGN_IN_HINT = "Antigravity CLI (`agy`) is not signed in. Run `agy login` in your terminal, then try again."

/** `exitCode` stays null for a process killed by a signal. */
function hasExited(child: ChildProcessWithoutNullStreams): boolean {
  return child.exitCode !== null || child.signalCode !== null
}

interface PendingRpc {
  readonly method: string
  readonly resolve: (value: unknown) => void
  readonly reject: (reason: Error) => void
}

interface PermissionOption {
  readonly optionId: string
  readonly kind: string
}

/**
 * JSON-RPC 2.0 stdio client for `agy acp`.
 * Permission requests for tools served by the plugin's own `opencode` MCP bridge are approved,
 * because OpenCode gates their execution; the host decides about `agy`'s own tools.
 */
export class AgyAcpClient {
  private child: ChildProcessWithoutNullStreams | undefined
  private nextId = 1
  private pending = new Map<number, PendingRpc>()
  private sessionId: string | undefined
  private resumedSession = false
  private currentModelKey: string | undefined
  private onUpdate: ((event: AcpUpdateEvent) => void) | undefined
  private lines: readline.Interface | undefined
  private stderrTail = ""
  private closed = false

  private readonly binaryPath: string
  private readonly cwd: string
  private readonly options: AgyPluginOptions
  private readonly host: AcpClientHost

  constructor(binaryPath: string, cwd: string, options: AgyPluginOptions, host: AcpClientHost) {
    this.host = host
    this.binaryPath = binaryPath
    this.cwd = cwd
    this.options = options
  }

  get isAlive(): boolean {
    return !this.closed && this.child !== undefined && !hasExited(this.child)
  }

  /** The ID under which `agy` saves this conversation. */
  get agySessionId(): string | undefined {
    return this.sessionId
  }

  /** Whether `agy` reopened the requested conversation instead of starting an empty one. */
  get resumed(): boolean {
    return this.resumedSession
  }

  setUpdateHandler(handler: ((event: AcpUpdateEvent) => void) | undefined): void {
    this.onUpdate = handler
  }

  async start(mcpServers: readonly AcpMcpServerConfig[], resumeSessionId?: string): Promise<void> {
    if (this.child) return
    const args = ["acp"]
    if (this.options.sandbox) args.push("--sandbox")
    if (this.options.disableTelemetry) args.push("--disable-telemetry")
    args.push("--include-default-customizations=false", "--add-dir", this.host.customizationDir)
    if (this.options.extraArgs?.length) args.push(...this.options.extraArgs)

    const child = spawn(this.binaryPath, args, {
      cwd: this.cwd,
      env: buildAgyEnv(this.options),
      stdio: ["pipe", "pipe", "pipe"],
    })
    this.child = child

    // A write to a process that just died raises EPIPE, which would otherwise crash the host.
    child.stdin.on("error", () => {})

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity })
    rl.on("line", (line) => this.handleLine(line))
    this.lines = rl
    // "close" rather than "exit", so replies still in the pipe are read first.
    child.once("close", () => rl.close())

    // Always drain stderr into a small ring buffer so the child process can never block on a full pipe.
    child.stderr.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8")
      this.stderrTail = (this.stderrTail + text).slice(-4096)
    })

    child.on("exit", (code, signal) => {
      this.closed = true
      const detail = this.stderrTail.trim().slice(-240)
      const suffix = detail ? `: ${detail}` : ""
      const reason = new Error(`agy acp exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"})${suffix}`)
      for (const entry of this.pending.values()) {
        entry.reject(reason)
      }
      this.pending.clear()
    })

    child.on("error", (error) => {
      this.closed = true
      for (const entry of this.pending.values()) {
        entry.reject(error instanceof Error ? error : new Error(String(error)))
      }
      this.pending.clear()
    })

    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      const limit = this.options.startTimeoutMs ?? START_TIMEOUT_MS
      timer = setTimeout(() => reject(new Error(`agy acp did not start within ${limit / 1000} seconds`)), limit)
    })
    try {
      await Promise.race([this.handshake(mcpServers, resumeSessionId), timeout])
    } finally {
      clearTimeout(timer)
    }
  }

  private async handshake(mcpServers: readonly AcpMcpServerConfig[], resumeSessionId?: string): Promise<void> {
    const init = (await this.rpc("initialize", {
      protocolVersion: 1,
      clientInfo: CLIENT_INFO,
      clientCapabilities: {},
    })) as {
      protocolVersion?: number
      agentCapabilities?: { sessionCapabilities?: { resume?: unknown } }
    }
    if (init?.protocolVersion !== 1) {
      throw new Error(`Unsupported agy ACP protocolVersion: ${String(init?.protocolVersion)}`)
    }

    if (resumeSessionId && init.agentCapabilities?.sessionCapabilities?.resume) {
      try {
        await this.rpc("session/resume", {
          sessionId: resumeSessionId,
          cwd: this.cwd,
          mcpServers,
          _meta: SESSION_META,
        })
        this.sessionId = resumeSessionId
        this.resumedSession = true
        return
      } catch {
        // The saved conversation is gone or unreadable; start a new one.
      }
    }

    const created = (await this.rpc("session/new", {
      cwd: this.cwd,
      mcpServers,
      _meta: SESSION_META,
    })) as { sessionId?: string }
    if (!created?.sessionId) {
      throw new Error("agy ACP session/new did not return a sessionId")
    }
    this.sessionId = created.sessionId
  }

  async ensureModel(agyModelId: string, effort: EffortLevel): Promise<void> {
    if (!this.sessionId) throw new Error("ACP session not started")
    const key = `${agyModelId}:${effort}`
    if (this.currentModelKey === key) return

    await this.rpc("session/set_model", {
      sessionId: this.sessionId,
      modelId: agyModelId,
    })
    try {
      await this.rpc("session/set_config_option", {
        sessionId: this.sessionId,
        configId: "thought_level",
        value: effort,
      })
    } catch {
      // Some models encode effort purely in modelId; ignore if thought_level isn't exposed.
    }
    this.currentModelKey = key
  }

  cancel(): void {
    if (this.sessionId && this.isAlive) {
      this.send({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: this.sessionId },
      })
    }
  }

  async prompt(prompt: string | readonly AcpContentBlock[], signal?: AbortSignal): Promise<AcpPromptResult> {
    if (!this.sessionId) throw new Error("ACP session not started")
    if (signal?.aborted) {
      throw new Error("Aborted")
    }

    const blocks: readonly AcpContentBlock[] =
      typeof prompt === "string"
        ? [{ type: "text", text: prompt }]
        : prompt.length > 0
          ? prompt
          : [{ type: "text", text: "" }]

    const onAbort = () => {
      this.cancel()
    }
    signal?.addEventListener("abort", onAbort, { once: true })
    try {
      const result = (await this.rpc("session/prompt", {
        sessionId: this.sessionId,
        prompt: blocks,
      })) as { stopReason?: string; usage?: Record<string, unknown> }
      return {
        stopReason: result?.stopReason ?? "end_turn",
        usage: parseAcpUsage(result?.usage),
      }
    } finally {
      signal?.removeEventListener("abort", onAbort)
    }
  }

  async stop(): Promise<void> {
    this.closed = true
    const child = this.child
    this.child = undefined
    if (!child) return

    try {
      child.stdin.end()
    } catch {
      // ignore
    }

    await new Promise<void>((resolve) => {
      let killTimer: ReturnType<typeof setTimeout> | undefined
      if (hasExited(child)) {
        resolve()
        return
      }
      const timer = setTimeout(() => {
        try {
          child.kill("SIGTERM")
        } catch {
          // ignore
        }
        killTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL")
          } catch {
            // ignore
          }
          resolve()
        }, 2_000)
        killTimer.unref?.()
      }, 1_500)
      timer.unref?.()
      child.once("exit", () => {
        clearTimeout(timer)
        clearTimeout(killTimer)
        resolve()
      })
    })
    this.lines?.close()
    this.lines = undefined
  }

  private send(payload: Record<string, unknown>): void {
    if (!this.child || this.closed) return
    this.child.stdin.write(`${JSON.stringify(payload)}\n`)
  }

  private rpc(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (!this.child || this.closed) {
      return Promise.reject(new Error(`Cannot send ACP ${method}: worker is closed`))
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { method, resolve, reject })
      this.send({ jsonrpc: "2.0", id, method, params })
    })
  }

  private handleLine(line: string): void {
    const trimmed = line.trim()
    if (!trimmed) return
    let message: Record<string, unknown>
    try {
      message = JSON.parse(trimmed) as Record<string, unknown>
    } catch {
      return
    }
    if (message.jsonrpc !== "2.0") return

    // Incoming request or notification from agy acp
    if (typeof message.method === "string") {
      if (message.id !== undefined && message.id !== null) {
        this.handleServerRequest(message.id, message.method, (message.params ?? {}) as Record<string, unknown>)
      } else {
        this.handleNotification(message.method, (message.params ?? {}) as Record<string, unknown>)
      }
      return
    }

    // Response to our RPC call
    const id = typeof message.id === "number" ? message.id : undefined
    if (id === undefined) return
    const entry = this.pending.get(id)
    if (!entry) return
    this.pending.delete(id)

    if (message.error && typeof message.error === "object") {
      const err = message.error as { code?: number; message?: string }
      const detail = `ACP ${entry.method} failed (${err.code ?? "unknown"}): ${err.message ?? "error"}`
      const signedOut = /authentication required/i.test(err.message ?? "")
      entry.reject(new Error(signedOut ? `${SIGN_IN_HINT} (${detail})` : detail))
      return
    }
    entry.resolve(message.result)
  }

  private handleServerRequest(id: unknown, method: string, params: Record<string, unknown>): void {
    if (method === "session/request_permission") {
      const toolCall = (params.toolCall ?? {}) as {
        toolCallId?: string
        name?: string
        rawInput?: Record<string, unknown>
      }
      const args = toolCall.rawInput ?? {}
      const options = Array.isArray(params.options) ? (params.options as PermissionOption[]) : []
      const answer = (allowed: boolean) => {
        const chosen = options.find((opt) => opt.kind === (allowed ? "allow_once" : "reject_once"))
        const outcome = chosen ? { outcome: "selected", optionId: chosen.optionId } : { outcome: "cancelled" }
        this.send({ jsonrpc: "2.0", id, result: { outcome } })
      }
      if (isOpenCodeTool(toolCall.name, args)) return answer(true)
      this.host
        .approve({ id: toolCall.toolCallId ?? "", name: toolCall.name ?? "", args })
        .then(answer, () => answer(false))
      return
    }

    this.send({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Unsupported client method: ${method}` },
    })
  }

  private handleNotification(method: string, params: Record<string, unknown>): void {
    if (method !== "session/update") return
    if (this.sessionId && params.sessionId !== this.sessionId) return
    const update = (params.update ?? {}) as {
      sessionUpdate?: string
      content?: { type?: string; text?: string }
      used?: unknown
      size?: unknown
      _meta?: { antigravity?: { turnUsage?: Record<string, unknown> } }
    }

    if (update.sessionUpdate === "usage_update") {
      const usage = parseAcpUsage(update._meta?.antigravity?.turnUsage, update.used, update.size)
      if (usage) {
        this.onUpdate?.({ type: "usage", usage })
      }
      return
    }

    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      const native = parseNativeToolUpdate(update as Record<string, unknown>)
      if (native) this.onUpdate?.({ type: "native-tool", update: native })
      return
    }

    const text = update.content?.text
    if (typeof text !== "string" || text.length === 0) return

    if (update.sessionUpdate === "agent_message_chunk") {
      this.onUpdate?.({ type: "text-delta", text })
    } else if (
      update.sessionUpdate === "agent_thought_chunk" ||
      update.sessionUpdate === "thought_chunk" ||
      update.sessionUpdate === "reasoning_chunk"
    ) {
      this.onUpdate?.({ type: "reasoning-delta", text })
    }
  }
}

function asNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined
  return Math.trunc(value)
}

export function parseAcpUsage(
  raw: Record<string, unknown> | undefined,
  contextUsedRaw?: unknown,
  contextSizeRaw?: unknown,
): AcpUsage | undefined {
  const inputTokens = asNonNegativeInt(raw?.inputTokens)
  const outputTokens = asNonNegativeInt(raw?.outputTokens)
  const cachedReadTokens = asNonNegativeInt(raw?.cachedReadTokens)
  const cachedWriteTokens = asNonNegativeInt(raw?.cachedWriteTokens)
  const thoughtTokens = asNonNegativeInt(raw?.thoughtTokens)
  const totalTokens = asNonNegativeInt(raw?.totalTokens)
  const contextUsed = asNonNegativeInt(contextUsedRaw)
  const contextSize = asNonNegativeInt(contextSizeRaw)

  const hasTurnCounts =
    inputTokens !== undefined ||
    outputTokens !== undefined ||
    cachedReadTokens !== undefined ||
    cachedWriteTokens !== undefined ||
    thoughtTokens !== undefined ||
    totalTokens !== undefined

  if (!hasTurnCounts && (contextUsed === undefined || contextUsed === 0)) {
    return undefined
  }

  return {
    inputTokens,
    outputTokens,
    cachedReadTokens,
    cachedWriteTokens,
    thoughtTokens,
    totalTokens,
    contextUsed,
    contextSize,
  }
}
