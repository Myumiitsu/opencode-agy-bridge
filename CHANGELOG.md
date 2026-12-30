# Changelog

## 0.2.0 (2026-12-30)

### Changed
- Renamed from `opencode-agy-bridge` to `opencode-antigravity-cli-acp` and published to npm. The provider ID (`agy-bridge`) is unchanged. The plugin ID changed too, so chats from before the rename are replayed to `agy` instead of resumed.
- Re-checked live on OpenCode 2.7.0 (files, shell, approvals, deny rules, plan agent, stop and continue, restart resume, subagents, skills, `execute`, image, `/goal`). Audio and PDF attachments were then confirmed working by hand on 2.7.0.
- `agy` now uses its own file, command and web search tools instead of having them refused. OpenCode displays them and applies its permission rules to each call.
- OpenCode's system prompt is no longer sent to `agy`. Personal instruction files and agent prompts are passed as `agy` rules.
- The plugin identifies itself to `agy` by name and version.
- `sandbox` and `disableTelemetry` now default to `false`.
- A message sent while `agy` is working is delivered after its current tool finishes.

### Fixed
- `agy`'s workflows, typing into background tasks, schedules, MCP resources, image generation, web page reading, searches and browser tools now follow OpenCode's permission rules. Tools the plugin does not know are refused.
- Multi-part `agy` edits and appends now show the real change in approval prompts and tool calls, not an empty or whole-file diff.
- Shell permission checks now see commands inside `$(...)`, backticks, brackets and braces. "Always allow" saves the exact command unless it is a plain one.
- `agy` may write without asking only in the current conversation's own `brain` folder. A custom `agyHome` is respected.
- Permission checks that fail unexpectedly are logged and reported as such, not as a user decline. They still deny.
- The context meter uses the context size `agy` reports, once a model has been used.
- History replay limits are measured in bytes, so non-English text cannot cut off the latest message.
- Models of any family in `agy models` are listed, without duplicates.
- Idle `agy` processes are cleaned up after a failed model switch or turn.
- Tool changes across a restart are announced correctly.
- A first run with no cached model list now waits for `agy models`, so one-shot commands find the models.
- A prompt sent right after stopping a response reuses the `agy` session instead of replaying the history.
- Stopping while a tool is running now cancels the paused `agy` turn.
- An `agy` process killed by a signal no longer stalls the next message.
- A failed or hung `agy` start no longer leaks the process, and times out after 60 seconds.
- A signed-out `agy` now says to run `agy login`, and a missing one is explained in the log.

### Added
- Conversations continue in the same `agy` session after a restart, crash or idle timeout, instead of replaying at most 60 KB.
- README section on Google's terms and account risk.
- `install.sh`, a one-line installer.
- No `/connect` step: models are listed whenever `agy` is signed in.
- Much smaller install from GitHub (peer dependencies are optional; OpenCode provides them).
- `startTimeoutMs` option.
- Images and PDFs returned by tools keep the `agy` session.
- Audio attachments on Gemini models.
- Orchestrator models are listed.
- Setup, configuration and troubleshooting documentation.

## 0.1.0

- First version: AGY Bridge provider, model discovery, tool bridge, attachments and usage meter.
