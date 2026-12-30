import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type {
  PluginHandlerContext,
  PluginHookContext,
  PluginHookEvents,
  PluginServerContext,
} from "@getpaseo/plugin/server";
import {
  SMART_SWARM_CLEAN_KIND,
  SMART_SWARM_COMPLETE_KIND,
  SMART_SWARM_DISPATCH_KIND,
  SMART_SWARM_TIMELINE_VERSION,
  type ManagedChildRole,
  type cleanSubagentsRpc,
  type reviewDispatchRpc,
  type subDispatchRpc,
  type swarmDispatchRpc,
} from "../shared/contracts";
import {
  SMART_SWARM_PARENT_LABEL,
  SMART_SWARM_ROLE_LABEL,
  appendNoticeCard,
  extractGateVerdict,
  extractLastAssistantMessage,
  formatElapsed,
  inspectAgentSnapshot,
  sendPluginNotification,
  setBoundedMap,
  summarizeText,
  type AgentInspection,
  type PluginNotificationResult,
} from "./helpers";
import {
  parseSubRoutingPrefix,
  resolveCrossFamilyReviewer,
  resolveProviderForSub,
  resolveProviderForSwarm,
} from "./providers";

const MAX_TRACKED_CHILDREN = 512;
const ARCHIVABLE_STATUSES = new Set(["idle", "closed", "error"]);
const ACTIVE_RUNNING_STATUSES = new Set(["running", "initializing"]);
const VALID_ROLES = new Set<ManagedChildRole>(["swarm-commander", "subagent", "reviewer"]);

interface ManagedChildMeta {
  role: ManagedChildRole;
  parentAgentId: string;
  title: string;
  startedAtMs: number;
}

const childMetaById = new Map<string, ManagedChildMeta>();
const lastCompletionSigByChild = new Map<string, string>();

export function resetDispatchStateForTests(): void {
  childMetaById.clear();
  lastCompletionSigByChild.clear();
}

function buildSimulatedSwarmPrompt(taskText: string): string {
  return [
    "你正在以 **Paseo 模拟 Swarm 指挥官（Swarm Commander）** 身份执行高并发拆解任务（当前 Provider 无原生 `/swarm`，改用 Paseo 原生子代理编排）。",
    "",
    `目标任务：${taskText}`,
    "",
    "编排与隔离规范：",
    "1. 先快速拆解出 2–6 个正交子任务，明确每个子任务的文件所有权与完成标准；",
    "2. 并行拉起挂载子代理执行：`create_agent(detached: false, subscribe: true, settings: { modeId: \"full-access\" })`（不轮询，等待自动回调）；",
    "3. **写隔离铁律**：凡并行修改代码的写手子代理，必须为每个写手创建独立 Git worktree/分支，绝不让两个子代理同时修改同一文件；只读调研/审计子代理共享当前目录即可；",
    "4. 收集全部子代理汇报后，由你负责审查合并各 worktree 分支、清理临时 worktree，并运行项目类型检查与单测验证；",
    "5. **零僵尸收尾**：全部子代理完成后立即调用 `archive_agent` 逐一归档，最后向父会话返回精炼的结构化交付摘要与验证结果。",
  ].join("\n");
}

function buildReadOnlyReviewPrompt(rawTarget: string): string {
  const target = rawTarget.trim();
  const targetClause = target
    ? `审查目标：${target}`
    : "审查目标：当前工作区未提交改动（优先检查 `git status --short` 与 `git diff`；若工作区干净则检查最近一次提交 `git show --stat HEAD` 与 `git diff HEAD~1..HEAD`）。";

  return [
    "你是一名严格的跨家族只读代码审查官（Read-Only Code Reviewer）。",
    targetClause,
    "",
    "硬性只读红线：",
    "1. 严禁修改、创建或删除任何文件；",
    "2. 严禁执行写操作 git 命令（如 commit / checkout / reset / push / merge）；",
    "3. 仅可使用只读命令（如 `git status`、`git diff`、`git log`、`gh pr view`、`gh pr diff`、读取源码文件）收集事实证据。",
    "",
    "输出要求（简洁结构化）：",
    "- 首行必须给出明确门禁结论：`[GATE] PASS`、`[GATE] CONCERNS` 或 `[GATE] VETO`；",
    "- 随后列出关键发现（标明严重级别、文件路径与行号、根因及修复建议）；若无阻塞问题请简述核验范围。",
  ].join("\n");
}

