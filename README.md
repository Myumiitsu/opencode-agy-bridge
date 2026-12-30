# opencode-antigravity-cli-acp

Unofficial; not made or endorsed by Google or OpenCode. Formerly `opencode-agy-bridge`. The provider is still shown as **AGY Bridge**.

A standalone **OpenCode** provider plugin that adds **AGY Bridge** models to OpenCode's native `/models` picker—using the same V2 plugin architecture as OpenCode's built-in **Claude Agent** provider.

No forked OpenCode core and no separate background daemon. Antigravity (`agy`) stays the coding agent and uses its own file, command and web search tools; OpenCode shows those calls, applies your permission rules to them, and adds its other tools, skills and MCP servers.

## Quick install

```bash
curl -fsSL https://raw.githubusercontent.com/Myumiitsu/opencode-antigravity-cli-acp/main/install.sh | sh
```

The [script](install.sh) finds OpenCode (including the copy inside OpenCode Desktop), checks that the Antigravity CLI `agy` is installed (offering Homebrew if it is not) and signed in, then adds the plugin. When it finishes, open `/models` and pick an **AGY Bridge** model. There is no key to paste and no restart. Running it again is safe.

With `agy` already signed in, this one command does the same:

```bash
opencode plugin add github:Myumiitsu/opencode-antigravity-cli-acp
```

Or from npm:

```bash
opencode plugin add opencode-antigravity-cli-acp
```

> The npm package `opencode-agy-bridge` is an unrelated project.

## How it works

1. **Native provider (`agy-bridge`)**: **AGY Bridge** models appear whenever `agy` is installed and signed in, with no key or connect step. It is also listed in OpenCode's **Add Provider** flow, which reports a missing or signed-out `agy` once connected.
2. **Dynamic model & effort discovery (`agy models`)**: Discovers your entitled models from your local `agy` CLI and groups them by model family with native OpenCode effort variants (`low`, `medium`, `high`, `xhigh`, `max`). Models without an effort suffix, such as the orchestrators, are listed without variants.
3. **ACP `LanguageModelV3` bridge (`agy acp`)**: Streams turns through `agy`'s official Agent Client Protocol. `agy` reads, writes, edits, runs commands and searches the web with its own tools, and OpenCode displays them as `read`, `write`, `edit`, `shell` and `websearch`. A hook in `agy` asks the plugin before each tool runs, so your OpenCode `allow`, `ask` and `deny` rules apply, including inside `agy`'s own subagents. Workflows need both `subagent` and `shell` permission, input typed into a background task is checked as `shell`, and `agy`'s timers use the `schedule` action; add `{ "action": "schedule", "resource": "*", "effect": "ask" }` to be asked about them. A tool the plugin does not know is refused. Title requests send OpenCode's title instructions to `agy` as text. Switching providers in a chat sends its history and attachments to the new one, and `agy` keeps its own copy of what it received. Shell rules are checked against each command in the line, including ones inside `$(...)` or brackets. `agy` reads its own `brain` folder, and writes to the current conversation's part of it, without asking. The remaining OpenCode tools (search, `shell` for background commands, skills, subagents, your MCP servers) are offered through a per-session local MCP server.
4. **Multimodal attachments**: Forwards images, PDFs, and attached text/binary files from OpenCode directly as native ACP `image` and `resource` content blocks. **Audio attachments** work on Gemini models only (verified with a WAV speech clip on `gemini-4-neon` and `gemini-helium`, OpenCode 2.6.6). Claude models get OpenCode's "does not support audio input" message. OpenCode strips audio for `aisdk:` providers, so the plugin relabels it in the `context`, `compaction` and `generate` session hooks and restores it before sending it to `agy` (`src/audio.ts`); re-check after OpenCode upgrades. Audio returned by tools is not forwarded. **Images and PDFs returned by tools** (for example a screenshot from an MCP server): `agy` hides large MCP results, so the bridge stops the paused turn and sends them as the next message of the same `agy` session, which keeps its conversation and cache. A tool call still waiting at that moment is cancelled and requested again.
5. **Token usage & context meter**: `agy` reports usage as a running total for the whole turn. The bridge converts it to per-step usage so OpenCode's context meter shows actual occupancy. The context limit is the size `agy` reports, learned the first time a model is used (1M until then); OpenCode may cap it lower, as it does for Claude models. Steps that get no usage event of their own repeat the last measured context size as cached input, so OpenCode's session token totals can read high.
6. **Context stays in step with OpenCode**: `agy` keeps its own copy of the conversation. When OpenCode compresses or prunes at least 40,000 characters (roughly 10K tokens) and that is a fifth or more of the history, the bridge replaces the `agy` worker and seeds it with the shorter history, even mid-task. Older tool results are trimmed to 8,000 bytes in that replay, and total initial replay size is capped to 60,000 bytes (omitting the oldest messages first) so `agy`'s 64 KiB per-request limit never truncates the latest user message.
7. **Large tool results**: `agy` hides MCP results over about 10,000 characters and returns only a private file path. For OpenCode's tools the bridge instead sends the beginning and end of any result over 9,500 bytes, plus the path of a full temporary copy that OpenCode's `read` and `grep` can open. Copies are deleted when the worker closes.
8. **Stopping and recovery**: stopping a response cancels the `agy` turn and keeps the process and its cache for your next message, including when you stop while a tool is running. A message you send while it works is delivered after the current `agy` tool finishes. If you decline a permission request the turn ends there; if you decline with a comment, the model gets the comment and carries on. If `agy` crashes, the next message starts a new process.
9. **Resuming conversations**: after an OpenCode restart, a crash or an idle timeout, the plugin reopens the conversation `agy` saved (ACP `session/resume`) and sends only what `agy` missed, so long conversations keep their full context and cache. OpenCode's plugin storage holds the `agy` session ID, sizes and hashes for this, not message text. If you reverted messages, the history was heavily compressed, or `agy` cannot open the conversation, it starts a new `agy` session and replays the history within the limits in item 6.
10. **Instructions**: OpenCode's own system prompt is not sent; `agy` keeps its own. `agy` reads the project's `AGENTS.md` itself. Your personal instruction files, and the prompt of an OpenCode agent that has one (such as `plan`, `explore` or your own), are passed as `agy` rules. The rules and the permission hook live in a private temporary folder that is deleted when the `agy` process closes; nothing is written to your `agy` settings.

