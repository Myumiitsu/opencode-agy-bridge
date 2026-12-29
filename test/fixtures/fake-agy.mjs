#!/usr/bin/env node
// Stand-in for `agy acp`: each prompt either calls the `read` tool and waits, or answers.
// "please hang" waits for a cancel and "please crash" exits. FAKE_AGY_START fails the startup
// and FAKE_AGY_RESUME=fail makes saved sessions unreadable.
import { appendFileSync } from "node:fs"
import readline from "node:readline"

const log = (entry) => appendFileSync(process.env.FAKE_AGY_LOG, `${JSON.stringify({ pid: process.pid, ...entry })}\n`)
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)
let bridge
let turn

readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  const { id, method, params } = JSON.parse(line)
  if (method === "initialize") {
    return send({ id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } })
  }
  if (method === "session/new" || method === "session/resume") {
    bridge = Object.fromEntries((params.mcpServers[0]?.env ?? []).map(({ name, value }) => [name, value]))
    log({ method })
    if (method === "session/resume") {
      if (process.env.FAKE_AGY_RESUME !== "fail") return send({ id, result: { sessionId: params.sessionId } })
      return send({ id, error: { code: -32603, message: "Failed to read session" } })
    }
    if (process.env.FAKE_AGY_START === "signed-out") {
      return send({ id, error: { code: -32000, message: "Authentication required" } })
    }
    if (process.env.FAKE_AGY_START === "hang") return
    return send({ id, result: { sessionId: "fake" } })
  }
  if (method === "session/cancel") {
    log({ method })
    if (turn !== undefined) send({ id: turn, result: { stopReason: "cancelled" } })
    turn = undefined
    return
  }
  if (method !== "session/prompt") return send({ id, result: {} })

  log({ method, prompt: params.prompt })
  turn = id
  const text = params.prompt.map((block) => block.text ?? "").join("\n")
  if (text.includes("please read")) {
    await fetch(`${bridge.OPENCODE_AGY_BRIDGE_URL}/tools/call`, {
      method: "POST",
      headers: { authorization: `Bearer ${bridge.OPENCODE_AGY_BRIDGE_TOKEN}` },
      body: JSON.stringify({ name: "read", arguments: {} }),
    }).then((response) => response.json())
  }
  if (text.includes("please crash")) {
    process.stderr.write("fake crash detail\n")
    process.exit(3)
  }
  if (text.includes("please die")) process.kill(process.pid, "SIGKILL")
  if (text.includes("please hang")) return
  if (turn !== id) return
  send({
    method: "session/update",
    params: { sessionId: "fake", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } },
  })
  send({ id, result: { stopReason: "end_turn" } })
  turn = undefined
})
