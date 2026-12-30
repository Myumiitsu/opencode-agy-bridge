import { createHash, randomBytes, randomUUID } from "node:crypto"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { fileURLToPath } from "node:url"
import type { LanguageModelV3FunctionTool } from "@ai-sdk/provider"
import { MCP_SERVER_NAME } from "./constants.ts"
import type { Verdict } from "./permissions.ts"
import type { AgentToolCall } from "./client.ts"
import { ToolOutputStore } from "./tool-output.ts"

export interface McpToolDefinition {
  readonly name: string
  readonly description?: string
  readonly inputSchema: Record<string, unknown>
}

export interface McpToolCallResult {
  readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>
  readonly isError?: boolean
}

export interface BridgedToolCallEvent {
  readonly toolCallId: string
  readonly toolName: string
  readonly input: string
}

const MAX_SHORT_NAME = 56

export function toBridgeToolName(originalName: string): string {
  if (originalName.length <= MAX_SHORT_NAME && /^[a-zA-Z0-9_-]+$/.test(originalName)) {
    return originalName
  }
  const hash = createHash("sha256").update(originalName).digest("hex").slice(0, 10)
  return `${originalName.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, MAX_SHORT_NAME - 11)}_${hash}`
}

export function resolveOriginalToolName(
  bridgeName: string,
  tools: readonly LanguageModelV3FunctionTool[],
): string | undefined {
  return tools.find((tool) => toBridgeToolName(tool.name) === bridgeName)?.name
}

function formatSchemaType(schema: unknown, depth = 0): string {
  if (!schema || typeof schema !== "object") return "any"
  const s = schema as Record<string, unknown>

  if (Array.isArray(s.enum) && s.enum.length > 0 && s.enum.length <= 5) {
    return s.enum.map((v) => JSON.stringify(v)).join("|")
  }

  const rawType = Array.isArray(s.type) ? s.type.join("|") : typeof s.type === "string" ? s.type : undefined

  if (rawType === "array") {
    return `Array<${formatSchemaType(s.items, depth + 1)}>`
  }

  if (rawType === "object" && s.properties && typeof s.properties === "object" && depth < 2) {
    const props = s.properties as Record<string, unknown>
    const reqSet = new Set(Array.isArray(s.required) ? s.required.filter((r): r is string => typeof r === "string") : [])
    const keys = Object.keys(props)
    if (keys.length > 0) {
      const shown = keys.slice(0, 6).map((k) => `${k}${reqSet.has(k) ? "" : "?"}: ${formatSchemaType(props[k], depth + 1)}`)
      if (keys.length > 6) shown.push("...")
      return `{ ${shown.join(", ")} }`
    }
  }

  if (rawType) return rawType
  if (Array.isArray(s.anyOf) && s.anyOf.length > 0) {
    return s.anyOf.slice(0, 3).map((item) => formatSchemaType(item, depth + 1)).join("|")
  }
  return "any"
}

function summarizeDescription(description?: string): string {
  if (!description) return ""
  const collapsed = description.replace(/\s+/g, " ").trim()
  if (!collapsed) return ""
  const firstSentence = collapsed.match(/^[^.!?\n]+[.!?]/)?.[0] ?? collapsed
  if (firstSentence.length <= 120) return firstSentence
  return `${firstSentence.slice(0, 117).trimEnd()}...`
}

/**
 * Renders a compact, exact-parameter-name catalog of OpenCode's bridged tools.
 * Agents list MCP tools when a session starts, so this is how it learns of later changes.
 */
export function formatToolCatalogForPrompt(tools: readonly LanguageModelV3FunctionTool[]): string {
  return [...toolCatalogLines(tools).values()].join("\n")
}

/** Each tool's name with a hash of how it is described, small enough to save with a conversation. */
export function toolCatalogHashes(tools: readonly LanguageModelV3FunctionTool[]): Record<string, string> {
  return Object.fromEntries(
    [...toolCatalogLines(tools)].map(([name, line]) => [name, createHash("sha256").update(line).digest("hex").slice(0, 16)]),
  )
}