export async function handleSwarmDispatch(
  input: RpcInput<typeof swarmDispatchRpc>,
  ctx: PluginHandlerContext,
): Promise<RpcOutput<typeof swarmDispatchRpc>> {
  const parentAgentId = input.parentAgentId.trim();
  const parentSnap = await inspectAgentSnapshot(parentAgentId, ctx.paseo);

  const isNestedSubagent = Boolean(parentSnap?.parentAgentId);
  const isSwarmCommander =
    parentSnap?.labels?.[SMART_SWARM_ROLE_LABEL] === "swarm-commander" ||
    childMetaById.get(parentAgentId)?.role === "swarm-commander";

  if (isNestedSubagent || isSwarmCommander) {
    return {
      mode: "passthrough",
      childAgentId: null,
      title: null,
      provider: null,
      message: "当前会话已是子代理或 Swarm 指挥官，直接透传给原生 `/swarm`（防套娃保护）。",
    };
  }

  const { targetProviderId, taskText } = parseSubRoutingPrefix(input.args ?? "");
  if (!taskText) {
    const message =
      "请输入任务描述后再执行，支持可选首词路由 `@codex` / `@claude` / `@opencode` / `@antigravity`。\n\n示例：\n- `/swarm 重构支付回调并补齐单测`（默认路由至原生 Antigravity Swarm，无 `antigravity` 时自动降级模拟）\n- `/swarm @codex 并发拆解并实现多模块改造`（显式使用 Codex 子代理模拟 Swarm）";
    await appendNoticeCard(ctx.paseo, parentAgentId, {
      id: `smart-swarm-empty-${parentAgentId}-${Date.now()}`,
      level: "info",
      title: "💡 /swarm 用法提示",
      message,
    });
    return {
      mode: "noop",
      childAgentId: null,
      title: null,
      provider: null,
      message,
    };
  }

  const cwd = input.cwd?.trim() || parentSnap?.cwd || "";
  if (!cwd) {
    throw new Error(`无法确定工作目录（parentAgentId=${parentAgentId}），无法启动 Swarm 指挥官。`);
  }

  const callerThinking = input.thinkingOptionId?.trim() || parentSnap?.thinkingOptionId || undefined;
  const resolved = await resolveProviderForSwarm(
    targetProviderId,
    input.provider ?? parentSnap?.provider,
    input.model ?? parentSnap?.model,
    callerThinking,
    ctx.paseo,
    cwd,
  );

  if (!resolved.ok) {
    await appendNoticeCard(ctx.paseo, parentAgentId, {
      id: `smart-swarm-unavail-${parentAgentId}-${Date.now()}`,
      level: "warning",
      title: "⚠️ 无法启动 /swarm 指挥官",
      message: resolved.reason,
    });
    return {
      mode: "unavailable",
      childAgentId: null,
      title: null,
      provider: null,
      message: resolved.reason,
    };
  }

  const isSimulated = resolved.swarmMode === "simulated";
  const taskSummary = summarizeText(taskText, 36, "并发攻坚");
  const title = isSimulated ? `Swarm(Sim) · ${taskSummary}` : `Swarm · ${taskSummary}`;
  const prompt = isSimulated ? buildSimulatedSwarmPrompt(taskText) : `/swarm ${taskText}`;

  const childHandle = await ctx.paseo.agents.create({
    parent: parentAgentId,
    cwd,
    background: false,
    title,
    labels: {
      [SMART_SWARM_ROLE_LABEL]: "swarm-commander",
      [SMART_SWARM_PARENT_LABEL]: parentAgentId,
    },
    config: {
      provider: resolved.provider,
      modeId: "full-access",
      ...(resolved.thinkingOptionId ? { thinkingOptionId: resolved.thinkingOptionId } : {}),
    },
    prompt,
  });

  const startedAtMs = Date.now();
  setBoundedMap(
    childMetaById,
    childHandle.id,
    { role: "swarm-commander", parentAgentId, title, startedAtMs },
    MAX_TRACKED_CHILDREN,
  );

  await ctx.paseo.agents
    .ref(parentAgentId)
    .timeline.append({
      type: "plugin",
      id: `smart-swarm-dispatch-${childHandle.id}`,
      kind: SMART_SWARM_DISPATCH_KIND,
      version: SMART_SWARM_TIMELINE_VERSION,
      data: {
        role: "swarm-commander",
        childAgentId: childHandle.id,
        parentAgentId,
        title,
        taskSummary,
        provider: resolved.provider,
        thinkingOptionId: resolved.thinkingOptionId ?? null,
        note: resolved.note ?? null,
        createdAt: new Date(startedAtMs).toISOString(),
      },
    })
    .catch((err) => {
      console.error("[smart-swarm] dispatch timeline.append failed:", err);
    });

  return {
    mode: "dispatched",
    childAgentId: childHandle.id,
    title,
    provider: resolved.provider,
    message: `已派发挂载 Swarm 指挥官「${title}」（${childHandle.id}），主会话保持空闲。`,
  };
}

