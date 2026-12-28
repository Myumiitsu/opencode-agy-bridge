import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import readline from "node:readline"
import { MCP_SERVER_NAME, type AgyPluginOptions, type EffortLevel } from "../constants.ts"
import { buildAgyEnv } from "./binary.ts"

export interface AcpMcpServerConfig {
  readonly name: string
  readonly command: string
  readonly args: readonly string[]
  readonly env: ReadonlyArray<{ readonly name: string; readonly value: string }>
}

export type AcpUpdateEvent =
  | { readonly type: "text-delta"; readonly text: string }
  | { readonly type: "reasoning-delta"; readonly text: string }

export interface AcpPromptResult {
  readonly stopReason: string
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
 * Enforces strict permission gating: only tools served by the plugin's own `opencode`
 * MCP bridge are auto-approved (because OpenCode itself gates their execution); all
 * built-in `agy` tools are rejected so `agy` never runs tools behind OpenCode's back.
 */
export class AgyAcpClient {
  private child: ChildProcessWithoutNullStreams | undefined
  private nextId = 1
  private pending = new Map<number, PendingRpc>()
  private sessionId: string | undefined
  private currentModelKey: string | undefined
  private onUpdate: ((event: AcpUpdateEvent) => void) | undefined
  private stderrTail = ""
  private closed = false

  private readonly binaryPath: string
  private readonly cwd: string
  private readonly options: AgyPluginOptions

  constructor(binaryPath: string, cwd: string, options: AgyPluginOptions) {
    this.binaryPath = binaryPath
    this.cwd = cwd
    this.options = options
  }

  get isAlive(): boolean {
    return !this.closed && this.child !== undefined && this.child.exitCode === null
  }

  setUpdateHandler(handler: ((event: AcpUpdateEvent) => void) | undefined): void {
    this.onUpdate = handler
  }

  async start(mcpServers: readonly AcpMcpServerConfig[]): Promise<void> {
    if (this.child) return
    const args = ["acp"]
    if (this.options.sandbox !== false) args.push("--sandbox")
    if (this.options.disableTelemetry !== false) args.push("--disable-telemetry")
    args.push("--include-default-customizations=false")
    if (this.options.extraArgs?.length) args.push(...this.options.extraArgs)

    const child = spawn(this.binaryPath, args, {
      cwd: this.cwd,
      env: buildAgyEnv(this.options),
      stdio: ["pipe", "pipe", "pipe"],
    })
    this.child = child

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity })
    rl.on("line", (line) => this.handleLine(line))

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

    const init = (await this.rpc("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
    })) as { protocolVersion?: number }
    if (init?.protocolVersion !== 1) {
      throw new Error(`Unsupported agy ACP protocolVersion: ${String(init?.protocolVersion)}`)
    }

    const created = (await this.rpc("session/new", {
      cwd: this.cwd,
      mcpServers,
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

  async prompt(text: string, signal?: AbortSignal): Promise<AcpPromptResult> {
    if (!this.sessionId) throw new Error("ACP session not started")
    if (signal?.aborted) {
      throw new Error("Aborted")
    }

    const onAbort = () => {
      this.cancel()
    }
    signal?.addEventListener("abort", onAbort, { once: true })
    try {
      const result = (await this.rpc("session/prompt", {
        sessionId: this.sessionId,
        prompt: [{ type: "text", text }],
      })) as { stopReason?: string }
      return { stopReason: result?.stopReason ?? "end_turn" }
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
      if (child.exitCode !== null) {
        resolve()
        return
      }
      const timer = setTimeout(() => {
        try {
          child.kill("SIGTERM")
        } catch {
          // ignore
        }
        const killTimer = setTimeout(() => {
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
        resolve()
      })
    })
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
      entry.reject(new Error(`ACP ${entry.method} failed (${err.code ?? "unknown"}): ${err.message ?? "error"}`))
      return
    }
    entry.resolve(message.result)
  }

  private handleServerRequest(id: unknown, method: string, params: Record<string, unknown>): void {
    if (method === "session/request_permission") {
      const toolCall = (params.toolCall ?? {}) as {
        title?: string
        rawInput?: { ServerName?: string; serverName?: string }
      }
      const options = Array.isArray(params.options) ? (params.options as PermissionOption[]) : []
      const serverName = toolCall.rawInput?.ServerName ?? toolCall.rawInput?.serverName
      const isBridgedOpenCodeTool = serverName === MCP_SERVER_NAME

      const targetKind = isBridgedOpenCodeTool ? "allow_once" : "reject_once"
      const chosen = options.find((opt) => opt.kind === targetKind)
      const outcome = chosen
        ? { outcome: "selected", optionId: chosen.optionId }
        : { outcome: "cancelled" }

      this.send({ jsonrpc: "2.0", id, result: { outcome } })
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
