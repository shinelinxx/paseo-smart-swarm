import React from "react";
import { StyleSheet, Text, View } from "react-native";
import type {
  PluginClientContext,
  PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import { Markdown } from "@getpaseo/plugin/client/ui";
import {
  SMART_SWARM_CLEAN_KIND,
  SMART_SWARM_COMPLETE_KIND,
  SMART_SWARM_CONTEXT_WARNING_KIND,
  SMART_SWARM_DISPATCH_KIND,
  SMART_SWARM_NOTICE_KIND,
  SMART_SWARM_TIMELINE_VERSION,
  CleanSummaryCardDataSchema,
  CompleteCardDataSchema,
  ContextWarningCardDataSchema,
  DispatchCardDataSchema,
  NoticeCardDataSchema,
  cleanSubagentsRpc,
  reviewDispatchRpc,
  subDispatchRpc,
  swarmDispatchRpc,
  type CleanSummaryCardData,
  type CompleteCardData,
  type ContextWarningCardData,
  type DispatchCardData,
  type ManagedChildRole,
  type NoticeCardData,
} from "./shared/contracts";

function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

function roleBadgeTitle(role: ManagedChildRole): string {
  if (role === "swarm-commander") return "Swarm 指挥官";
  if (role === "reviewer") return "跨家族只读审官";
  return "异步子代理";
}

function NoticeCard({ item, theme }: PluginTimelineItemProps<NoticeCardData>) {
  const { title, message, level } = item.data;
  const isWarn = level === "warning";
  const accent = isWarn ? theme.colors.statusWarning : theme.colors.accent;

  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: theme.colors.surface1,
          borderColor: accent,
        },
      ]}
    >
      <Text style={[styles.title, { color: accent }]}>{title}</Text>
      <Markdown>{message}</Markdown>
    </View>
  );
}

function DispatchCard({ item, theme }: PluginTimelineItemProps<DispatchCardData>) {
  const { role, title, childAgentId, provider, thinkingOptionId, taskSummary, note } = item.data;
  const icon = role === "swarm-commander" ? "🚀" : role === "reviewer" ? "🔍" : "⚡";
  const modelLine = thinkingOptionId ? `\`${provider}\` · \`${thinkingOptionId}\`` : `\`${provider}\``;
  const lines = [
    `任务：**${taskSummary}**`,
    `子会话：\`${childAgentId}\`（${modelLine} · \`full-access\`）`,
    ...(note ? [`说明：${note}`] : []),
  ];

  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.accent,
        },
      ]}
    >
      <Text style={[styles.title, { color: theme.colors.accent }]}>
        {`${icon} 已派发${roleBadgeTitle(role)} · ${title}`}
      </Text>
      <Markdown>{lines.join("\n")}</Markdown>
    </View>
  );
}

function CompleteCard({ item, theme }: PluginTimelineItemProps<CompleteCardData>) {
  const { role, title, outcome, elapsedMs, summary, gateVerdict, autoArchived, message, childAgentId } =
    item.data;
  const isFailed = outcome === "failed" || gateVerdict === "VETO";
  const isWarn = gateVerdict === "CONCERNS" || outcome === "canceled";
  const accent = isFailed
    ? theme.colors.statusDanger
    : isWarn
      ? theme.colors.statusWarning
      : theme.colors.statusSuccess;

  const prefix = isFailed
    ? "⚠️"
    : outcome === "canceled"
      ? "⏹️"
      : role === "reviewer" && gateVerdict
        ? `[GATE] ${gateVerdict} ·`
        : "✅";

  const metaParts = [
    `终态：\`${outcome}\``,
    `耗时：\`${formatElapsed(elapsedMs)}\``,
    `子会话：\`${childAgentId}\``,
    ...(autoArchived ? ["已自动归档"] : []),
  ];
  const body = summary
    ? `${message}\n\n> ${summary}\n\n${metaParts.join(" · ")}`
    : `${message}\n\n${metaParts.join(" · ")}`;

  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: theme.colors.surface1,
          borderColor: accent,
        },
      ]}
    >
      <Text style={[styles.title, { color: accent }]}>
        {`${prefix} ${roleBadgeTitle(role)} · ${title}`}
      </Text>
      <Markdown>{body}</Markdown>
    </View>
  );
}

function CleanSummaryCard({ item, theme }: PluginTimelineItemProps<CleanSummaryCardData>) {
  const { archivedCount, runningCount, archivedTitles, message } = item.data;
  const listBlock =
    archivedTitles.length > 0
      ? `\n\n已归档列表：\n${archivedTitles.map((t) => `- ${t}`).join("\n")}`
      : "";
  const accent = archivedCount > 0 ? theme.colors.statusSuccess : theme.colors.foregroundMuted;

  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
        },
      ]}
    >
      <Text style={[styles.title, { color: accent }]}>
        {`🧹 子代理清理 · 归档 ${archivedCount} / 运行中 ${runningCount}`}
      </Text>
      <Markdown>{`${message}${listBlock}`}</Markdown>
    </View>
  );
}

