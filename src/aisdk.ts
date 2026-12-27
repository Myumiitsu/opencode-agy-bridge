import type { Plugin } from "@opencode/plugin"
import {
  PROVIDER_ID,
  PROVIDER_PACKAGE,
  REQUEST_KIND_HEADER,
  SESSION_ID_HEADER,
} from "./constants.ts"
import type { AgySessionManager } from "./agy/sessions.ts"
import { AgyLanguageModel } from "./language-model.ts"

export async function registerAISDK(ctx: Plugin.Context, sessions: AgySessionManager): Promise<void> {
  await ctx.aisdk.hook(
    "sdk",
    (event) => {
      if (event.package !== PROVIDER_PACKAGE) return
      event.sdk = {
        languageModel: (modelID: string) => new AgyLanguageModel(modelID, sessions),
      }
    },
    { providerID: PROVIDER_ID },
  )

  await ctx.session.hook(
    "model.request",
    (event) => {
      event.headers[REQUEST_KIND_HEADER] = event.kind
      if (event.sessionID) {
        event.headers[SESSION_ID_HEADER] = event.sessionID
      }
    },
    { providerID: PROVIDER_ID },
  )

  // Avoid blindly replaying an entire agentic CLI turn on permanent auth/quota errors.
  await ctx.session.hook(
    "retry",
    (event) => {
      event.decision = { retry: false }
    },
    { providerID: PROVIDER_ID },
  )
}
