# opencode-agy-bridge

A standalone **OpenCode** provider plugin that adds **AGY Bridge** to OpenCode's native `/connect` (**Add Provider**) and `/models` pickers—using the same V2 plugin architecture as OpenCode's built-in **Claude Agent** provider.

No forked OpenCode core, no separate background daemon, and no custom tool wrappers: OpenCode natively supplies your workspace tools, permissions, skills, `AGENTS.md`, and configured MCP servers.

## How it works

1. **Native `/connect` integration (`agy-bridge`)**: Appears as **AGY Bridge** in OpenCode's **Add Provider** flow (Desktop, Web, TUI, and Mobile) with live status reporting and **Try Again** retry if `agy` is missing or not signed in.
2. **Dynamic model & effort discovery (`agy models`)**: Discovers your entitled models from your local `agy` CLI and groups them by model family with native OpenCode effort variants (`low`, `medium`, `high`, `xhigh`, `max`). Models without an effort suffix, such as the orchestrators, are listed without variants.
3. **ACP `LanguageModelV3` bridge (`agy acp`)**: Streams turns through `agy`'s official Agent Client Protocol (`agy acp --sandbox`) while exposing OpenCode's tools (including all your MCP servers) through a per-session local MCP bridge with parallel tool-call batching and an inline compact `<opencode_tools>` parameter catalog (preventing lazy-MCP parameter-name guessing errors). Built-in `agy` tools are rejected so OpenCode remains the single authority for tool execution and permissions.
4. **Multimodal attachments**: Forwards images, PDFs, and attached text/binary files from OpenCode directly as native ACP `image` and `resource` content blocks. **Audio attachments** work on Gemini models only (verified with a WAV speech clip on `gemini-4-neon` and `gemini-helium`, OpenCode 2.6.6). Claude models get OpenCode's "does not support audio input" message. OpenCode strips audio for `aisdk:` providers, so the plugin relabels it in the `context`, `compaction` and `generate` session hooks and restores it before sending it to `agy` (`src/audio.ts`); re-check after OpenCode upgrades. Audio returned by tools is not forwarded. **Images and PDFs returned by tools** (for example `read` on a picture): `agy` hides large MCP results, so the bridge stops the paused turn and sends them as the next message of the same `agy` session, which keeps its conversation and cache. A tool call still waiting at that moment is cancelled and requested again.
5. **Token usage & context meter**: `agy` reports usage as a running total for the whole turn. The bridge converts it to per-step usage so OpenCode's context meter shows actual occupancy. Steps that get no usage event of their own repeat the last measured context size as cached input, so OpenCode's session token totals can read high.
6. **Context stays in step with OpenCode**: `agy` keeps its own copy of the conversation. When OpenCode compresses or prunes at least 40,000 characters (roughly 10K tokens) and that is a fifth or more of the history, the bridge replaces the `agy` worker and seeds it with the shorter history, even mid-task. Older tool results are trimmed to 8,000 characters in that replay, and total initial replay size is capped to 60,000 bytes (omitting the oldest messages first) so `agy`'s 64 KiB per-request limit never truncates the latest user message.
7. **Large tool results**: `agy` hides MCP results over about 10,000 characters and returns only a private file path. The bridge instead sends the beginning and end of any result over 9,500 bytes, plus the path of a full temporary copy that OpenCode's `read` and `grep` can open. Copies are deleted when the worker closes.

> **Terms of Service note:** This plugin only invokes your own locally installed and authenticated `agy` CLI via its official `agy models` and `agy acp` commands. It never extracts, scrapes, or stores OAuth tokens or calls private endpoints directly.

## Prerequisites

- **OpenCode `>= 2.6.6`** (stock installation)
- **Node.js `>= 22.18.0`** (for running unit tests; the stdio MCP bridge shim runs on OpenCode's own bundled Bun runtime)
- **Antigravity CLI (`agy`)** installed and signed in (`agy login`)

## Installation

### Option A: Clone and reference by local path (recommended)

```bash
git clone https://github.com/Myumiitsu/opencode-agy-bridge.git
```

Add the cloned directory to `~/.config/opencode/opencode.jsonc`:

```jsonc
{
  "plugins": [
    "/path/to/opencode-agy-bridge"
  ]
}
```

Or place a symlink/copy in `~/.config/opencode/plugins/opencode-agy-bridge`.

### Option B: Install directly from GitHub

You can also reference the repository directly in `~/.config/opencode/opencode.jsonc` (or install it with `npm`/`bun` from the Git URL):

```jsonc
{
  "plugins": [
    "github:Myumiitsu/opencode-agy-bridge"
  ]
}
```

### Optional plugin configuration

If `agy` is not on your `PATH` or uses a custom `HOME` directory, configure it via plugin options (or environment variables `OPENCODE_AGY_PATH` / `AGY_PATH`):

```jsonc
{
  "plugins": [
    {
      "package": "/path/to/opencode-agy-bridge",
      "options": {
        "agyPath": "/path/to/agy",
        "agyHome": "/path/to/custom-agy-home",
        "sandbox": true,
        "disableTelemetry": true
      }
    }
  ]
}
```

## Usage

1. Run `agy login` in your terminal (if not already signed in).
2. Restart OpenCode (or let it reload plugins).
3. In OpenCode, open `/connect` (or **Add Provider**) and select **AGY Bridge**.
4. Open `/models`, pick any **AGY Bridge** model, and select your preferred effort variant (`low` / `medium` / `high` / `xhigh`).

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

To also check the MCP bridge shim under the runtime stock OpenCode uses, point the test at your `opencode-cli` binary (on macOS, `ps ax | grep opencode-cli` shows its path while OpenCode is running):

```bash
OPENCODE_AGY_TEST_RUNTIME="/path/to/opencode-cli" node --test test/tool-bridge.test.ts
```

## Troubleshooting

- **`No directory or command named ".../bin/opencode-mcp-bridge.mjs"`:** the plugin predates the stock-runtime fix, so OpenCode's compiled binary treated the shim as a CLI argument. Update the plugin and restart OpenCode.

## Known limitations

- Requires a locally installed and authenticated `agy` CLI that supports `agy models` and `agy acp`.
- Model catalog and entitlements are determined by your local `agy` account; if a model is removed from your account, it is kept hidden in the cached catalog rather than deleted.
- `agy` adds its own instructions to every conversation: about 23K tokens on Gemini and 34K on Claude Sonnet 5.5 when measured in December 2026. The bridge cannot remove them, so set context-pruning thresholds above that baseline.
- Opening a full copy of a large tool result may trigger OpenCode's external-directory permission prompt, because copies live in the system temporary folder under `opencode/`.
- Restart OpenCode after updating the local plugin files so the updated module is reloaded.

## Credits

Created by **Myumiitsu** with AI-assisted development (Gemini 4 Neon via Antigravity / OpenCode; stock-runtime MCP bridge fix and context-growth fixes by Claude Opus 5.6, Anthropic; typecheck fix by Claude Haiku 5.5, Anthropic; live verification, audio and tool-returned media support and orchestrator listing by Claude Sonnet 5.6, Anthropic).

## License

MIT
