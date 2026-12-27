# opencode-agy-bridge

A standalone **OpenCode** provider plugin that adds **AGY Bridge** to OpenCode's native `/connect` (**Add Provider**) and `/models` pickers—using the same plugin architecture as OpenCode's built-in **Claude Agent** provider.

No forked OpenCode core, no separate background daemon, and no custom tool wrappers: OpenCode natively supplies your workspace tools, permissions, skills, `AGENTS.md`, and configured MCP servers.

## How it works

1. **Native `/connect` integration (`agy-bridge`)**: Appears as **AGY Bridge** in OpenCode's **Add Provider** flow (Desktop, Web, TUI, and Mobile) with live status reporting and **Try Again** retry if `agy` is missing or not signed in.
2. **Dynamic model & effort discovery (`agy models`)**: Discovers your entitled models from your local `agy` CLI and groups them by model family with native OpenCode effort variants (`low`, `medium`, `high`, `xhigh`, `max`).
3. **ACP `LanguageModelV3` bridge (`agy acp`)**: Streams turns through `agy`'s official Agent Client Protocol (`agy acp --sandbox`) while exposing OpenCode's tools (including all your MCP servers) through a per-session local MCP bridge. Built-in `agy` tools are rejected so OpenCode remains the single authority for tool execution and permissions.

> **Terms of Service note:** This plugin only invokes your own locally installed and authenticated `agy` CLI via its official `agy models` and `agy acp` commands. It never extracts, scrapes, or stores OAuth tokens or calls private endpoints directly.

## Prerequisites

- **OpenCode `>= 2.6.6`** (stock installation)
- **Antigravity CLI (`agy`)** installed and signed in (`agy login`)

## Installation

### Local development / direct path

Add the plugin path to your `~/.config/opencode/opencode.jsonc`:

```jsonc
{
  "plugins": [
    "/Users/<you>/Documents/opencode-agy-bridge"
  ]
}
```

Or drop a symlink/copy into `~/.config/opencode/plugins/opencode-agy-bridge`.

### Optional plugin configuration

If `agy` is not on your `PATH` (or uses a custom `HOME`), you can configure it via plugin options or environment variables (`OPENCODE_AGY_PATH` / `AGY_PATH`):

```jsonc
{
  "plugins": [
    {
      "package": "/Users/<you>/Documents/opencode-agy-bridge",
      "options": {
        "agyPath": "/path/to/agy",
        "sandbox": true,
        "disableTelemetry": true
      }
    }
  ]
}
```

## Usage

1. Run `agy login` in your terminal (if not already signed in).
2. In OpenCode, open `/connect` (or **Add Provider**) and select **AGY Bridge**.
3. Open `/models`, pick any **AGY Bridge** model, and select your preferred effort variant (`low` / `medium` / `high` / `xhigh`).

## Development & Tests

```bash
npm test
```

## License

MIT
