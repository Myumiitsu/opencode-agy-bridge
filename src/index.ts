import { Plugin } from "@opencode/plugin"
import { PLUGIN_ID, PROVIDER_ID, readPluginOptions } from "./constants.ts"
import { probeAgyStatus } from "./agy/catalog.ts"
import { AgySessionManager } from "./agy/sessions.ts"
import { registerAISDK } from "./aisdk.ts"
import { registerIntegration } from "./integration.ts"
import { createAuthorizer } from "./agy/permissions.ts"
import { registerProvider, type ProviderController } from "./provider.ts"

export default Plugin.define({
  id: PLUGIN_ID,
  setup: async (ctx) => {
    const options = readPluginOptions(ctx.options as Record<string, unknown> | undefined)
    let provider: ProviderController | undefined
    const sessions = new AgySessionManager(ctx.location.directory, options, {
      storage: ctx.storage,
      authorize: createAuthorizer(ctx, options),
      onContextSize: (modelId, size) => {
        void provider?.observeContextSize(modelId, size).catch((error) => {
          console.warn(`[${PLUGIN_ID}] could not save the context size:`, error)
        })
      },
      agentPrompt: async (agent) => {
        const { data } = await ctx.agent.get({ agentID: agent })
        const rules = typeof data.instructions === "string" ? data.instructions : data.instructions?.selected
        return [data.system, rules].filter(Boolean).join("\n\n") || undefined
      },
    })

    const registered = (provider = await registerProvider(ctx, sessions))
    const integration = await registerIntegration(ctx)
    await registerAISDK(ctx, sessions)

    let refreshing: Promise<void> | undefined
    const refresh = () => {
      if (refreshing) return refreshing
      refreshing = (async () => {
        const status = await probeAgyStatus(options)
        // Without a cached catalog there are no models to select, so say why.
        if ("message" in status) console.warn(`[${PLUGIN_ID}] ${status.message}`)
        await registered.applyStatus(status)
        await integration.reportStatus(status)
      })().finally(() => {
        refreshing = undefined
      })
      return refreshing
    }

    // Read the models at startup so no /connect step is needed. Without a cached catalog, wait for
    // it: a one-shot `opencode run` would otherwise find no models.
    const refreshed = refresh().catch(() => {})
    if (!registered.hasCachedModels()) await refreshed

    const controller = new AbortController()

    // Re-probe when the user connects AGY Bridge or clicks "Try Again" in /connect,
    // and manage worker lifecycles on session completion / deletion.
    void (async () => {
      try {
        const stream = ctx.event.subscribe({
          types: [
            "credential.switched",
            "session.execution.succeeded",
            "session.execution.failed",
            "session.execution.interrupted",
            "session.deleted",
            "session.inbox.enqueued",
          ],
          signal: controller.signal,
        })
        for await (const event of stream) {
          if (controller.signal.aborted) break
          if (event.type === "credential.switched") {
            if (event.data.integrationID === PROVIDER_ID && event.data.credentialID !== null) {
              void refresh()
            }
            continue
          }
          if (event.type === "session.inbox.enqueued") {
            if (event.data.item.type === "user" && event.data.item.delivery === "steer") sessions.steer(event.data.sessionID)
            continue
          }
          if (event.type === "session.deleted") {
            void sessions.forget(event.data.sessionID)
            continue
          }
          if (event.type === "session.execution.interrupted") {
            void sessions.interrupted(event.data.sessionID)
            continue
          }
          sessions.idle(event.data.sessionID)
        }
      } catch {
        // Subscription closed on plugin unload.
      }
    })()

    return async () => {
      controller.abort()
      await sessions.disposeAll()
    }
  },
})
