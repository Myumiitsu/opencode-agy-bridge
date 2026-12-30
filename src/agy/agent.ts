import { readFileSync } from "node:fs"
import type { AcpAgent } from "../acp/agent.ts"
import { restoreAudioType } from "../audio.ts"
import { MCP_SERVER_NAME, PLUGIN_ID, PROVIDER_ID, type AgyPluginOptions } from "../constants.ts"
import { buildAgyEnv, resolveAgyBinary } from "./binary.ts"
import { resolveAgyModelId, type CatalogModel } from "./catalog.ts"
import { AgyCustomization, describeTools, personalInstructions } from "./customization.ts"
import { EDIT_TOOLS, isOpenCodeTool, parseNativeToolUpdate, toOpenCodeDisplay, toolsForAgy } from "./native-tools.ts"

const { version } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
  version: string
}

export interface AgyAgent extends AcpAgent {
  catalog: readonly CatalogModel[]
  binaryPath: string | undefined
}

export function createAgyAgent(options: AgyPluginOptions): AgyAgent {
  const agent: AgyAgent = {
    name: "agy",
    providerID: PROVIDER_ID,
    clientInfo: { name: PLUGIN_ID, title: "AGY Bridge for OpenCode", version },
    // Shows OpenCode's tools to the model directly instead of behind a lookup.
    sessionMeta: { antigravity: { eagerMcpServers: [MCP_SERVER_NAME] } },
    signInHint: "Antigravity CLI (`agy`) is not signed in. Run `agy login` in your terminal, then try again.",
    notFoundMessage:
      "Antigravity CLI (`agy`) was not found. Install `agy` (or set `agyPath` in plugin options) and run `agy login`.",
    // `agy acp` truncates a single `<USER_REQUEST>` past 64 KiB, which clips the latest user message at the end.
    promptLimitBytes: 60_000,
    editTools: EDIT_TOOLS,
    stepHoldingTools: new Set(["read_file", "write_file", "edit_file", "run_command", "search_web"]),
    // `agy` ends its turn with the question as text.
    hiddenTools: new Set(["ask_question"]),
    catalog: [],
    binaryPath: undefined,
    command: () => agent.binaryPath ?? resolveAgyBinary(options)?.path,
    args: (dir) => [
      "acp",
      ...(options.sandbox ? ["--sandbox"] : []),
      ...(options.disableTelemetry ? ["--disable-telemetry"] : []),
      "--include-default-customizations=false",
      "--add-dir",
      dir,
      ...(options.extraArgs ?? []),
    ],
    env: () => buildAgyEnv(options),
    resolveModel: (modelId, effort) => {
      const resolved = resolveAgyModelId(modelId, effort, agent.catalog)
      return { agentModelId: resolved.agyModelId, effort: resolved.effort }
    },
    createWorkspace: (endpoint) => new AgyCustomization(endpoint),
    turnUsage: (update) =>
      (update._meta as { antigravity?: { turnUsage?: Record<string, unknown> } } | undefined)?.antigravity?.turnUsage,
    offeredTools: (tools, prompt) => describeTools(toolsForAgy(tools), prompt),
    isBridgeTool: isOpenCodeTool,
    parseToolUpdate: parseNativeToolUpdate,
    displayTool: toOpenCodeDisplay,
    instructions: personalInstructions,
    mediaType: restoreAudioType,
  }
  return agent
}