/** Renders only what differs from the catalog the worker already holds in its context. */
export function formatToolCatalogChanges(
  previous: Readonly<Record<string, string>>,
  next: readonly LanguageModelV3FunctionTool[],
): string {
  const after = toolCatalogLines(next)
  const hashes = toolCatalogHashes(next)
  const changed = [...after].filter(([name]) => previous[name] !== hashes[name]).map(([, line]) => line)
  const removed = Object.keys(previous).filter((name) => !after.has(name))
  const sections: string[] = []
  if (changed.length > 0) sections.push(`Added or changed:\n${changed.join("\n")}`)
  if (removed.length > 0) sections.push(`No longer available: ${removed.map((name) => `\`${name}\``).join(", ")}`)
  return sections.join("\n")
}

function toolCatalogLines(tools: readonly LanguageModelV3FunctionTool[]): Map<string, string> {
  const lines = new Map<string, string>()
  for (const tool of tools) {
    const bridgeName = toBridgeToolName(tool.name)
    const schema = (tool.inputSchema ?? {}) as Record<string, unknown>
    const props = schema.properties && typeof schema.properties === "object"
      ? (schema.properties as Record<string, unknown>)
      : {}
    const reqSet = new Set(
      Array.isArray(schema.required) ? schema.required.filter((r): r is string => typeof r === "string") : [],
    )
    const allKeys = Object.keys(props)
    const orderedKeys = [
      ...allKeys.filter((k) => reqSet.has(k)),
      ...allKeys.filter((k) => !reqSet.has(k)),
    ]
    const params = orderedKeys
      .map((key) => `${key}${reqSet.has(key) ? "" : "?"}: ${formatSchemaType(props[key], 0)}`)
      .join(", ")
    const summary = summarizeDescription(tool.description)
    lines.set(bridgeName, summary ? `- \`${bridgeName}(${params})\` — ${summary}` : `- \`${bridgeName}(${params})\``)
  }
  return lines
}

export function computeToolCatalogSignature(tools: readonly LanguageModelV3FunctionTool[]): string {
  if (tools.length === 0) return ""
  return createHash("sha256").update(formatToolCatalogForPrompt(tools)).digest("hex").slice(0, 16)
}

interface PendingCall {
  readonly toolCallId: string
  readonly toolName: string
  readonly resolve: (result: McpToolCallResult) => void
}

/**
 * Localhost HTTP bridge paired with `bin/opencode-mcp-bridge.mjs`.
 * When the agent invokes an OpenCode tool, this bridge pauses the MCP `tools/call`
 * request and notifies the active `LanguageModelV3` stream so OpenCode can run the
 * tool under its own permission system and return the `tool-result` on the next step.
 */
export class OpenCodeToolBridge {
  readonly token = randomBytes(24).toString("hex")
  readonly shimPath = fileURLToPath(new URL("../../bin/opencode-mcp-bridge.mjs", import.meta.url))

  private server: Server | undefined
  private port = 0
  private tools: readonly LanguageModelV3FunctionTool[] = []
  private pending = new Map<string, PendingCall>()
  private readonly outputs = new ToolOutputStore()
  private onToolCall: ((event: BridgedToolCallEvent) => void) | undefined
  private onPermission: ((call: AgentToolCall) => Promise<Verdict>) | undefined

  get url(): string {
    return `http://127.0.0.1:${this.port}`
  }

  mcpServerConfig() {
    return {
      name: MCP_SERVER_NAME,
      command: process.execPath,
      args: [this.shimPath],
      env: [
        // Stock OpenCode is a compiled Bun executable: without this, `process.execPath <script>`
        // is parsed as an OpenCode CLI command. Node ignores the variable.
        { name: "BUN_BE_BUN", value: "1" },
        { name: "OPENCODE_ACP_BRIDGE_URL", value: this.url },
        { name: "OPENCODE_ACP_BRIDGE_TOKEN", value: this.token },
      ],
    }
  }

  setTools(tools: readonly LanguageModelV3FunctionTool[]): void {
    this.tools = tools
  }

  setToolCallHandler(handler: ((event: BridgedToolCallEvent) => void) | undefined): void {
    this.onToolCall = handler
  }

