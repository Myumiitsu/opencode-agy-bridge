import { Model, Provider, type Plugin } from "@opencode/plugin"
import { CATALOG_KEY, PROVIDER_ID, PROVIDER_NAME, PROVIDER_PACKAGE } from "./constants.ts"
import { mergeCatalogModels, type AgyStatus, type CatalogData, type CatalogModel } from "./agy/catalog.ts"
import type { AgySessionManager } from "./agy/sessions.ts"

const providerId = Provider.ID.make(PROVIDER_ID)

function parseStoredCatalog(raw: unknown): CatalogData {
  if (!raw || typeof raw !== "object") return { models: [] }
  const candidate = raw as { models?: unknown }
  if (!Array.isArray(candidate.models)) return { models: [] }
  const models = candidate.models.filter(
    (item): item is CatalogModel =>
      Boolean(item) &&
      typeof item === "object" &&
      typeof (item as CatalogModel).id === "string" &&
      typeof (item as CatalogModel).name === "string" &&
      Array.isArray((item as CatalogModel).efforts),
  )
  return { models }
}

function toOpenCodeModel(model: CatalogModel): Model.Info {
  const defaults = Model.Info.default(providerId, Model.ID.make(model.id))
  const familyPrefix = model.id.startsWith("claude-") ? "claude" : model.id.startsWith("gemini-") ? "gemini" : undefined
  return {
    ...defaults,
    name: model.name,
    family: familyPrefix ? Model.Family.make(model.id) : undefined,
    limit: { context: model.contextWindow ?? 1_048_576, output: 65_536 },
    // Audio verified through agy ACP on gemini-4-neon and gemini-helium only; Claude audio
    // did not return in the probe, so it stays text/image/pdf until verified.
    capabilities: {
      tools: true,
      input: familyPrefix === "gemini" ? ["text", "image", "pdf", "audio"] : ["text", "image", "pdf"],
      output: ["text"],
    },
    variants: model.efforts.map((effort) => ({
      id: Model.VariantID.make(effort),
      settings: { effort },
    })),
    experimental: {
      defaultVariant: Model.VariantID.make(model.defaultEffort),
    },
    cost: [],
    status: model.hidden ? "deprecated" : "active",
  }
}

export interface ProviderController {
  readonly applyStatus: (status: AgyStatus) => Promise<void>
  readonly hasCachedModels: () => boolean
}

export async function registerProvider(
  ctx: Plugin.Context,
  sessions: AgySessionManager,
): Promise<ProviderController> {
  const current: { catalog: CatalogData } = {
    catalog: parseStoredCatalog(await ctx.storage.get(CATALOG_KEY)),
  }
  sessions.setCatalog(current.catalog.models)

  await ctx.provider.transform((editor) => {
    editor.add({
      info: {
        id: providerId,
        name: PROVIDER_NAME,
        activation: "auto",
        package: `aisdk:${PROVIDER_PACKAGE}`,
      },
      models: current.catalog.models.map(toOpenCodeModel),
    })
  })

  return {
    hasCachedModels: () => current.catalog.models.length > 0,
    async applyStatus(status: AgyStatus) {
      if (status.type !== "ready") return
      const stored = parseStoredCatalog(await ctx.storage.get(CATALOG_KEY))
      const merged = mergeCatalogModels(status.models, stored.models)
      sessions.setCatalog(merged, status.binaryPath)

      const next: CatalogData = { models: merged }
      if (JSON.stringify(next) === JSON.stringify(current.catalog)) return
      current.catalog = next
      // JSON round-trip yields a plain, storage-safe value (drops undefined optional fields).
      await ctx.storage.set(CATALOG_KEY, JSON.parse(JSON.stringify(next)))
      await ctx.provider.reload()
    },
  }
}