export async function handleSubDispatch(
  input: RpcInput<typeof subDispatchRpc>,
  ctx: PluginHandlerContext,
): Promise<RpcOutput<typeof subDispatchRpc>> {
  const parentAgentId = input.parentAgentId.trim();
  const { targetProviderId, taskText } = parseSubRoutingPrefix(input.args ?? "");

  if (!taskText) {
    const message =
      "请输入子代理任务描述，支持可选首词路由 `@codex` / `@antigravity` / `@claude` / `@opencode`。\n\n示例：\n- `/sub 排查定时任务失败日志`\n- `/sub @codex 审计本次 PR 的边界条件`";
    await appendNoticeCard(ctx.paseo, parentAgentId, {
      id: `smart-sub-empty-${parentAgentId}-${Date.now()}`,
      level: "info",
      title: "💡 /sub 用法提示",
      message,
    });
    return {
      mode: "noop",
      childAgentId: null,
      title: null,
      provider: null,
      message,
    };
  }

  const parentSnap = await inspectAgentSnapshot(parentAgentId, ctx.paseo);
  const cwd = input.cwd?.trim() || parentSnap?.cwd || "";
  if (!cwd) {
    throw new Error(`无法确定工作目录（parentAgentId=${parentAgentId}），无法创建挂载子代理。`);
  }

  const callerThinking = input.thinkingOptionId?.trim() || parentSnap?.thinkingOptionId || undefined;
  const resolved = await resolveProviderForSub(
    targetProviderId,
    input.provider ?? parentSnap?.provider,
    input.model ?? parentSnap?.model,
    callerThinking,
    ctx.paseo,
    cwd,
  );

  if (!resolved.ok) {
    await appendNoticeCard(ctx.paseo, parentAgentId, {
      id: `smart-sub-unavail-${parentAgentId}-${Date.now()}`,
      level: "warning",
      title: "⚠️ 无法启动 /sub 子代理",
      message: resolved.reason,
    });
    return {
      mode: "unavailable",
      childAgentId: null,
      title: null,
      provider: null,
      message: resolved.reason,
    };
  }

  const taskSummary = summarizeText(taskText, 36, "异步子任务");
  const title = targetProviderId
    ? `Sub(${targetProviderId}) · ${taskSummary}`
    : `Sub · ${taskSummary}`;

  const childHandle = await ctx.paseo.agents.create({
    parent: parentAgentId,
    cwd,
    background: false,
    title,
    labels: {
      [SMART_SWARM_ROLE_LABEL]: "subagent",
      [SMART_SWARM_PARENT_LABEL]: parentAgentId,
    },
    config: {
      provider: resolved.provider,
      modeId: "full-access",
      ...(resolved.thinkingOptionId ? { thinkingOptionId: resolved.thinkingOptionId } : {}),
    },
    prompt: taskText,
  });

  const startedAtMs = Date.now();
  setBoundedMap(
    childMetaById,
    childHandle.id,
    { role: "subagent", parentAgentId, title, startedAtMs },
    MAX_TRACKED_CHILDREN,
  );

  await ctx.paseo.agents
    .ref(parentAgentId)
    .timeline.append({
      type: "plugin",
      id: `smart-swarm-dispatch-${childHandle.id}`,
      kind: SMART_SWARM_DISPATCH_KIND,
      version: SMART_SWARM_TIMELINE_VERSION,
      data: {
        role: "subagent",
        childAgentId: childHandle.id,
        parentAgentId,
        title,
        taskSummary,
        provider: resolved.provider,
        thinkingOptionId: resolved.thinkingOptionId ?? null,
        note: resolved.note ?? null,
        createdAt: new Date(startedAtMs).toISOString(),
      },
    })
    .catch((err) => {
      console.error("[smart-swarm] dispatch timeline.append failed:", err);
    });

  return {
    mode: "dispatched",
    childAgentId: childHandle.id,
    title,
    provider: resolved.provider,
    message: `已派发异步子代理「${title}」（${childHandle.id}）。`,
  };
}

