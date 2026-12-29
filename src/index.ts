import { Plugin } from "@opencode/plugin"
import { PLUGIN_ID, PROVIDER_ID, readPluginOptions } from "./constants.ts"
import { probeAgyStatus } from "./agy/catalog.ts"
import { AgySessionManager } from "./agy/sessions.ts"
import { registerAISDK } from "./aisdk.ts"
import { registerIntegration } from "./integration.ts"
import { registerProvider } from "./provider.ts"

export default Plugin.define({
  id: PLUGIN_ID,
  setup: async (ctx) => {
    const options = readPluginOptions(ctx.options as Record<string, unknown> | undefined)
    const sessions = new AgySessionManager(ctx.location.directory, options)

    const provider = await registerProvider(ctx, sessions)
    const integration = await registerIntegration(ctx)
    await registerAISDK(ctx, sessions)

    let refreshing: Promise<void> | undefined
    const refresh = () => {
      if (refreshing) return refreshing
      refreshing = (async () => {
        const status = await probeAgyStatus(options)
        // Without a cached catalog there are no models to select, so say why.
        if ("message" in status) console.warn(`[${PLUGIN_ID}] ${status.message}`)
        await provider.applyStatus(status)
        await integration.reportStatus(status)
      })().finally(() => {
        refreshing = undefined
      })
      return refreshing
    }

    // If AGY Bridge is already connected, refresh so models and auth status stay current. Without a
    // cached catalog, wait for it: a one-shot `opencode run` would otherwise find no models.
    const activeConnection = await ctx.integration.connection.active(PROVIDER_ID)
    if (activeConnection) {
      const refreshed = refresh().catch(() => {})
      if (!provider.hasCachedModels()) await refreshed
    }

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
          if (event.type === "session.deleted") {
            void sessions.retire(event.data.sessionID)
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
