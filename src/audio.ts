/**
 * OpenCode replaces `audio/*` attachments with an error text on `aisdk:` providers, even when the
 * model accepts audio. That filter runs after the session `context` hooks and only matches image,
 * audio, video and PDF types, so the hook relabels audio with a private type and the provider
 * restores it before sending it to `agy`.
 */
const DISGUISE_PREFIX = "application/vnd.agy-bridge.audio."

/** Only Gemini models answered audio through `agy`; Claude models never replied. */
export function acceptsAudio(modelID: string): boolean {
  return modelID.startsWith("gemini-")
}

export function disguiseAudioType(mediaType: string): string {
  return mediaType.toLowerCase().startsWith("audio/")
    ? DISGUISE_PREFIX + mediaType.slice("audio/".length)
    : mediaType
}

export function restoreAudioType(mediaType: string): string {
  return mediaType.startsWith(DISGUISE_PREFIX) ? `audio/${mediaType.slice(DISGUISE_PREFIX.length)}` : mediaType
}

interface MediaAsset {
  readonly mediaType: string
  readonly source: { readonly type: string; readonly mediaType?: string }
  readonly info?: unknown
  readonly native?: unknown
}

/** Relabels inline audio attachments in place. The hook's message list is this request's own copy. */
export function disguiseAudioParts(messages: Array<any>): void {
  messages.forEach((message, index) => {
    let changed = false
    const content = message.content.map((part: any) => {
      if (part.type !== "media") return part
      const media = part.media as MediaAsset
      if (!media.mediaType.toLowerCase().startsWith("audio/")) return part
      if (media.source.type !== "base64" && media.source.type !== "bytes") return part
      changed = true
      // `media` is a class instance that OpenCode checks by type, so rebuild it with its own class.
      const Asset = media.constructor as new (input: object) => MediaAsset
      const source = { ...media.source, mediaType: disguiseAudioType(media.mediaType) }
      return { ...part, media: new Asset({ source, info: media.info, native: media.native }) }
    })
    if (!changed) return
    // Keep the message's class for the same reason.
    messages[index] = Object.assign(Object.create(Object.getPrototypeOf(message)), message, { content })
  })
}
