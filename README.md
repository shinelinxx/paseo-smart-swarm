# Smart Swarm (`paseo-smart-swarm`)

> Zero-context Paseo infrastructure plugin for subagent-hosted `/swarm`, `/sub`, cross-family `/review`, `/clean`, and 0-token context alerts.
>
> **中文简介**：面向 [Paseo](https://paseo.sh) 的零上下文（Zero-Context）多代理编排基础设施插件。在不向主会话注入任何系统提示词或自定义工具（`0 chars / 0 tools`）的前提下，通过 4 条斜杠命令与事件驱动机制，提供子代理托管 `/swarm`、一键异步 `/sub`、跨模型家族只读 `/review`、`/clean` 清理已完成子代理，以及 0-Token 上下文水位预警。

## Zero-Context Design

- **0 chars / 0 tools injected**: Never registers `agent.open.before`, never appends system prompts, and never attaches custom tools to any workspace.
- **Event-driven, 0 polling**: Reacts exclusively to slash commands and `agent.turn.after` / `agent.archive.after` hooks. No background timers.
- **Pure ESM, zero runtime dependencies**: Cross-platform across macOS/Linux Paseo daemons and desktop, web, iOS, and Android clients.

## Slash Commands

| Command | Description |
| --- | --- |
| `/swarm <task>` | Spawns an attached `swarm-commander` subagent (`modeId: "full-access"`) in a root session so the primary chat stays unblocked. Automatically routes to an available `antigravity` provider, passes through natively if already inside a subagent, and posts an idempotent 0-token completion card + native notification when `backgroundWork.count === 0`. |
| `/sub [@provider] <task>` | Spawns an attached asynchronous subagent (`modeId: "full-access"`). Supports optional `@codex`, `@antigravity`, `@claude`, and `@opencode` routing prefixes; otherwise inherits the current session's provider, model, and thinking option. |
| `/review [target]` | Spawns a strict read-only cross-family reviewer (`antigravity` ↔ `codex`, with graceful single-provider fallback) to review uncommitted changes or a specified PR/branch/file target, requiring a `[GATE] PASS \| CONCERNS \| VETO` verdict. Posts the verdict card, sends a native notification, and auto-archives the temporary reviewer on completion. |
| `/clean` | Scans direct unarchived child subagents of the current session and archives only finished/stopped ones (`idle`, `closed`, `error`), never touching `running` or `initializing` subagents. |

## Passive 0-Token Context Alerts

- Observes `lastUsage` on `agent.turn.after` for interactive sessions.
- Appends a 0-token timeline card at **~70%** (soft reminder) and **~85%** (hard reminder) of the context window recommending `/compact`, without sending LLM prompts or auto-rotating sessions.

## Installation

### From GitHub (Recommended)

```bash
paseo plugin install https://github.com/shinelinxx/paseo-smart-swarm
```

### From a Local Clone

```bash
git clone https://github.com/shinelinxx/paseo-smart-swarm.git
paseo plugin install ./paseo-smart-swarm
```

Requires Paseo `>=0.17.4`.

## Development & Testing

```bash
npm install
npm run typecheck
npm test
```

To reload in a running Paseo daemon:

```bash
paseo plugin reload smart-swarm
paseo plugin ls
```

## License

[MIT](./LICENSE) © 2026 shinelinxx
