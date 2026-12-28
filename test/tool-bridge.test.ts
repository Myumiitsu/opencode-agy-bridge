import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import readline from "node:readline"
import test from "node:test"
import { OpenCodeToolBridge } from "../src/agy/tool-bridge.ts"
import { MAX_INLINE_RESULT_BYTES, ToolOutputStore } from "../src/agy/tool-output.ts"

test("OpenCodeToolBridge + stdio MCP shim round-trips tools/list and paused tools/call", async () => {
  const bridge = new OpenCodeToolBridge()
  bridge.setTools([
    {
      type: "function",
      name: "workspace.read",
      description: "Read a file from the workspace",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    },
  ])
  await bridge.start()

  const cfg = bridge.mcpServerConfig()
  // Compiled Bun hosts (stock OpenCode) need this to run the shim instead of their own CLI.
  assert.ok(cfg.env.some((item) => item.name === "BUN_BE_BUN" && item.value === "1"))
  // Set OPENCODE_AGY_TEST_RUNTIME to an `opencode-cli` path to exercise the shim under stock OpenCode.
  const child = spawn(process.env.OPENCODE_AGY_TEST_RUNTIME ?? cfg.command, [...cfg.args], {
    env: {
      ...process.env,
      ...Object.fromEntries(cfg.env.map((item) => [item.name, item.value])),
    },
    stdio: ["pipe", "pipe", "pipe"],
  })

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity })
  const pendingResponses = new Map<number, (msg: Record<string, unknown>) => void>()
  rl.on("line", (line) => {
    const parsed = JSON.parse(line) as Record<string, unknown>
    const id = parsed.id as number
    const resolve = pendingResponses.get(id)
    if (resolve) {
      pendingResponses.delete(id)
      resolve(parsed)
    }
  })

  const rpc = (id: number, method: string, params: Record<string, unknown> = {}) =>
    new Promise<Record<string, unknown>>((resolve) => {
      pendingResponses.set(id, resolve)
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
    })

  try {
    const init = await rpc(1, "initialize", { protocolVersion: "2024-11-05" })
    assert.equal((init.result as { serverInfo: { name: string } }).serverInfo.name, "opencode")

    const listed = await rpc(2, "tools/list")
    const tools = (listed.result as { tools: Array<{ name: string }> }).tools
    assert.equal(tools.length, 1)
    const bridgeToolName = tools[0]!.name
    assert.match(bridgeToolName, /^workspace_read_[a-f0-9]{10}$/)

    let capturedCallId: string | undefined
    bridge.setToolCallHandler((event) => {
      capturedCallId = event.toolCallId
      assert.equal(event.toolName, "workspace.read")
      assert.equal(event.input, JSON.stringify({ path: "README.md" }))
      // Simulate OpenCode executing the tool asynchronously and returning the result.
      setTimeout(() => {
        bridge.resolveToolResult(event.toolCallId, "file-contents-ok", false)
      }, 15)
    })

    const callResult = await rpc(3, "tools/call", {
      name: bridgeToolName,
      arguments: { path: "README.md" },
    })
    assert.ok(capturedCallId)
    assert.deepEqual(callResult.result, {
      isError: false,
      content: [{ type: "text", text: "file-contents-ok" }],
    })

    // Verify two concurrent tools/call requests both round-trip cleanly without interfering.
    const seenIds: string[] = []
    bridge.setToolCallHandler((event) => {
      seenIds.push(event.toolCallId)
      const parsedInput = JSON.parse(event.input) as { path: string }
      setTimeout(() => {
        bridge.resolveToolResult(event.toolCallId, `contents:${parsedInput.path}`, false)
      }, 10)
    })

    const [resA, resB] = await Promise.all([
      rpc(4, "tools/call", { name: bridgeToolName, arguments: { path: "a.ts" } }),
      rpc(5, "tools/call", { name: bridgeToolName, arguments: { path: "b.ts" } }),
    ])
    assert.equal(seenIds.length, 2)
    assert.deepEqual(resA.result, { isError: false, content: [{ type: "text", text: "contents:a.ts" }] })
    assert.deepEqual(resB.result, { isError: false, content: [{ type: "text", text: "contents:b.ts" }] })
  } finally {
    child.kill()
    await bridge.close()
  }
})

test("oversized tool results become a preview with a full copy that is removed on close", () => {
  const store = new ToolOutputStore()
  const small = "x".repeat(MAX_INLINE_RESULT_BYTES)
  assert.equal(store.fit(small), small)

  const large = Array.from({ length: 5_000 }, (_, i) => `line ${i + 1} é`).join("\n")
  const fitted = store.fit(large)
  assert.ok(Buffer.byteLength(fitted) <= MAX_INLINE_RESULT_BYTES)
  assert.ok(fitted.startsWith("line 1 é\nline 2 é\n"))
  assert.ok(fitted.endsWith("line 5000 é"))
  assert.doesNotMatch(fitted, /\uFFFD/)

  const path = fitted.match(/Full output: (.+?) \(omitted part starts near line (\d+)\)/)
  assert.ok(path)
  assert.equal(readFileSync(path[1]!, "utf8"), large)
  // The named line is the first one missing from the preview.
  assert.ok(fitted.includes(`line ${Number(path[2]) - 1} é\n`))
  assert.ok(!fitted.includes(`line ${path[2]} é\n`))

  const singleLine = store.fit("é".repeat(20_000))
  assert.ok(Buffer.byteLength(singleLine) <= MAX_INLINE_RESULT_BYTES)
  assert.doesNotMatch(singleLine, /\uFFFD/)

  store.clear()
  assert.equal(existsSync(path[1]!), false)
})
