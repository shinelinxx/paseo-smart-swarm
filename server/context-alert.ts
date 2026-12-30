import type {
  PluginHookContext,
  PluginHookEvents,
  PluginServerContext,
} from "@getpaseo/plugin/server";
import {
  SMART_SWARM_CONTEXT_WARNING_KIND,
  SMART_SWARM_TIMELINE_VERSION,
} from "../shared/contracts";
import {
  SMART_SWARM_ROLE_LABEL,
  inspectAgentSnapshot,
  setBoundedMap,
} from "./helpers";

const DEFAULT_WINDOW_MAX_TOKENS = 200_000;
const SOFT_RATIO = 0.7;
const HARD_RATIO = 0.85;
const MAX_TRACKED_AGENTS = 512;

interface ContextWarnState {
  softWarned: boolean;
  hardWarned: boolean;
}

const warnedByAgent = new Map<string, ContextWarnState>();

export function resetContextAlertStateForTests(): void {
  warnedByAgent.clear();
}

export interface ContextAlertDeps {
  getUsage?: (agentId: string) => Promise<{
    usedTokens: number;
    maxTokens?: number | null;
    role?: string | null;
  } | null>;
  nowMs?: () => number;
}

export interface ContextAlertResult {
  skipped: boolean;
  warnedTier: "soft" | "hard" | null;
  usedTokens: number | null;
  percent: number | null;
}

/**
 * 0-Token passive context window warning (~70% soft / ~85% hard) via `timeline.append`.
 * Never sends LLM prompts and never auto-rotates sessions.
 */
export async function handleContextAlertTurnAfter(
  event: PluginHookEvents["agent.turn.after"],
  hookCtx: PluginHookContext,
  deps?: ContextAlertDeps,
): Promise<ContextAlertResult> {
  const { agent } = event;
  if (agent.background) {
    return { skipped: true, warnedTier: null, usedTokens: null, percent: null };
  }

  const prev = warnedByAgent.get(agent.id) ?? { softWarned: false, hardWarned: false };
  if (prev.hardWarned) {
    return { skipped: false, warnedTier: null, usedTokens: null, percent: null };
  }

  let usedTokens: number | null = null;
  let maxTokens = DEFAULT_WINDOW_MAX_TOKENS;

  if (deps?.getUsage) {
    const usage = await deps.getUsage(agent.id).catch(() => null);
    if (!usage) {
      return { skipped: false, warnedTier: null, usedTokens: null, percent: null };
    }
    if (usage.role === "reviewer") {
      return { skipped: true, warnedTier: null, usedTokens: null, percent: null };
    }
    if (Number.isFinite(usage.usedTokens) && usage.usedTokens > 0) {
      usedTokens = Math.floor(usage.usedTokens);
    }
    if (
      typeof usage.maxTokens === "number" &&
      Number.isFinite(usage.maxTokens) &&
      usage.maxTokens > 0
    ) {
      maxTokens = Math.floor(usage.maxTokens);
    }
  } else {
    const snap = await inspectAgentSnapshot(agent.id, hookCtx.paseo);
    if (snap?.labels?.[SMART_SWARM_ROLE_LABEL] === "reviewer") {
      return { skipped: true, warnedTier: null, usedTokens: null, percent: null };
    }
    const liveUsed = snap?.lastUsage?.contextWindowUsedTokens;
    const liveMax = snap?.lastUsage?.contextWindowMaxTokens;
    if (typeof liveUsed === "number" && Number.isFinite(liveUsed) && liveUsed > 0) {
      usedTokens = Math.floor(liveUsed);
    }
    if (typeof liveMax === "number" && Number.isFinite(liveMax) && liveMax > 0) {
      maxTokens = Math.floor(liveMax);
    }
  }

  if (usedTokens === null) {
    return { skipped: false, warnedTier: null, usedTokens: null, percent: null };
  }

  const softThreshold = Math.round(maxTokens * SOFT_RATIO);
  const hardThreshold = Math.round(maxTokens * HARD_RATIO);
  const percent = Math.round((usedTokens / maxTokens) * 100);

  if (usedTokens < softThreshold) {
    return { skipped: false, warnedTier: null, usedTokens, percent };
  }

  const nowMs = (deps?.nowMs ?? Date.now)();
  const usedK = Math.round(usedTokens / 1000);
  const maxK = Math.round(maxTokens / 1000);

  const isHard = usedTokens >= hardThreshold;
  if (isHard && !prev.hardWarned) {
    const message = `当前会话上下文已使用约 **${usedK}K / ${maxK}K（${percent}%）**，已超过 85% 硬预警线。建议尽快执行 \`/compact\` 压缩上下文，避免触发冷缓存重放与延迟飙升。`;
    const ok = await hookCtx.paseo.agents
      .ref(agent.id)
      .timeline.append({
        type: "plugin",
        id: `smart-swarm-ctx-hard-${agent.id}-${nowMs}`,
        kind: SMART_SWARM_CONTEXT_WARNING_KIND,
        version: SMART_SWARM_TIMELINE_VERSION,
        data: {
          level: "warning",
          tier: "hard",
          title: `上下文硬预警（${percent}%）`,
          message,
          usedTokens,
          thresholdTokens: hardThreshold,
          percent,
        },
      })
      .then(() => true)
      .catch(() => false);
    if (ok) {
      setBoundedMap(warnedByAgent, agent.id, { softWarned: true, hardWarned: true }, MAX_TRACKED_AGENTS);
      return { skipped: false, warnedTier: "hard", usedTokens, percent };
    }
  } else if (!isHard && !prev.softWarned) {
    const message = `当前会话上下文已使用约 **${usedK}K / ${maxK}K（${percent}%）**，已超过 70% 软预警线。建议在当前子任务告一段落后执行 \`/compact\` 压缩上下文。`;
    const ok = await hookCtx.paseo.agents
      .ref(agent.id)
      .timeline.append({
        type: "plugin",
        id: `smart-swarm-ctx-soft-${agent.id}-${nowMs}`,
        kind: SMART_SWARM_CONTEXT_WARNING_KIND,
        version: SMART_SWARM_TIMELINE_VERSION,
        data: {
          level: "info",
          tier: "soft",
          title: `上下文软预警（${percent}%）`,
          message,
          usedTokens,
          thresholdTokens: softThreshold,
          percent,
        },
      })
      .then(() => true)
      .catch(() => false);
    if (ok) {
      setBoundedMap(
        warnedByAgent,
        agent.id,
        { softWarned: true, hardWarned: prev.hardWarned },
        MAX_TRACKED_AGENTS,
      );
      return { skipped: false, warnedTier: "soft", usedTokens, percent };
    }
  }

  return { skipped: false, warnedTier: null, usedTokens, percent };
}

export function registerContextAlertHooks(server: PluginServerContext): () => void {
  const removeTurnHook = server.addHook("agent.turn.after", async (event, hookCtx) => {
    try {
      await handleContextAlertTurnAfter(event, hookCtx);
    } catch (err) {
      console.error("[smart-swarm] Unhandled error in context-alert hook:", err);
    }
  });

  const removeArchiveHook = server.addHook("agent.archive.after", async ({ agent }) => {
    warnedByAgent.delete(agent.id);
  });

  return () => {
    removeTurnHook();
    removeArchiveHook();
    warnedByAgent.clear();
  };
}
