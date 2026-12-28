# opencode-agy-bridge

A standalone **OpenCode** provider plugin that adds **AGY Bridge** to OpenCode's native `/connect` (**Add Provider**) and `/models` pickers—using the same V2 plugin architecture as OpenCode's built-in **Claude Agent** provider.

No forked OpenCode core, no separate background daemon, and no custom tool wrappers: OpenCode natively supplies your workspace tools, permissions, skills, `AGENTS.md`, and configured MCP servers.

## How it works

1. **Native `/connect` integration (`agy-bridge`)**: Appears as **AGY Bridge** in OpenCode's **Add Provider** flow (Desktop, Web, TUI, and Mobile) with live status reporting and **Try Again** retry if `agy` is missing or not signed in.
2. **Dynamic model & effort discovery (`agy models`)**: Discovers your entitled models from your local `agy` CLI and groups them by model family with native OpenCode effort variants (`low`, `medium`, `high`, `xhigh`, `max`).
3. **ACP `LanguageModelV3` bridge (`agy acp`)**: Streams turns through `agy`'s official Agent Client Protocol (`agy acp --sandbox`) while exposing OpenCode's tools (including all your MCP servers) through a per-session local MCP bridge with parallel tool-call batching and an inline compact `<opencode_tools>` parameter catalog (preventing lazy-MCP parameter-name guessing errors). Built-in `agy` tools are rejected so OpenCode remains the single authority for tool execution and permissions.
4. **Multimodal attachments**: Forwards images, audio, and attached text/binary files from OpenCode directly as native ACP `image`, `audio`, and `resource` content blocks.
5. **Token usage & context meter**: Maps `agy acp` turn and `usage_update` token accounting (input, output, reasoning, and cache read/write tokens) into AI SDK v3 usage so OpenCode's context meter updates live.

> **Terms of Service note:** This plugin only invokes your own locally installed and authenticated `agy` CLI via its official `agy models` and `agy acp` commands. It never extracts, scrapes, or stores OAuth tokens or calls private endpoints directly.

## Prerequisites

- **OpenCode `>= 2.6.6`** (stock installation)
- **Node.js `>= 22.0.0`** (for running unit tests; the stdio MCP bridge shim runs on OpenCode's own bundled Bun runtime)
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

All tests use Node's built-in test runner (`node --test`) and require no external dependencies or live network access.

To also check the MCP bridge shim under the runtime stock OpenCode uses, point the test at your `opencode-cli` binary (on macOS, `ps ax | grep opencode-cli` shows its path while OpenCode is running):

```bash
OPENCODE_AGY_TEST_RUNTIME="/path/to/opencode-cli" node --test test/tool-bridge.test.ts
```

## Troubleshooting

- **`No directory or command named ".../bin/opencode-mcp-bridge.mjs"`:** the plugin predates the stock-runtime fix, so OpenCode's compiled binary treated the shim as a CLI argument. Update the plugin and restart OpenCode.

## Known limitations

- Requires a locally installed and authenticated `agy` CLI that supports `agy models` and `agy acp`.
- Model catalog and entitlements are determined by your local `agy` account; if a model is removed from your account, it is kept hidden in the cached catalog rather than deleted.
- Restart OpenCode after updating the local plugin files so the updated module is reloaded.

## Credits

Created by **Myumiitsu** with AI-assisted development (Gemini 4 Neon via Antigravity / OpenCode; stock-runtime MCP bridge fix by Claude Opus 5.6, Anthropic).

## License

MIT
