import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { EFFORT_ORDER, type AgyPluginOptions, type EffortLevel } from "../constants.ts"
import { buildAgyEnv, resolveAgyBinary } from "./binary.ts"

const execFileAsync = promisify(execFile)

export interface CatalogModel {
  /** Family ID exposed in OpenCode (e.g. "gemini-4-neon" or "claude-opus-5-5"). */
  readonly id: string
  /** Human-readable display name (e.g. "Gemini 4 Neon" or "Claude Opus 5.5"). */
  readonly name: string
  /** Supported effort variants in canonical order. */
  readonly efforts: readonly EffortLevel[]
  /** Default effort variant when none is explicitly selected. */
  readonly defaultEffort: EffortLevel
  /** Map from effort level to exact `agy` model ID (e.g. { high: "gemini-4-neon-high" }). */
  readonly agyModelIds: Readonly<Record<string, string>>
  /** Optional context window size in tokens. */
  readonly contextWindow?: number
  /** Hidden/deprecated models kept for existing sessions. */
  readonly hidden?: boolean
}

export interface CatalogData {
  readonly models: readonly CatalogModel[]
}

export type AgyStatus =
  | { readonly type: "checking" }
  | { readonly type: "missing"; readonly message: string }
  | { readonly type: "unauthenticated"; readonly message: string }
  | { readonly type: "failed"; readonly message: string }
  | { readonly type: "ready"; readonly binaryPath: string; readonly models: readonly CatalogModel[] }

const MODEL_KEY_RE = /^([a-z0-9]+(?:[._-][a-z0-9]+)*)-(low|medium|high|xhigh|max)$/
/** Models such as the orchestrators have no effort suffix. */
const PLAIN_MODEL_KEY_RE = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/
/** A line without a label is only believed for these families; it could be any message otherwise. */
const KNOWN_FAMILY_RE = /^(?:gemini|claude)-/
const LABEL_EFFORT_RE = /^(.+?)\s*\(([A-Za-z]+)\)$/

const GEMINI_SHORT_LABELS: Readonly<Record<string, string>> = {
  "gemini-4-neon": "Gemini 4 Neon",
  "gemini-4-carbon": "Gemini 4 Carbon",
  "gemini-4-hydrogen": "Gemini 4 Hydrogen",
}

const AUTH_ERROR_RE = /\b(login|log in|sign in|unauthenticated|unauthorized|not authenticated|credentials|auth)\b/i

function sortEfforts(efforts: Iterable<EffortLevel>): EffortLevel[] {
  const unique = new Set(efforts)
  return EFFORT_ORDER.filter((level) => unique.has(level))
}

function pickDefaultEffort(efforts: readonly EffortLevel[]): EffortLevel {
  if (efforts.includes("medium")) return "medium"
  if (efforts.includes("high")) return "high"
  return efforts[0] ?? "medium"
}

function normalizeDisplayName(family: string, rawLabel: string): string {
  const mapped = GEMINI_SHORT_LABELS[family]
  if (mapped) return mapped
  const match = LABEL_EFFORT_RE.exec(rawLabel.trim())
  if (match && match[1]) return match[1].trim()
  return family
    .split("-")
    .map((part) => (part ? part[0]!.toUpperCase() + part.slice(1) : part))
    .join(" ")
}

/**
 * Parses `agy models` tab-separated output (`<id>\t<label>`) into grouped model families
 * with effort variants, matching how OpenCode's native provider pickers present models.
 */
export function parseAgyModelsOutput(output: string): CatalogModel[] {
  const grouped = new Map<
    string,
    {
      name: string
      efforts: Set<EffortLevel>
      agyModelIds: Record<string, string>
    }
  >()

  const plain = new Map<string, CatalogModel>()

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const tabIndex = line.indexOf("\t")
    const key = (tabIndex === -1 ? line : line.slice(0, tabIndex)).trim()
    const label = (tabIndex === -1 ? "" : line.slice(tabIndex + 1)).trim()
    if (!key || key.length > 96) continue
    if (tabIndex === -1 && !KNOWN_FAMILY_RE.test(key)) continue

    const match = MODEL_KEY_RE.exec(key)
    if (!match) {
      // Model IDs have a separator or a version number; stray words have neither.
      if (PLAIN_MODEL_KEY_RE.test(key) && /[._\d-]/.test(key)) {
        plain.set(key, { id: key, name: label || key, efforts: [], defaultEffort: "medium", agyModelIds: { medium: key } })
      }
      continue
    }
    const family = match[1]!
    const effort = match[2]! as EffortLevel

    let entry = grouped.get(family)
    if (!entry) {
      entry = {
        name: normalizeDisplayName(family, label),
        efforts: new Set<EffortLevel>(),
        agyModelIds: {},
      }
      grouped.set(family, entry)
    }
    entry.efforts.add(effort)
    entry.agyModelIds[effort] = key
  }

  // Hide legacy hydrogen alias when helium is present (matches Antigravity catalog behavior).
  if (grouped.has("gemini-helium")) {
    grouped.delete("gemini-4-hydrogen")
  }

  const models: CatalogModel[] = []
  for (const [id, entry] of grouped.entries()) {
    const efforts = sortEfforts(entry.efforts)
    if (efforts.length === 0) continue
    models.push({
      id,
      name: entry.name,
      efforts,
      defaultEffort: pickDefaultEffort(efforts),
      agyModelIds: entry.agyModelIds,
    })
  }
  return [...models, ...[...plain.values()].filter((model) => !grouped.has(model.id))]
}

