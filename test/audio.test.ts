import assert from "node:assert/strict"
import test from "node:test"
import { acceptsAudio, disguiseAudioParts, disguiseAudioType, restoreAudioType } from "../src/audio.ts"

class Asset {
  source: any
  mediaType: string
  info: unknown
  native: unknown
  constructor(input: any) {
    this.source = input.source
    this.mediaType = input.source.mediaType
    this.info = input.info
    this.native = input.native
  }
}
class UserMessage {
  role = "user"
  content: any[]
  constructor(content: any[]) {
    this.content = content
  }
}

const media = (mediaType: string) => ({
  type: "media",
  filename: "clip",
  media: new Asset({ source: { type: "base64", data: "AAAA", mediaType } }),
})

test("audio media types round-trip and other types are untouched", () => {
  assert.equal(restoreAudioType(disguiseAudioType("audio/wav")), "audio/wav")
  assert.ok(!disguiseAudioType("audio/mpeg").startsWith("audio/"))
  assert.equal(disguiseAudioType("image/png"), "image/png")
  assert.equal(restoreAudioType("application/pdf"), "application/pdf")
})

test("only audio parts are relabelled, keeping classes and data", () => {
  const image = media("image/png")
  const messages = [new UserMessage([media("audio/wav"), image]), new UserMessage([image])]
  const untouched = messages[1]
  disguiseAudioParts(messages)

  const [audio, sameImage] = messages[0]!.content
  assert.ok(messages[0] instanceof UserMessage)
  assert.ok(audio.media instanceof Asset)
  assert.equal(restoreAudioType(audio.media.mediaType), "audio/wav")
  assert.notEqual(audio.media.mediaType, "audio/wav")
  assert.equal(audio.media.source.data, "AAAA")
  assert.equal(audio.filename, "clip")
  assert.equal(sameImage, image)
  assert.equal(messages[1], untouched)
})

test("audio is limited to Gemini models", () => {
  assert.ok(acceptsAudio("gemini-4-neon"))
  assert.ok(!acceptsAudio("claude-sonnet-5-5"))
})
