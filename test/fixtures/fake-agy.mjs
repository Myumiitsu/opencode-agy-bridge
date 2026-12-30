#!/usr/bin/env node
// Stand-in for `agy acp`: "please read" calls OpenCode's `grep` tool and waits; "native {json}" runs
// the listed tools of its own, asking the permission hook first; anything else is answered.
// "please hang" waits for a cancel, "please crash" exits, "please reject" fails the turn and
// "please measure" reports a context size. FAKE_AGY_MODEL=fail refuses the model. FAKE_AGY_START fails the startup
// and FAKE_AGY_RESUME=fail makes saved sessions unreadable.
import { execFile } from "node:child_process"
import { appendFileSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import readline from "node:readline"

const log = (entry) => appendFileSync(process.env.FAKE_AGY_LOG, `${JSON.stringify({ pid: process.pid, ...entry })}\n`)
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)
let bridge
let turn
const waiting = new Map()
const dir = process.argv[process.argv.indexOf("--add-dir") + 1]
const update = (entry) => send({ method: "session/update", params: { sessionId: "fake", update: entry } })

function runHook(toolCall) {
  const hooks = JSON.parse(readFileSync(join(dir, ".agents", "hooks.json"), "utf8"))
  const { command } = hooks["opencode-permissions"].PreToolUse[0].hooks[0]
  return new Promise((resolve) => {
    const child = execFile("sh", ["-c", command], (_error, stdout) => resolve(JSON.parse(stdout)))
    child.stdin.end(JSON.stringify({ toolCall, conversationId: "conv-1", rootConversationId: "root-1" }))
  })
}

/** Returns whether the turn may go on. */
async function runNative({ id, name, args, hook = true, ask = false, ms = 0 }) {
  const call = { toolCallId: id, name, rawInput: args }
  update({ sessionUpdate: "tool_call", ...call, status: "in_progress" })
  const verdict = hook ? await runHook({ id, name, args }) : { decision: "allow" }
  log({ method: "hook", id, ...verdict })
  if (verdict.decision !== "allow") {
    update({ sessionUpdate: "tool_call_update", ...call, status: "failed", rawOutput: verdict.reason })
    return
  }
  if (ask) {
    const outcome = await new Promise((resolve) => {
      waiting.set(`ask-${id}`, resolve)
      send({
        id: `ask-${id}`,
        method: "session/request_permission",
        params: { toolCall: call, options: [{ optionId: "yes", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }] },
      })
    })
    log({ method: "asked", id, outcome: outcome.optionId })
  }
  await new Promise((resolve) => setTimeout(resolve, ms))
  update({ sessionUpdate: "tool_call_update", ...call, status: "completed", rawOutput: `ran ${name}` })
}

readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  const { id, method, params, result } = JSON.parse(line)
  if (!method) return waiting.get(id)?.(result.outcome)
  if (method === "initialize") {
    log({ method, clientInfo: params.clientInfo })
    return send({ id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } })
  }
  if (method === "session/new" || method === "session/resume") {
    bridge = Object.fromEntries((params.mcpServers[0]?.env ?? []).map(({ name, value }) => [name, value]))
    log({ method, args: process.argv.slice(2), meta: params._meta })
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
  if (method === "session/set_model" && process.env.FAKE_AGY_MODEL === "fail") {
    return send({ id, error: { code: -32603, message: "Unknown model" } })
  }
  if (method !== "session/prompt") return send({ id, result: {} })

  const rules = readdirSync(join(dir, ".agents", "rules")).map((name) => readFileSync(join(dir, ".agents", "rules", name), "utf8"))
  log({ method, prompt: params.prompt, rules })
  turn = id
  const text = params.prompt.map((block) => block.text ?? "").join("\n")
  const native = /native (\[.*\])/.exec(text)
  if (text.includes("please reject")) return send({ id, error: { code: -32603, message: "Model overloaded" } })
  if (text.includes("please measure")) update({ sessionUpdate: "usage_update", used: 10, size: 200000 })
  const running = native && Promise.all(JSON.parse(native[1]).map(runNative))
  if (text.includes("please read")) {
    await fetch(`${bridge.OPENCODE_ACP_BRIDGE_URL}/tools/call`, {
      method: "POST",
      headers: { authorization: `Bearer ${bridge.OPENCODE_ACP_BRIDGE_TOKEN}` },
      body: JSON.stringify({ name: "grep", arguments: {} }),
    }).then((response) => response.json())
  }
  await running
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