export async function handleReviewDispatch(
  input: RpcInput<typeof reviewDispatchRpc>,
  ctx: PluginHandlerContext,
): Promise<RpcOutput<typeof reviewDispatchRpc>> {
  const parentAgentId = input.parentAgentId.trim();
  const parentSnap = await inspectAgentSnapshot(parentAgentId, ctx.paseo);
  const cwd = input.cwd?.trim() || parentSnap?.cwd || "";
  if (!cwd) {
    throw new Error(`无法确定工作目录（parentAgentId=${parentAgentId}），无法启动只读审官。`);
  }

  const callerThinking = input.thinkingOptionId?.trim() || parentSnap?.thinkingOptionId || undefined;
  const resolved = await resolveCrossFamilyReviewer(
    input.provider ?? parentSnap?.provider,
    input.model ?? parentSnap?.model,
    callerThinking,
    ctx.paseo,
    cwd,
  );

  if (!resolved.ok) {
    await appendNoticeCard(ctx.paseo, parentAgentId, {
      id: `smart-review-unavail-${parentAgentId}-${Date.now()}`,
      level: "warning",
      title: "⚠️ 无法启动 /review 审官",
      message: resolved.reason,
    });
    return {
      mode: "unavailable",
      childAgentId: null,
      title: null,
      provider: null,
      degraded: false,
      message: resolved.reason,
    };
  }

  const rawTarget = (input.args ?? "").trim();
  const taskSummary = rawTarget ? summarizeText(rawTarget, 36, "代码审查") : "当前工作区 git diff";
  const title = `Review · ${taskSummary}`;
  const prompt = buildReadOnlyReviewPrompt(rawTarget);

  const childHandle = await ctx.paseo.agents.create({
    parent: parentAgentId,
    cwd,
    background: false,
    title,
    labels: {
      [SMART_SWARM_ROLE_LABEL]: "reviewer",
      [SMART_SWARM_PARENT_LABEL]: parentAgentId,
    },
    config: {
      provider: resolved.provider,
      modeId: "full-access",
      ...(resolved.thinkingOptionId ? { thinkingOptionId: resolved.thinkingOptionId } : {}),
    },
    prompt,
  });

  const startedAtMs = Date.now();
  setBoundedMap(
    childMetaById,
    childHandle.id,
    { role: "reviewer", parentAgentId, title, startedAtMs },
    MAX_TRACKED_CHILDREN,
  );

  await ctx.paseo.agents
    .ref(parentAgentId)
    .timeline.append({
      type: "plugin",
      id: `smart-swarm-dispatch-${childHandle.id}`,
      kind: SMART_SWARM_DISPATCH_KIND,
      version: SMART_SWARM_TIMELINE_VERSION,
      data: {
        role: "reviewer",
        childAgentId: childHandle.id,
        parentAgentId,
        title,
        taskSummary,
        provider: resolved.provider,
        thinkingOptionId: resolved.thinkingOptionId ?? null,
        note: resolved.note ?? null,
        createdAt: new Date(startedAtMs).toISOString(),
      },
    })
    .catch((err) => {
      console.error("[smart-swarm] dispatch timeline.append failed:", err);
    });

  return {
    mode: "dispatched",
    childAgentId: childHandle.id,
    title,
    provider: resolved.provider,
    degraded: Boolean(resolved.degraded),
    message: `已派发只读审官「${title}」（${childHandle.id}），完工后将回写 [GATE] 结论并自动归档。`,
  };
}

