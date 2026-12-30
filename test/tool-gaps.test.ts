import assert from "node:assert/strict"
import { test } from "node:test"
import { createAuthorizer, isKnownTool, questionsFor } from "../src/agy/permissions.ts"

const ask = (name: string, args: Record<string, unknown> = {}) => questionsFor(name, args, "/w", "/h")
const actions = (name: string, args?: Record<string, unknown>) => ask(name, args).map((q) => q.action)

test("every tool agy reports is known", () => {
  const tools =
    "read_file write_file edit_file run_command manage_task update_steps search_web ask_question define_subagent invoke_subagent manage_subagents send_message schedule run_workflow swarm call_mcp_tool list_resources read_resource generate_image"
  for (const name of tools.split(" ")) assert.ok(isKnownTool(name), name)
})

test("a workflow needs both subagent and shell permission", () => {
  assert.deepEqual(actions("run_workflow", { Script: "import os" }), ["subagent", "shell"])
})

test("typing into a task is a shell check, looking at tasks is not", () => {
  for (const Action of ["list", "status", "kill"]) assert.deepEqual(ask("manage_task", { Action }), [])
  const [question] = ask("manage_task", { Action: "send_input", Input: "cd x && rm -rf y\n" })
  assert.equal(question!.action, "shell")
  assert.ok(question!.resources.includes("rm -rf y"))
  assert.equal(question!.save!.length, 1)
  assert.deepEqual(actions("manage_task", { Action: "something_new" }), ["shell"])
})

test("schedule, resources, web pages, images, searches and the browser follow rules", () => {
  assert.deepEqual(actions("schedule", { CronExpression: "* * * * *" }), ["schedule"])
  assert.deepEqual(actions("read_resource", { ServerName: "s", Uri: "u://1" }), ["s_read_resource"])
  assert.deepEqual(actions("read_url_content", { Url: "https://a.test" }), ["webfetch"])
  assert.deepEqual(actions("generate_image", { ImagePaths: ["a.png"] }), ["read", "generate_image"])
  assert.deepEqual(actions("grep_search", { SearchPath: "/etc" }), ["external_directory", "read"])
  assert.deepEqual(actions("browser_click"), ["browser"])
})

test("an unknown tool is refused without asking the user", async () => {
  const authorize = createAuthorizer({ location: { directory: "/w" }, permission: {} } as never)
  const verdict = await authorize({ sessionID: "s", callId: "c", name: "delete_everything", args: {}, signal: new AbortController().signal })
  assert.equal(verdict.decision, "deny")
})