## Google's terms and your account

> **Warning:** This project is not affiliated with or approved by Google. Google can suspend Antigravity access for uses it does not allow, and it does not pre-approve third-party tools. Read the [Antigravity terms](https://antigravity.google/terms) (section 6) and decide for yourself before using this plugin.

What the plugin does to stay within them (terms as read on 2026-12-29):

- It runs your own unmodified `agy`, only through the documented `agy models` and `agy acp` commands.
- `agy` does its own sign-in. The plugin never reads, copies or stores your login tokens, and never calls Google's servers itself.
- `agy` keeps its own system prompt, its own tools and its own agent loop. OpenCode's system prompt is not sent. Extra tools, rules and the permission hook use `agy`'s documented MCP, rules and hooks features.
- It identifies itself to `agy` as `opencode-antigravity-cli-acp`, with its version.
- There is no account switching, pooling or quota workaround, and failed requests are not retried automatically.

The terms allow wrapping unmodified Antigravity with a third-party interface over the Agent Client Protocol and adding MCP servers. They forbid using it as "a raw model proxy for an external agent loop". What remains uncertain:

- Google has not reviewed this design. On 2026-11-23 a collaborator on Google's `agy` repository said an [OpenCode integration](https://github.com/google-antigravity/antigravity-cli/issues/1701) that sent OpenCode's system prompt and turned off `agy`'s tools was not allowed on personal accounts. This plugin does neither, and the terms have since been reworded more permissively, but that is not an approval.
- A user of a [different OpenCode plugin](https://discuss.ai.google.dev/t/210892) reported a suspension in December 2026. The cause was not confirmed.
- Unattended automation carries more risk than sessions you supervise. OpenCode's `/goal`, scheduled prompts and other loops send messages without you; use them with this provider only if you accept that. The plugin never starts them itself.
- Telemetry follows your own `agy` setting. The terms require it to be on for certain third-party models, such as Anthropic Fable 5, so do not turn it off when using one.

## Prerequisites

- **OpenCode `>= 2.6.6`** (stock installation)
- **Antigravity CLI (`agy`)**, installed and signed in. Check with `agy login --status`; sign in with `agy login` (add `--no-browser` on a remote machine). Tested with `agy` 1.6.5.
- **Node.js `>= 22.18.0`**, only for running the tests. The plugin itself runs on OpenCode's bundled runtime.
- Tested on macOS only. Linux and Windows are untested.

The commands below use `opencode`. If that is not on your `PATH`, use the `opencode-cli` binary that ships with OpenCode Desktop (while it is running, `ps ax | grep opencode-cli` shows the path).

## Installation

Pick one method.

### Option A: Clone and reference by local path (recommended)

```bash
git clone https://github.com/Myumiitsu/opencode-antigravity-cli-acp.git
```

Add the cloned directory to `~/.config/opencode/opencode.jsonc` (keep any entries already in `plugins`):

```jsonc
{
  "plugins": [
    "/path/to/opencode-antigravity-cli-acp"
  ]
}
```

A symlink or copy at `~/.config/opencode/plugins/opencode-antigravity-cli-acp` works too, with no config entry. Update with `git pull`.

### Option B: Install from GitHub

```bash
opencode plugin add github:Myumiitsu/opencode-antigravity-cli-acp
```

This adds the entry to your global configuration and downloads the plugin on first use, which can take some seconds before **AGY Bridge** appears. It needs OpenCode's background service (the default for Desktop and the TUI): one-shot `--standalone` commands exit before the plugin loads and report `Integration not found`. Use Option A for scripts and CI. Update with `opencode plugin update`; remove with `opencode plugin remove github:Myumiitsu/opencode-antigravity-cli-acp`, then `opencode service restart`.

## Use

Open `/models` and pick an **AGY Bridge** model and effort variant. The plugin reads the list from `agy models` when OpenCode starts, so it depends on your account and can take a few seconds to appear the first time. If you sign in to `agy` after OpenCode has started, run `opencode auth login agy-bridge` or restart OpenCode.

From the command line:

```bash
opencode models | grep agy-bridge
opencode run -m agy-bridge/<model-id> "Reply with exactly: hello"
```

To stop using it, remove the plugin entry and run `opencode service restart`, or the models stay listed until the next restart.

### Optional plugin configuration

```jsonc
{
  "plugins": [
    {
      "package": "/path/to/opencode-antigravity-cli-acp",
      "options": {
        "agyPath": "/path/to/agy"
      }
    }
  ]
}
```

| Option | Default | Meaning |
| --- | --- | --- |
| `agyPath` | search | Path to `agy`. If it is missing or not executable, the search below is used instead. |
| `agyHome` | your `HOME` | `HOME` (and `TMPDIR`) for `agy`, for a separate sign-in. |
| `sandbox` | `false` | Run `agy acp` with `--sandbox`. Many ordinary commands then fail and are requested a second time outside the sandbox. |
| `disableTelemetry` | `false` | Run `agy acp` with `--disable-telemetry`. Leave it off for models whose terms require telemetry. |
| `extraArgs` | none | Extra `agy acp` flags. |
| `idleTimeoutMs` | `600000` | Stop an idle session's `agy` process after this long. |
| `startTimeoutMs` | `60000` | Fail a request if `agy acp` takes longer than this to start. |

Without `agyPath`, the plugin uses `OPENCODE_AGY_PATH` or `AGY_PATH`, then `PATH`, then `~/.local/bin`, `~/.antigravity/bin`, `/opt/homebrew/bin` and `/usr/local/bin`. `OPENCODE_AGY_HOME` works like `agyHome`.

## Verification

Run the unit test suite from a fresh checkout:

```bash
npm test
```

All tests use Node's built-in test runner (`node --test`) and require no external dependencies or live network access; the session tests run against a stand-in `agy` in `test/fixtures/`. To type-check, install the development dependencies first:

```bash
npm install
npm run typecheck
```

GitHub Actions runs both on every push to `main` and on pull requests.

To also check the MCP bridge shim under the runtime stock OpenCode uses, point the test at your `opencode-cli` binary (on macOS, `ps ax | grep opencode-cli` shows its path while OpenCode is running):

```bash
OPENCODE_AGY_TEST_RUNTIME="/path/to/opencode-cli" node --test test/tool-bridge.test.ts
```

## Troubleshooting

To see why the plugin has no models, run a command with a private server and logs. A signed-out or missing `agy` prints a `[opencode-antigravity-cli-acp]` line with the reason. This applies to a local install (Option A).

```bash
opencode run --standalone --print-logs -m agy-bridge/<model-id> "hi" 2>&1 | grep -F '[opencode-antigravity-cli-acp]'
```

| Symptom | Cause and fix |
| --- | --- |
| `Antigravity CLI (agy) is not signed in` or `Authentication required` | Run `agy login`, then send the message again. |
| `Antigravity CLI (agy) was not found` | Install `agy`, or set `agyPath`. Desktop apps may not inherit your shell's `PATH`. |
| `Model unavailable: agy-bridge/...`, or no AGY Bridge models | Check that `agy models` works in a terminal, then run `opencode auth login agy-bridge` or restart OpenCode. |
| `Integration not found: agy-bridge` | The plugin did not load. Check the `plugins` entry. For a GitHub install, see Option B. |
| `agy acp did not start within 60 seconds` | `agy` is stuck. Run `agy models` in a terminal to check it. |
| `agy acp exited unexpectedly` | The message ends with `agy`'s last error output. Send the message again; a new process continues the conversation. |
| `No directory or command named ".../bin/opencode-mcp-bridge.mjs"` | An old plugin version under stock OpenCode. Update and restart OpenCode. |

Errors are not retried automatically, so that a permission or quota error does not replay a whole tool-using turn.

## Known limitations

- Requires a locally installed and authenticated `agy` CLI that supports `agy models` and `agy acp`.
- Model catalog and entitlements are determined by your local `agy` account; if a model is removed from your account, it is kept hidden in the cached catalog rather than deleted.
- `agy` adds its own instructions to every conversation: about 23K tokens on Gemini and 34K on Claude Sonnet 5.5 when measured in December 2026. The bridge cannot remove them, so set context-pruning thresholds above that baseline.
- Opening a full copy of a large tool result may trigger OpenCode's external-directory permission prompt, because copies live in the system temporary folder under `opencode/`.
- `agy` runs a tool if its permission hook crashes. The hook refuses on every error it can catch, and `agy` asks separately before commands. The bridge also checks each finished file edit and stops the turn if one was never approved, but by then the edit has been made.
- A command that never exits, such as a development server, holds up the reply if `agy` runs it itself. A rule tells `agy` to use OpenCode's background `shell` for those; if one gets stuck, stop the response.
- `agy` gives up on an OpenCode or MCP tool call after 3 minutes.
- Sending a message while `agy`'s own subagents are working cancels them.
- Restart OpenCode after updating the local plugin files so the updated module is reloaded.

## Credits

Created by **Myumiitsu** with AI-assisted development (Gemini 4 Neon via Antigravity / OpenCode; stock-runtime MCP bridge fix and context-growth fixes, session resuming, terms review and the switch to `agy`'s own tools by Claude Opus 5.6, Anthropic; typecheck fix by Claude Haiku 5.5, Anthropic; live verification, audio and tool-returned media support, orchestrator listing, CI, failure-path fixes and tests, and setup and troubleshooting docs, and the installer by Claude Sonnet 5.6, Anthropic; split into a generic ACP layer and an `agy` adapter by Claude Sonnet 5.6, Anthropic).

The idea of saving `agy`'s conversation ID so a chat continues after a restart came from [raultov's `opencode-agy-bridge`](https://github.com/raultov/opencode-agy-bridge), a separate project with a similar name. The implementation here is independent and shares no code with it.

## License

MIT