export async function handleCleanSubagents(
  input: RpcInput<typeof cleanSubagentsRpc>,
  ctx: PluginHandlerContext,
): Promise<RpcOutput<typeof cleanSubagentsRpc>> {
  const parentAgentId = input.parentAgentId.trim();
  const listRes = await ctx.paseo.agents.list({ scope: "active" });

  const directChildren = listRes.entries
    .map((entry) => entry.agent)
    .filter((agent) => {
      if (agent.archivedAt) return false;
      const pid = (agent as { parentAgentId?: string | null }).parentAgentId ?? null;
      return pid === parentAgentId;
    });

  const archivedIds: string[] = [];
  const archivedTitles: string[] = [];
  let runningCount = 0;
  let failedCount = 0;

  for (const child of directChildren) {
    const status = String(child.status ?? "").toLowerCase();
    if (ACTIVE_RUNNING_STATUSES.has(status)) {
      runningCount++;
      continue;
    }
    if (!ARCHIVABLE_STATUSES.has(status)) {
      runningCount++;
      continue;
    }

    try {
      await ctx.paseo.agents.ref(child.id).archive();
      archivedIds.push(child.id);
      archivedTitles.push(child.title?.trim() || child.id);
      childMetaById.delete(child.id);
      lastCompletionSigByChild.delete(child.id);
    } catch {
      failedCount++;
    }
  }

  const baseMessage =
    archivedIds.length === 0 && runningCount === 0
      ? "当前主会话下暂无可归档的直接子代理。"
      : `已归档 ${archivedIds.length} 个已完成子代理，保留 ${runningCount} 个运行中${failedCount > 0 ? `（${failedCount} 个归档失败）` : ""}。`;

  await ctx.paseo.agents
    .ref(parentAgentId)
    .timeline.append({
      type: "plugin",
      id: `smart-swarm-clean-${parentAgentId}-${Date.now()}`,
      kind: SMART_SWARM_CLEAN_KIND,
      version: SMART_SWARM_TIMELINE_VERSION,
      data: {
        archivedCount: archivedIds.length,
        runningCount,
        failedCount,
        archivedTitles,
        message: baseMessage,
      },
    })
    .catch((err) => {
      console.error("[smart-swarm] dispatch timeline.append failed:", err);
    });

  return {
    archivedCount: archivedIds.length,
    runningCount,
    failedCount,
    archivedIds,
    message: baseMessage,
  };
}

function roleLabelZh(role: ManagedChildRole): string {
  if (role === "swarm-commander") return "Swarm 指挥官";
  if (role === "reviewer") return "跨家族只读审官";
  return "异步子代理";
}

