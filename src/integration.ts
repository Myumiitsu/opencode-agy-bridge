import type { Connection, Plugin } from "@opencode/plugin"
import { METHOD_ID, PROVIDER_ID, PROVIDER_NAME } from "./constants.ts"
import type { AgyStatus } from "./agy/catalog.ts"

export interface IntegrationController {
  readonly reportStatus: (status: AgyStatus) => Promise<void>
}

function toConnectionProblem(status: AgyStatus): Connection.Status | undefined {
  if (status.type === "missing" || status.type === "unauthenticated" || status.type === "failed") {
    return {
      status: "needs_auth",
      message: status.message,
    }
  }
  return undefined
}

export async function registerIntegration(ctx: Plugin.Context): Promise<IntegrationController> {
  await ctx.integration.transform((editor) => {
    editor.update(PROVIDER_ID, (integration) => {
      integration.name = PROVIDER_NAME
    })
    editor.method.update({
      integrationID: PROVIDER_ID,
      method: {
        id: METHOD_ID,
        type: "external",
        label: PROVIDER_NAME,
      },
    })
  })

  return {
    async reportStatus(status: AgyStatus) {
      if (status.type === "checking") return
      const connection = await ctx.integration.connection.active(PROVIDER_ID)
      if (!connection) return
      await ctx.integration.connection.status({
        integrationID: PROVIDER_ID,
        connection,
        status: toConnectionProblem(status),
      })
    },
  }
}
