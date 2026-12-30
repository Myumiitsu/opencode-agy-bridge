import assert from "node:assert/strict"
import test from "node:test"
import {
  mergeCatalogModels,
  parseAgyModelsOutput,
  resolveAgyModelId,
  sanitizeErrorMessage,
} from "../src/agy/catalog.ts"

const SAMPLE_OUTPUT = [
  "gemini-4-neon-high\tGemini Neon (High)",
  "gemini-4-neon-xhigh\tGemini Neon (XHigh)",
  "gemini-4-neon-medium\tGemini Neon (Medium)",
  "gemini-4-neon-low\tGemini Neon (Low)",
  "gemini-4-hydrogen-medium\tGemini Hydrogen (Medium)",
  "gemini-helium-medium\tGemini Helium (Medium)",
  "gemini-helium-high\tGemini Helium (High)",
  "claude-opus-5-5-low\tClaude Opus 5.5 (Low)",
  "claude-opus-5-5-high\tClaude Opus 5.5 (High)",
  "Fetching available models...",
].join("\n")

test("parseAgyModelsOutput groups families, orders efforts, and hides legacy hydrogen when helium exists", () => {
  const models = parseAgyModelsOutput(SAMPLE_OUTPUT)
  const ids = models.map((m) => m.id)
  assert.deepEqual(ids, ["gemini-4-neon", "gemini-helium", "claude-opus-5-5"])

  const neon = models.find((m) => m.id === "gemini-4-neon")!
  assert.equal(neon.name, "Gemini 4 Neon")
  assert.deepEqual(neon.efforts, ["low", "medium", "high", "xhigh"])
  assert.equal(neon.defaultEffort, "medium")
  assert.equal(neon.agyModelIds.xhigh, "gemini-4-neon-xhigh")

  const opus = models.find((m) => m.id === "claude-opus-5-5")!
  assert.equal(opus.name, "Claude Opus 5.5")
  assert.deepEqual(opus.efforts, ["low", "high"])
  assert.equal(opus.defaultEffort, "high")
})

test("mergeCatalogModels preserves removed models as hidden", () => {
  const saved = parseAgyModelsOutput(SAMPLE_OUTPUT)
  const discovered = parseAgyModelsOutput("gemini-4-neon-medium\tGemini Neon (Medium)\n")
  const merged = mergeCatalogModels(discovered, saved)

  const neon = merged.find((m) => m.id === "gemini-4-neon")!
  const opus = merged.find((m) => m.id === "claude-opus-5-5")!
  assert.equal(neon.hidden, false)
  assert.equal(opus.hidden, true)
})

test("resolveAgyModelId resolves family + effort and falls back cleanly", () => {
  const catalog = parseAgyModelsOutput(SAMPLE_OUTPUT)
  assert.deepEqual(resolveAgyModelId("gemini-4-neon", "xhigh", catalog), {
    agyModelId: "gemini-4-neon-xhigh",
    family: "gemini-4-neon",
    effort: "xhigh",
  })
  assert.deepEqual(resolveAgyModelId("gemini-4-neon", undefined, catalog), {
    agyModelId: "gemini-4-neon-medium",
    family: "gemini-4-neon",
    effort: "medium",
  })
  assert.deepEqual(resolveAgyModelId("claude-sonnet-5-5-high", undefined, catalog), {
    agyModelId: "claude-sonnet-5-5-high",
    family: "claude-sonnet-5-5",
    effort: "high",
  })
})

test("sanitizeErrorMessage redacts URLs and emails", () => {
  const cleaned = sanitizeErrorMessage("Failed for user@example.com at https://secret.example.com/auth?code=123")
  assert.equal(cleaned, "Failed for [redacted-email] at [redacted-url]")
})

test("models without an effort suffix are listed and keep their exact ID", () => {
  const models = parseAgyModelsOutput("gemini-pro-orchestrator\tOrchestrator (Carbon)\nunlabelled-model\nerror\tNo\n")
  assert.deepEqual(models.map((m) => [m.id, m.name, m.efforts]), [["gemini-pro-orchestrator", "Orchestrator (Carbon)", []]])
  assert.equal(resolveAgyModelId("gemini-pro-orchestrator", "high", models).agyModelId, "gemini-pro-orchestrator")
})
