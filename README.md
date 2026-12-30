# Smart Swarm (`paseo-smart-swarm`)

> 面向 [Paseo](https://paseo.sh) 的**零上下文（Zero-Context）**基建插件：专注提供子代理托管 `/swarm`、一键异步 `/sub`、跨家族只读 `/review`、一键归档 `/clean` 与 0-Token 上下文窗口预警。

## 核心设计：基建级零上下文污染

- **全工作区 `0 chars / 0 tools` 注入**：不注册 `agent.open.before`，不向任何工作区追加系统提示词，不挂载额外自定义工具 Schema，避免拖慢日常对话或污染 Prompt Cache。
- **纯事件驱动、零轮询**：仅响应客户端斜杠命令与 `agent.turn.after` / `agent.archive.after` 钩子，无任何后台常驻定时轮询器；所有派发与完工回报均走 0-Token 时间线卡片，不偷偷向主会话塞 LLM Prompt。
- **纯 ESM、零运行时依赖**：无原生二进制依赖，开箱兼容 macOS / Linux 宿主机守护进程以及桌面端、Web、iOS 与 Android 客户端。

## 斜杠命令

| 命令 | 说明 |
| --- | --- |
| `/swarm [@provider] <任务>` | 直接覆盖前端 `/swarm` 命令。在主会话触发时前端拦截，自动拉起挂载在主会话下的 `swarm-commander` 子代理（`modeId: "full-access"`，侧边栏缩进树可见），主会话 **0 阻塞**；默认优先路由至宿主机可用 `antigravity` 跑原生 Swarm，**当宿主机未安装 `antigravity` 或显式指定 `@codex` / `@claude` / `@opencode` 时，自动零工具降级为 Paseo 子代理 + Git worktree 模拟 Swarm**；已在子代理内触发时自动原样透传防套娃；完工（`backgroundWork.count === 0`）后向主会话幂等推送 1 张 0-Token 完工摘要卡片 + 原生系统通知。 |
| `/sub [@provider] <任务>` | 前端 0-Token 一键拉起普通异步挂载子代理（`modeId: "full-access"`），省去主会话 AI 转述的一轮 LLM 来回。支持可选首词路由前缀 `@codex`、`@antigravity`、`@claude`、`@opencode`（如 `/sub @codex 排查日志`）；省略前缀则继承当前会话的 Provider、模型与思考档位。 |
| `/review [目标]` | 一键拉起严格只读的**跨模型家族审官子代理**（`antigravity` ↔ `codex` 互审，单 Provider 环境下优雅降级），默认审查当前未提交改动，也可指定 PR、分支或文件路径，要求输出 `[GATE] PASS \| CONCERNS \| VETO` 结构化裁决。完工后推送裁决摘要卡片 + 原生通知，并**自动归档**临时审官子代理，零僵尸 Tab。 |
| `/clean` | 扫描当前主会话下所有未归档的直接子代理，**仅归档已完成/终止状态**（`idle`、`closed`、`error`），绝不误杀 `running` 或 `initializing` 中的任务，并回传 0-Token 清理汇总卡片。 |

## 被动式 0-Token 上下文预警

- 在 `agent.turn.after` 中被动观测交互式会话的 `lastUsage`。
- 当上下文窗口占用达到 **~70%**（软提醒）和 **~85%**（硬提醒）时，仅向时间线插入 1 张 0-Token 卡片提醒适时执行 `/compact`，绝不发送隐藏 LLM 消息或擅自轮换会话。

## 安装

需要 Paseo `>= 0.17.4`。

### 从 GitHub 安装（推荐）

```bash
paseo plugin install https://github.com/shinelinxx/paseo-smart-swarm
```

### 从本地克隆安装

```bash
git clone https://github.com/shinelinxx/paseo-smart-swarm.git
paseo plugin install ./paseo-smart-swarm
```

## 开发与测试

```bash
npm install
npm run typecheck
npm test
```

在运行中的 Paseo 守护进程里热重载并查看状态：

```bash
paseo plugin reload smart-swarm
paseo plugin ls
```

## 开源协议

[MIT](./LICENSE) © 2026 shinelinxx
