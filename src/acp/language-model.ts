import { randomUUID } from "node:crypto"
import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3FunctionTool,
  LanguageModelV3StreamPart,
  LanguageModelV3StreamResult,
  LanguageModelV3Usage,
} from "@ai-sdk/provider"
import { AGENT_HEADER, EFFORT_ORDER, REQUEST_KIND_HEADER, SESSION_ID_HEADER, type EffortLevel } from "./constants.ts"
import type { AcpUsage } from "./client.ts"
import type { AcpSessionManager, StepEvent } from "./sessions.ts"

const EMPTY_USAGE: LanguageModelV3Usage = {
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
}

export function toLanguageModelUsage(usage?: AcpUsage): LanguageModelV3Usage {
  if (!usage) return EMPTY_USAGE

  // In ACP, `inputTokens` is non-cached input tokens (separate from cachedReadTokens/cachedWriteTokens).
  const cacheRead = usage.cachedReadTokens
  const cacheWrite = usage.cachedWriteTokens
  const noCache =
    usage.inputTokens !== undefined
      ? usage.inputTokens
      : usage.contextUsed !== undefined
        ? Math.max(0, usage.contextUsed - (cacheRead ?? 0) - (cacheWrite ?? 0) - (usage.outputTokens ?? 0))
        : undefined
  const hasInputComponent = noCache !== undefined || cacheRead !== undefined || cacheWrite !== undefined
  const inputTotal = hasInputComponent
    ? (noCache ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0)
    : undefined

  const outputTotal = usage.outputTokens
  const reasoning = usage.thoughtTokens
  const text =
    outputTotal !== undefined
      ? Math.max(0, outputTotal - (reasoning ?? 0))
      : undefined

  return {
    inputTokens: {
      total: inputTotal,
      noCache,
      cacheRead,
      cacheWrite,
    },
    outputTokens: {
      total: outputTotal,
      text,
      reasoning,
    },
  }
}

export class AcpLanguageModel implements LanguageModelV3 {
  readonly specificationVersion = "v3" as const
  readonly provider: string
  readonly supportedUrls = {}

  readonly modelId: string
  private readonly sessions: AcpSessionManager

  constructor(modelId: string, sessions: AcpSessionManager) {
    this.modelId = modelId
    this.sessions = sessions
    this.provider = sessions.agent.providerID
  }

  async doGenerate(_options: LanguageModelV3CallOptions): Promise<never> {
    throw new Error(`${this.provider} models only support streaming`)
  }

  async doStream(options: LanguageModelV3CallOptions): Promise<LanguageModelV3StreamResult> {
    const abort = new AbortController()
    const signal = options.abortSignal ? AbortSignal.any([abort.signal, options.abortSignal]) : abort.signal

    const tools =
      options.toolChoice?.type === "none"
        ? []
        : (options.tools ?? []).filter((tool): tool is LanguageModelV3FunctionTool => tool.type === "function")

    const headers = options.headers ?? {}
    const kind = headers[REQUEST_KIND_HEADER]
    const sessionHeader = headers[SESSION_ID_HEADER]
    const isPrimary = kind === undefined || kind === "primary"
    const sessionID = isPrimary ? sessionHeader : undefined

    const providerOpts = options.providerOptions?.[this.provider] as Record<string, unknown> | undefined
    const effort = parseEffort(providerOpts?.effort)

    let cancelled = false
    let task: Promise<void> | undefined

    const stream = new ReadableStream<LanguageModelV3StreamPart>({
      start: (controller) => {
        const messageId = `acp_${randomUUID().replace(/-/g, "").slice(0, 16)}`
        let activeBlock: { kind: "text" | "reasoning"; id: string } | undefined
        let blockIndex = 0
        let finished = false

        const closeActiveBlock = () => {
          if (!activeBlock) return
          controller.enqueue({ type: `${activeBlock.kind}-end`, id: activeBlock.id })
          activeBlock = undefined
        }

        const handleEvent = (event: StepEvent) => {
          if (cancelled || finished) return
          if (event.type === "text-delta") {
            if (activeBlock?.kind !== "text") {
              closeActiveBlock()
              const id = `${messageId}:${blockIndex++}`
              activeBlock = { kind: "text", id }
              controller.enqueue({ type: "text-start", id })
            }
            controller.enqueue({ type: "text-delta", id: activeBlock.id, delta: event.text })
            return
          }
          if (event.type === "reasoning-delta") {
            if (activeBlock?.kind !== "reasoning") {
              closeActiveBlock()
              const id = `${messageId}:${blockIndex++}`
              activeBlock = { kind: "reasoning", id }
              controller.enqueue({ type: "reasoning-start", id })
            }
            controller.enqueue({ type: "reasoning-delta", id: activeBlock.id, delta: event.text })
            return
          }
          if (event.type === "tool-call") {
            closeActiveBlock()
            controller.enqueue({
              type: "tool-call",
              toolCallId: event.toolCallId,
              toolName: event.toolName,
              input: event.input,
            })
            return
          }
          if (event.type === "native-call") {
            closeActiveBlock()
            controller.enqueue({
              type: "tool-call",
              toolCallId: event.toolCallId,
              toolName: event.toolName,
              input: event.input,
              providerExecuted: true,
            })
            return
          }
          if (event.type === "native-result") {
            closeActiveBlock()
            controller.enqueue({
              type: "tool-result",
              toolCallId: event.toolCallId,
              toolName: event.toolName,
              // OpenCode reads plain text as the error, and needs the type to show other output as text.
              result: event.isError ? event.output : { type: "text", value: event.output },
              isError: event.isError,
            })
            return
          }
          if (event.type === "finish") {
            closeActiveBlock()
            finished = true
            controller.enqueue({
              type: "finish",
              finishReason: {
                unified: event.reason,
                raw: event.reason === "tool-calls" ? "tool_use" : event.reason,
              },
              usage: toLanguageModelUsage(event.usage),
            })
            return
          }
          if (event.type === "error") {
            closeActiveBlock()
            finished = true
            controller.enqueue({ type: "error", error: event.error })
          }
        }

        controller.enqueue({ type: "stream-start", warnings: [] })
        controller.enqueue({ type: "response-metadata", id: messageId, modelId: this.modelId })

        task = this.sessions
          .run({
            sessionID,
            agent: headers[AGENT_HEADER],
            isTitle: kind === "title",
            modelId: this.modelId,
            effort,
            prompt: options.prompt,
            tools: isPrimary ? tools : [],
            emit: handleEvent,
            signal,
          })
          .then(
            () => {
              if (!cancelled) {
                closeActiveBlock()
                controller.close()
              }
            },
            (error) => {
              if (!cancelled) {
                closeActiveBlock()
                controller.error(error)
              }
            },
          )
      },
      cancel: () => {
        cancelled = true
        abort.abort()
        return task
      },
    })

    return { stream }
  }
}

function parseEffort(value: unknown): EffortLevel | undefined {
  if (typeof value !== "string") return undefined
  return EFFORT_ORDER.find((level) => level === value)
}