/**
 * Merges newly discovered models with previously cached models so existing sessions
 * referencing older model IDs keep working (marked hidden/deprecated in pickers).
 */
export function mergeCatalogModels(
  discovered: readonly CatalogModel[],
  saved: readonly CatalogModel[],
): CatalogModel[] {
  const result = new Map<string, CatalogModel>()
  for (const model of discovered) {
    const existing = saved.find((item) => item.id === model.id)
    result.set(model.id, {
      ...model,
      contextWindow: model.contextWindow ?? existing?.contextWindow,
      hidden: false,
    })
  }
  for (const model of saved) {
    if (!result.has(model.id)) {
      result.set(model.id, { ...model, hidden: true })
    }
  }
  return [...result.values()]
}

export function sanitizeErrorMessage(raw: string): string {
  return raw
    .replace(/https?:\/\/\S+/g, "[redacted-url]")
    .replace(/[\w.-]+@[\w.-]+/g, "[redacted-email]")
    .trim()
    .slice(0, 240)
}

export async function probeAgyStatus(options: AgyPluginOptions = {}): Promise<AgyStatus> {
  const binary = resolveAgyBinary(options)
  if (!binary) {
    return {
      type: "missing",
      message:
        "Antigravity CLI (`agy`) was not found on PATH. Install `agy` (or set `agyPath` in plugin options), then run `agy login`.",
    }
  }

  try {
    const env = buildAgyEnv(options)
    const { stdout, stderr } = await execFileAsync(binary.path, ["models"], {
      env,
      timeout: 30_000,
      maxBuffer: 2 * 1024 * 1024,
    })
    const models = parseAgyModelsOutput(stdout)
    if (models.length === 0) {
      const combined = `${stderr ?? ""}\n${stdout ?? ""}`.trim()
      if (AUTH_ERROR_RE.test(combined)) {
        return {
          type: "unauthenticated",
          message: "Antigravity CLI (`agy`) is not signed in. Run `agy login` in your terminal, then restart OpenCode.",
        }
      }
      return {
        type: "failed",
        message: "Antigravity CLI (`agy models`) returned no supported models. Run `agy login` and try again.",
      }
    }
    return { type: "ready", binaryPath: binary.path, models }
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { stderr?: string; stdout?: string }
    if (err?.code === "ENOENT") {
      return {
        type: "missing",
        message: "Antigravity CLI (`agy`) could not be executed. Install `agy`, then run `agy login`.",
      }
    }
    const detail = sanitizeErrorMessage(err?.stderr || err?.stdout || err?.message || String(error))
    if (AUTH_ERROR_RE.test(detail)) {
      return {
        type: "unauthenticated",
        message: "Antigravity CLI (`agy`) requires sign-in. Run `agy login` in your terminal, then restart OpenCode.",
      }
    }
    return {
      type: "failed",
      message: detail ? `Antigravity CLI error: ${detail}` : "Failed to query `agy models`.",
    }
  }
}

export function resolveAgyModelId(
  modelId: string,
  effort: EffortLevel | undefined,
  catalog: readonly CatalogModel[],
): { readonly agyModelId: string; readonly family: string; readonly effort: EffortLevel } {
  const entry = catalog.find((item) => item.id === modelId)
  if (entry) {
    const chosenEffort = effort && entry.efforts.includes(effort) ? effort : entry.defaultEffort
    const mapped = entry.agyModelIds[chosenEffort] ?? `${entry.id}-${chosenEffort}`
    return { agyModelId: mapped, family: entry.id, effort: chosenEffort }
  }

  // Fallback if caller passed a full `<family>-<effort>` ID directly.
  const match = MODEL_KEY_RE.exec(modelId)
  if (match) {
    const family = match[1]!
    const parsedEffort = (effort ?? match[2]!) as EffortLevel
    return { agyModelId: `${family}-${parsedEffort}`, family, effort: parsedEffort }
  }

  const chosenEffort = effort ?? "medium"
  // Orchestrators have no effort variants, so their ID is already complete.
  if (modelId.includes("orchestrator")) return { agyModelId: modelId, family: modelId, effort: chosenEffort }
  return { agyModelId: `${modelId}-${chosenEffort}`, family: modelId, effort: chosenEffort }
}