export async function handleManagedChildTurnAfter(
  event: PluginHookEvents["agent.turn.after"],
  hookCtx: PluginHookContext,
  server?: PluginServerContext | null,
): Promise<{
  notified: boolean;
  parentAgentId: string | null;
  autoArchived: boolean;
  notificationStatus: PluginNotificationResult["status"] | null;
}> {
  const { agent, outcome } = event;
  if (agent.background) {
    return { notified: false, parentAgentId: null, autoArchived: false, notificationStatus: null };
  }

  let meta = childMetaById.get(agent.id);
  let snap: AgentInspection | null = null;

  if (!meta) {
    if (!agent.parentAgentId) {
      return {
        notified: false,
        parentAgentId: null,
        autoArchived: false,
        notificationStatus: null,
      };
    }
    snap = await inspectAgentSnapshot(agent.id, hookCtx.paseo);
    const rawRole = snap?.labels?.[SMART_SWARM_ROLE_LABEL] as ManagedChildRole | undefined;
    if (!rawRole || !VALID_ROLES.has(rawRole)) {
      return {
        notified: false,
        parentAgentId: null,
        autoArchived: false,
        notificationStatus: null,
      };
    }
    const parentAgentId = snap?.labels?.[SMART_SWARM_PARENT_LABEL]?.trim() || agent.parentAgentId;
    meta = {
      role: rawRole,
      parentAgentId,
      title: agent.title?.trim() || roleLabelZh(rawRole),
      startedAtMs: Date.now(),
    };
    setBoundedMap(childMetaById, agent.id, meta, MAX_TRACKED_CHILDREN);
  } else if (outcome.kind === "completed") {
    snap = await inspectAgentSnapshot(agent.id, hookCtx.paseo);
  }

  if (outcome.kind === "completed" && (snap?.backgroundWorkCount ?? 0) > 0) {
    return {
      notified: false,
      parentAgentId: meta.parentAgentId,
      autoArchived: false,
      notificationStatus: null,
    };
  }

  const summary = await extractLastAssistantMessage(
    agent.id,
    hookCtx.paseo,
    meta.role === "reviewer" ? 280 : 180,
  );
  const gateVerdict = meta.role === "reviewer" ? extractGateVerdict(summary) : null;
  const errorMessage = outcome.kind === "failed" ? outcome.error.message : null;
  const sig = `${outcome.kind}::${gateVerdict ?? ""}::${errorMessage ?? ""}::${summary ?? ""}`;

  if (lastCompletionSigByChild.get(agent.id) === sig) {
    return {
      notified: false,
      parentAgentId: meta.parentAgentId,
      autoArchived: false,
      notificationStatus: null,
    };
  }
  setBoundedMap(lastCompletionSigByChild, agent.id, sig, MAX_TRACKED_CHILDREN);

  // Auto-archive temporary reviewer subagent on completion for zero zombie tabs.
  let autoArchived = false;
  if (meta.role === "reviewer") {
    try {
      await hookCtx.paseo.agents.ref(agent.id).archive();
      autoArchived = true;
      childMetaById.delete(agent.id);
    } catch {
      autoArchived = false;
    }
  }

  const elapsedMs = Math.max(0, Date.now() - meta.startedAtMs);
  const elapsedLabel = formatElapsed(elapsedMs);
  const title = agent.title?.trim() || meta.title;
  const roleName = roleLabelZh(meta.role);

  let message: string;
  if (meta.role === "reviewer") {
    const verdictText = gateVerdict ? `结论：**[GATE] ${gateVerdict}**` : "审查已结束";
    const archiveText = autoArchived ? "已自动归档该临时审官子代理" : "请手动执行 `/clean` 归档";
    message =
      outcome.kind === "completed"
        ? `${roleName}「${title}」已完成（耗时 ${elapsedLabel}），${verdictText}，${archiveText}。`
        : outcome.kind === "failed"
          ? `${roleName}「${title}」执行失败（耗时 ${elapsedLabel} · ${errorMessage || "unknown error"}），${archiveText}。`
          : `${roleName}「${title}」已取消（耗时 ${elapsedLabel}），${archiveText}。`;
  } else {
    message =
      outcome.kind === "completed"
        ? `${roleName}「${title}」已结算（耗时 ${elapsedLabel}），可核验产出后执行 \`/clean\` 归档。`
        : outcome.kind === "failed"
          ? `${roleName}「${title}」执行失败（耗时 ${elapsedLabel} · ${errorMessage || "unknown error"}），请查看日志。`
          : `${roleName}「${title}」已取消（耗时 ${elapsedLabel}）。`;
  }

  try {
    await hookCtx.paseo.agents.ref(meta.parentAgentId).timeline.append({
      type: "plugin",
      id: `smart-swarm-complete-${agent.id}`,
      kind: SMART_SWARM_COMPLETE_KIND,
      version: SMART_SWARM_TIMELINE_VERSION,
      data: {
        role: meta.role,
        childAgentId: agent.id,
        parentAgentId: meta.parentAgentId,
        title,
        outcome: outcome.kind,
        elapsedMs,
        summary,
        gateVerdict,
        autoArchived,
        message,
        errorMessage,
        completedAt: new Date().toISOString(),
      },
    });
  } catch {
    return {
      notified: false,
      parentAgentId: meta.parentAgentId,
      autoArchived,
      notificationStatus: null,
    };
  }

  const notifTitle =
    meta.role === "reviewer" && gateVerdict
      ? `[GATE] ${gateVerdict} · ${title}`
      : outcome.kind === "completed"
        ? `${roleName}已完成 · ${title}`
        : outcome.kind === "failed"
          ? `${roleName}失败 · ${title}`
          : `${roleName}已取消 · ${title}`;

  const notifBody = summary ? `${summary}（${elapsedLabel}）` : message;
  const notifRes = await sendPluginNotification(server, {
    title: notifTitle,
    body: notifBody,
    key: `smart-swarm-complete-${agent.id}`,
    open: { type: "agent", agentId: meta.parentAgentId },
  });

  return {
    notified: true,
    parentAgentId: meta.parentAgentId,
    autoArchived,
    notificationStatus: notifRes.status,
  };
}

export function registerDispatchHooks(server: PluginServerContext): () => void {
  const removeTurnHook = server.addHook("agent.turn.after", async (event, hookCtx) => {
    try {
      await handleManagedChildTurnAfter(event, hookCtx, server);
    } catch (err) {
      console.error("[smart-swarm] Unhandled error in turn.after dispatch hook:", err);
    }
  });

  const removeArchiveHook = server.addHook("agent.archive.after", async ({ agent }) => {
    childMetaById.delete(agent.id);
    lastCompletionSigByChild.delete(agent.id);
  });

  return () => {
    removeTurnHook();
    removeArchiveHook();
    childMetaById.clear();
    lastCompletionSigByChild.clear();
  };
}