  /** Answers the hook that the agent runs before each of its tool calls. */
  setPermissionHandler(handler: (call: AgentToolCall) => Promise<Verdict>): void {
    this.onPermission = handler
  }

  isPending(toolCallId: string): boolean {
    return this.pending.has(toolCallId)
  }

  hasPending(): boolean {
    return this.pending.size > 0
  }

  /** Shortens a large result to a preview that points to a full copy. */
  fit(text: string): string {
    return this.outputs.fit(text)
  }

  resolveToolResult(toolCallId: string, text: string, isError = false): boolean {
    const call = this.pending.get(toolCallId)
    if (!call) return false
    this.pending.delete(toolCallId)
    call.resolve({
      isError,
      content: [{ type: "text", text: this.fit(text) }],
    })
    return true
  }

  cancelAll(reason = "Cancelled by user."): void {
    for (const call of this.pending.values()) {
      call.resolve({
        isError: true,
        content: [{ type: "text", text: reason }],
      })
    }
    this.pending.clear()
  }

  async start(): Promise<void> {
    if (this.server) return
    const server = createServer((req, res) => {
      void this.handleHttp(req, res)
    })
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject)
        resolve()
      })
    })
    const address = server.address()
    if (!address || typeof address === "string") {
      server.close()
      throw new Error("Failed to bind local OpenCode tool bridge")
    }
    this.port = address.port
    this.server = server
  }

  async close(): Promise<void> {
    this.cancelAll("Session closed.")
    this.outputs.clear()
    const server = this.server
    this.server = undefined
    if (!server) return
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== "POST" || req.headers.authorization !== `Bearer ${this.token}`) {
      res.writeHead(401, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: "Unauthorized" }))
      return
    }

    const body = await readJsonBody(req)
    if (req.url === "/tools/list") {
      const definitions: McpToolDefinition[] = this.tools.map((tool) => ({
        name: toBridgeToolName(tool.name),
        description: tool.description,
        inputSchema: (tool.inputSchema ?? { type: "object", properties: {} }) as Record<string, unknown>,
      }))
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ tools: definitions }))
      return
    }

    if (req.url === "/tools/call") {
      const bridgeName = typeof body?.name === "string" ? body.name : ""
      const originalName = resolveOriginalToolName(bridgeName, this.tools)
      if (!originalName) {
        const available = this.tools.map((tool) => toBridgeToolName(tool.name))
        const hint = available.length > 0 ? ` Available tools: ${available.join(", ")}` : ""
        res.writeHead(200, { "content-type": "application/json" })
        res.end(
          JSON.stringify({
            isError: true,
            content: [{ type: "text", text: `Unknown OpenCode tool: ${bridgeName}.${hint}` }],
          }),
        )
        return
      }

      const toolCallId = `acp_call_${randomUUID().replace(/-/g, "").slice(0, 16)}`
      const inputJson = JSON.stringify(body?.arguments ?? {})
      const result = await new Promise<McpToolCallResult>((resolve) => {
        this.pending.set(toolCallId, { toolCallId, toolName: originalName, resolve })
        this.onToolCall?.({ toolCallId, toolName: originalName, input: inputJson })
      })

      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify(result))
      return
    }

    if (req.url === "/permission") {
      const call = (body.toolCall ?? {}) as Partial<AgentToolCall>
      let verdict: Verdict = { decision: "deny", reason: "OpenCode could not check this tool call." }
      try {
        if (this.onPermission && call.id && call.name) {
          const conversations = [body.conversationId, body.rootConversationId].filter((id) => typeof id === "string")
          verdict = await this.onPermission({ id: call.id, name: call.name, args: call.args ?? {}, conversations })
        }
      } catch {
        // Keep the refusal: an unchecked call must not run.
      }
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify(verdict))
      return
    }

    res.writeHead(404, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "Not found" }))
  }
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk)
  }
  const text = Buffer.concat(chunks).toString("utf8").trim()
  if (!text) return {}
  try {
    return JSON.parse(text) as Record<string, unknown>
  } catch {
    return {}
  }
}
