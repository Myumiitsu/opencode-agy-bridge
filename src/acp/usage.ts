import type { AcpUsage } from "./client.ts"

export function mergeAcpUsage(prev: AcpUsage | undefined, next: AcpUsage | undefined): AcpUsage | undefined {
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
 * Agents report cumulative `turnUsage` across all LLM steps inside a single `session/prompt`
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
 * (e.g. while the agent uses its own tools). Keeps the latest LLM call's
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

/**
 * An agent can request several tool rounds from one model call, so some OpenCode steps have no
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
