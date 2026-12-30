#!/usr/bin/env node
/**
 * `agy` runs this before each of its tool calls and waits for the answer. It asks the AGY Bridge
 * plugin, which applies OpenCode's permission rules and, when needed, asks the user.
 * `agy` would allow the call if this script failed, so every failure answers "deny".
 */
import { readFileSync } from "node:fs"
import http from "node:http"

function answer(decision, reason) {
  process.stdout.write(`${JSON.stringify(reason ? { decision, reason } : { decision })}\n`, () => process.exit(0))
}

function ask(endpoint, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      new URL("/permission", endpoint.url),
      { method: "POST", timeout: 0, headers: { "content-type": "application/json", authorization: `Bearer ${endpoint.token}` } },
      (res) => {
        const chunks = []
        res.on("data", (chunk) => chunks.push(chunk))
        res.on("error", reject)
        res.on("end", () => {
          if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`))
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")))
          } catch (error) {
            reject(error)
          }
        })
      },
    )
    req.on("error", reject)
    req.end(body)
  })
}

try {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  const { toolCall, conversationId, rootConversationId } = JSON.parse(Buffer.concat(chunks).toString("utf8"))
  const result = await ask(JSON.parse(readFileSync(process.argv[2], "utf8")), JSON.stringify({ toolCall, conversationId, rootConversationId }))
  answer(result.decision === "allow" ? "allow" : "deny", result.reason)
} catch (error) {
  answer("deny", `OpenCode could not check this tool call: ${error instanceof Error ? error.message : String(error)}`)
}
