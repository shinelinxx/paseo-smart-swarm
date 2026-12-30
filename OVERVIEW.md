# Smart Swarm

Smart Swarm is a zero-context Paseo infrastructure plugin that turns heavy multi-agent workflows into one-command attached subagents while keeping your primary conversation unblocked and free of prompt or tool bloat.

## Zero-context design

- **0 chars / 0 bytes / 0 tools injected**: Does not register `agent.open.before`, does not append system prompts, and does not attach any custom agent tools to any workspace.
- **Event-driven, 0 background polling**: Reacts strictly to slash commands and `agent.turn.after` / `agent.archive.after` hooks. No polling timers.
- **Pure ESM, cross-platform**: Zero runtime dependencies and zero native bindings. Works on macOS and Linux daemons and across desktop, web, iOS, and Android Paseo clients.

## Slash commands

1. **`/swarm <task>`**
   - In a root session, spawns an attached `swarm-commander` subagent (`background: false`, `modeId: "full-access"`) with `/swarm <task>` so the primary chat stays responsive.
   - Automatically uses an available `antigravity` provider when invoked from a non-Antigravity session, or posts a 0-token warning card if none is available.
   - In an existing subagent (`parentAgentId !== null`), passes `/swarm` directly through to native `/swarm` to prevent nesting.
   - Posts an idempotent 0-token completion card to the parent timeline and sends a native Paseo notification once `backgroundWork.count === 0`.

2. **`/sub [@provider] <task>`**
   - Spawns an attached asynchronous subagent (`modeId: "full-access"`) under the current session.
   - Supports optional first-token provider routing prefixes: `@codex`, `@antigravity`, `@claude`, and `@opencode`. Without a prefix, inherits the current session's provider, model, and thinking option.
   - Posts a 0-token dispatch card immediately and an idempotent completion card plus native notification when finished.

3. **`/review [target]`**
   - Spawns a strict read-only cross-family reviewer subagent (`antigravity` -> `codex`, `codex` -> `antigravity`, with graceful single-provider fallback).
   - Reviews uncommitted workspace changes by default, or the specified PR, branch, or file target. Requires a `[GATE] PASS | CONCERNS | VETO` verdict with evidence.
   - On completion, posts the verdict summary card to the parent timeline, sends a native notification, and automatically archives the temporary reviewer subagent.

4. **`/clean`**
   - Scans direct unarchived child subagents of the current session and archives only finished or stopped ones (`idle`, `closed`, `error`).
   - Never archives `running` or `initializing` subagents, and posts a single 0-token summary card.

## Passive 0-token context alerts

- Monitors `lastUsage` after each turn (`agent.turn.after`) for interactive sessions.
- Appends a 0-token timeline card at ~70% (soft reminder) and ~85% (hard reminder) of the context window recommending `/compact`. Never sends an LLM prompt or auto-rotates sessions.

## Requirements and permissions

- Supported Paseo version: `>=0.17.4` (native notifications automatically activate on hosts that expose `server.notifications.send`).
- Data access: Reads local Paseo agent snapshots, provider availability, and recent timeline entries through the Paseo SDK. Sends no data to external services.
