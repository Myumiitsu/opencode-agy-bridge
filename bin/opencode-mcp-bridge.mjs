#!/usr/bin/env node
/**
 * Minimal stdio MCP server shim spawned by `agy acp`.
 * Proxies `tools/list` and `tools/call` over localhost HTTP to the OpenCode AGY Bridge plugin,
 * so OpenCode itself enforces permissions and executes all workspace + user MCP tools.
 */
import { readFileSync } from "node:fs"
import http from "node:http"
import readline from "node:readline"

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
const BRIDGE_URL = process.env.OPENCODE_AGY_BRIDGE_URL
const BRIDGE_TOKEN = process.env.OPENCODE_AGY_BRIDGE_TOKEN

if (!BRIDGE_URL || !BRIDGE_TOKEN) {
  process.stderr.write("opencode-mcp-bridge: missing OPENCODE_AGY_BRIDGE_URL or OPENCODE_AGY_BRIDGE_TOKEN\n")
  process.exit(1)
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

function postBridge(path, payload) {
  return new Promise((resolve, reject) => {
    const target = new URL(path, BRIDGE_URL)
    const body = Buffer.from(JSON.stringify(payload ?? {}), "utf8")
    const req = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(body.byteLength),
          authorization: `Bearer ${BRIDGE_TOKEN}`,
        },
        // Disable socket timeout so long-running OpenCode tools or permission prompts never time out prematurely.
        timeout: 0,
      },
      (res) => {
        const chunks = []
        res.on("data", (chunk) => chunks.push(chunk))
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8")
          const status = res.statusCode ?? 0
          if (status < 200 || status >= 300) {
            reject(new Error(`Bridge HTTP ${status}: ${text.slice(0, 300)}`))
            return
          }
          try {
            resolve(text ? JSON.parse(text) : {})
          } catch (error) {
            reject(error instanceof Error ? error : new Error(String(error)))
          }
        })
      },
    )
    req.setTimeout(0)
    req.on("error", reject)
    req.end(body)
  })
}

async function handleRequest(msg) {
  const { id, method, params } = msg
  if (id === undefined || id === null) {
    // Notification (e.g., notifications/initialized) — no reply required.
    return
  }

  try {
    if (method === "initialize") {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params?.protocolVersion ?? "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "opencode", version },
        },
      })
      return
    }

    if (method === "ping") {
      send({ jsonrpc: "2.0", id, result: {} })
      return
    }

    if (method === "tools/list") {
      const result = await postBridge("/tools/list", {})
      send({ jsonrpc: "2.0", id, result })
      return
    }

    if (method === "tools/call") {
      const result = await postBridge("/tools/call", {
        name: params?.name,
        arguments: params?.arguments ?? {},
      })
      send({ jsonrpc: "2.0", id, result })
      return
    }

    send({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    })
  } catch (error) {
    send({
      jsonrpc: "2.0",
      id,
      error: {
        code: -32000,
        message: error instanceof Error ? error.message : String(error),
      },
    })
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on("line", (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let parsed
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return
  }
  void handleRequest(parsed)
})
rl.on("close", () => {
  process.exit(0)
})