function ContextWarningCard({ item, theme }: PluginTimelineItemProps<ContextWarningCardData>) {
  const { title, message, level } = item.data;
  const accent = level === "warning" ? theme.colors.statusWarning : theme.colors.accent;

  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: theme.colors.surface1,
          borderColor: accent,
        },
      ]}
    >
      <Text style={[styles.title, { color: accent }]}>{`🧠 ${title}`}</Text>
      <Markdown>{message}</Markdown>
    </View>
  );
}

export default function contribute(client: PluginClientContext) {
  const removeSwarmCmd = client.addSlashCommand({
    name: "swarm",
    context: "agent",
    description:
      "派发挂载 Swarm 指挥官子代理（默认路由 Antigravity 原生 Swarm；无 agy 或显式 @codex/@claude 时降级为 Paseo 子代理模拟）",
    argumentHint: "[@provider] <任务描述>",
    async onSubmit(ctx) {
      const trimmedArgs = ctx.args.trim();
      const rawPrompt = trimmedArgs ? `/swarm ${trimmedArgs}` : "/swarm";

      if (Boolean(ctx.agent.parentAgentId)) {
        await ctx.paseo.agents.ref(ctx.agent.id).send(rawPrompt);
        return;
      }

      const result = await ctx.rpc(swarmDispatchRpc, {
        parentAgentId: ctx.agent.id,
        workspaceId: ctx.agent.workspaceId,
        cwd: ctx.agent.cwd,
        args: trimmedArgs,
        provider: ctx.agent.provider,
        model: ctx.agent.model ?? undefined,
        thinkingOptionId: ctx.agent.thinkingOptionId ?? undefined,
      });

      if (result.mode === "passthrough") {
        await ctx.paseo.agents.ref(ctx.agent.id).send(rawPrompt);
      }
    },
  });

  const removeSubCmd = client.addSlashCommand({
    name: "sub",
    context: "agent",
    description: "一键派发挂载异步子代理（支持 @codex / @antigravity / @claude / @opencode 前缀）",
    argumentHint: "[@provider] <任务描述>",
    async onSubmit(ctx) {
      await ctx.rpc(subDispatchRpc, {
        parentAgentId: ctx.agent.id,
        workspaceId: ctx.agent.workspaceId,
        cwd: ctx.agent.cwd,
        args: ctx.args.trim(),
        provider: ctx.agent.provider,
        model: ctx.agent.model ?? undefined,
        thinkingOptionId: ctx.agent.thinkingOptionId ?? undefined,
      });
    },
  });

  const removeReviewCmd = client.addSlashCommand({
    name: "review",
    context: "agent",
    description: "一键拉起跨家族只读审官输出 [GATE] 结论并在完工后自动归档",
    argumentHint: "[PR/分支/目标]",
    async onSubmit(ctx) {
      await ctx.rpc(reviewDispatchRpc, {
        parentAgentId: ctx.agent.id,
        workspaceId: ctx.agent.workspaceId,
        cwd: ctx.agent.cwd,
        args: ctx.args.trim(),
        provider: ctx.agent.provider,
        model: ctx.agent.model ?? undefined,
        thinkingOptionId: ctx.agent.thinkingOptionId ?? undefined,
      });
    },
  });

  const removeCleanCmd = client.addSlashCommand({
    name: "clean",
    context: "agent",
    description: "一键归档当前主会话下已完成/终止的直接子代理（绝不误杀运行中子代理）",
    argumentHint: "",
    async onSubmit(ctx) {
      await ctx.rpc(cleanSubagentsRpc, {
        parentAgentId: ctx.agent.id,
      });
    },
  });

  const removeNoticeRenderer = client.addTimelineRenderer({
    kind: SMART_SWARM_NOTICE_KIND,
    version: SMART_SWARM_TIMELINE_VERSION,
    schema: NoticeCardDataSchema,
    Component: NoticeCard,
  });

  const removeDispatchRenderer = client.addTimelineRenderer({
    kind: SMART_SWARM_DISPATCH_KIND,
    version: SMART_SWARM_TIMELINE_VERSION,
    schema: DispatchCardDataSchema,
    Component: DispatchCard,
  });

  const removeCompleteRenderer = client.addTimelineRenderer({
    kind: SMART_SWARM_COMPLETE_KIND,
    version: SMART_SWARM_TIMELINE_VERSION,
    schema: CompleteCardDataSchema,
    Component: CompleteCard,
  });

  const removeCleanRenderer = client.addTimelineRenderer({
    kind: SMART_SWARM_CLEAN_KIND,
    version: SMART_SWARM_TIMELINE_VERSION,
    schema: CleanSummaryCardDataSchema,
    Component: CleanSummaryCard,
  });

  const removeContextRenderer = client.addTimelineRenderer({
    kind: SMART_SWARM_CONTEXT_WARNING_KIND,
    version: SMART_SWARM_TIMELINE_VERSION,
    schema: ContextWarningCardDataSchema,
    Component: ContextWarningCard,
  });

  return () => {
    removeSwarmCmd();
    removeSubCmd();
    removeReviewCmd();
    removeCleanCmd();
    removeNoticeRenderer();
    removeDispatchRenderer();
    removeCompleteRenderer();
    removeCleanRenderer();
    removeContextRenderer();
  };
}

const styles = StyleSheet.create({
  card: {
    borderRadius: 8,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 8,
    marginVertical: 4,
    gap: 4,
  },
  title: {
    fontSize: 12,
    fontWeight: "600",
  },
});
