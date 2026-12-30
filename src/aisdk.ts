import type { Plugin } from "@opencode/plugin"
import {
  AGENT_HEADER,
  PROVIDER_ID,
  PROVIDER_PACKAGE,
  REQUEST_KIND_HEADER,
  SESSION_ID_HEADER,
} from "./constants.ts"
import { acceptsAudio, disguiseAudioParts } from "./audio.ts"
import type { AgySessionManager } from "./agy/sessions.ts"
import { AcpLanguageModel } from "./acp/language-model.ts"

export async function registerAISDK(ctx: Plugin.Context, sessions: AgySessionManager): Promise<void> {
  await ctx.aisdk.hook(
    "sdk",
    (event) => {
      if (event.package !== PROVIDER_PACKAGE) return
      event.sdk = {
        languageModel: (modelID: string) => new AcpLanguageModel(modelID, sessions),
      }
    },
    { providerID: PROVIDER_ID },
  )

  await ctx.session.hook(
    "model.request",
    (event) => {
      event.headers[REQUEST_KIND_HEADER] = event.kind
      event.headers[AGENT_HEADER] = event.agent
      if (event.sessionID) {
        event.headers[SESSION_ID_HEADER] = event.sessionID
      }
    },
    { providerID: PROVIDER_ID },
  )

  for (const name of ["context", "compaction", "generate"] as const) {
    await ctx.session.hook(
      name,
      (event) => {
        if (acceptsAudio(event.model.id)) disguiseAudioParts(event.messages)
      },
      { providerID: PROVIDER_ID },
    )
  }

  // Avoid blindly replaying an entire agentic CLI turn on permanent auth/quota errors.
  await ctx.session.hook(
    "retry",
    (event) => {
      event.decision = { retry: false }
    },
    { providerID: PROVIDER_ID },
  )
}
