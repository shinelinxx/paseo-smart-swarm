import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import type {
  PluginHandlerContext,
  PluginHookContext,
  PluginServerContext,
} from "@getpaseo/plugin/server";
import contributeServer from "../index.server.ts";
import {
  SMART_SWARM_CLEAN_KIND,
  SMART_SWARM_COMPLETE_KIND,
  SMART_SWARM_CONTEXT_WARNING_KIND,
  SMART_SWARM_DISPATCH_KIND,
  SMART_SWARM_NOTICE_KIND,
  SMART_SWARM_TIMELINE_VERSION,
} from "../shared/contracts";
import {
  handleContextAlertTurnAfter,
  resetContextAlertStateForTests,
} from "../server/context-alert";
import {
  handleCleanSubagents,
  handleManagedChildTurnAfter,
  handleReviewDispatch,
  handleSubDispatch,
  handleSwarmDispatch,
  resetDispatchStateForTests,
} from "../server/dispatch";
import { SMART_SWARM_PARENT_LABEL, SMART_SWARM_ROLE_LABEL } from "../server/helpers";

interface MockAgentSnap {
  id: string;
  cwd?: string;
  title?: string | null;
  provider?: string;
  model?: string | null;
  thinkingOptionId?: string | null;
  status?: string;
  archivedAt?: string | null;
  parentAgentId?: string | null;
  labels?: Record<string, string>;
  backgroundWork?: { count: number };
  lastUsage?: {
    contextWindowUsedTokens?: number;
    contextWindowMaxTokens?: number;
  };
}

function createMockEnv(options?: {
  availableProviders?: Array<{ provider: string; available: boolean }>;
  modelsByProvider?: Record<string, Array<{ id: string }>>;
  agents?: MockAgentSnap[];
  lastMessageByAgent?: Record<string, string>;
  archiveThrowsFor?: Set<string>;
  notificationStatus?: "sent" | "suppressed" | "deduplicated" | "rate_limited";
}) {
  const createdCalls: Array<Record<string, unknown>> = [];
  const appendedItems: Array<{ agentId: string; item: Record<string, unknown> }> = [];
  const archivedIds: string[] = [];
  const sentNotifications: Array<Record<string, unknown>> = [];
  let createSeq = 0;

  const agentMap = new Map<string, MockAgentSnap>();
  for (const a of options?.agents ?? []) {
    agentMap.set(a.id, a);
  }

  const paseo = {
    providers: {
      async listAvailable() {
        return {
          providers: options?.availableProviders ?? [
            { provider: "antigravity", available: true },
            { provider: "codex", available: true },
            { provider: "claude", available: true },
          ],
        };
      },
      async listModels(provider: string) {
        const models = options?.modelsByProvider?.[provider] ?? [];
        return { models };
      },
    },
    agents: {
      async create(opts: Record<string, unknown>) {
        createdCalls.push(opts);
        createSeq++;
        return { id: `child-${createSeq}` };
      },
      async list() {
        return {
          entries: Array.from(agentMap.values()).map((agent) => ({ agent })),
        };
      },
      ref(agentId: string) {
        return {
          id: agentId,
          async refresh() {
            const found = agentMap.get(agentId);
            return found ? { agent: found } : null;
          },
          current() {
            return agentMap.get(agentId) ?? null;
          },
          async archive() {
            if (options?.archiveThrowsFor?.has(agentId)) {
              throw new Error("archive failed");
            }
            archivedIds.push(agentId);
            return { archivedAt: new Date().toISOString() };
          },
          timeline: {
            async append(item: Record<string, unknown>) {
              appendedItems.push({ agentId, item });
              return { seq: appendedItems.length, epoch: "e1" };
            },
            async refetch() {
              const msg = options?.lastMessageByAgent?.[agentId];
              if (!msg) return { entries: [] };
              return {
                entries: [{ item: { type: "assistant_message", text: msg } }],
              };
            },
          },
        };
      },
    },
  };

  const server = {
    notifications: {
      async send(payload: Record<string, unknown>) {
        sentNotifications.push(payload);
        return {
          status: options?.notificationStatus ?? "sent",
          ...(options?.notificationStatus === "suppressed" ? { reason: "focused" } : {}),
        };
      },
    },
  } as unknown as PluginServerContext;

  return {
    ctx: { paseo } as unknown as PluginHandlerContext,
    hookCtx: { paseo, signal: new AbortController().signal } as unknown as PluginHookContext,
    server,
    createdCalls,
    appendedItems,
    archivedIds,
    sentNotifications,
  };
}

// ── /swarm tests ─────────────────────────────────────────────────────────────

test("/swarm from root session dispatches attached swarm-commander and posts 0-Token dispatch card", async () => {
  resetDispatchStateForTests();
  const env = createMockEnv({
    agents: [
      {
        id: "root-1",
        cwd: "/tmp/demo-repo",
        provider: "antigravity",
        model: "gemini-4-neon",
        thinkingOptionId: "medium",
        parentAgentId: null,
        labels: {},
      },
    ],
  });

  const res = await handleSwarmDispatch(
    { parentAgentId: "root-1", args: "并行重构支付回调并补全单测" },
    env.ctx,
  );

  assert.equal(res.mode, "dispatched");
  assert.equal(res.childAgentId, "child-1");
  assert.equal(env.createdCalls.length, 1);

  const call = env.createdCalls[0];
  assert.equal(call.parent, "root-1");
  assert.equal(call.background, false);
  assert.equal(call.prompt, "/swarm 并行重构支付回调并补全单测");
  assert.deepEqual(call.labels, {
    [SMART_SWARM_ROLE_LABEL]: "swarm-commander",
    [SMART_SWARM_PARENT_LABEL]: "root-1",
  });
  assert.deepEqual(call.config, {
    provider: "antigravity/gemini-4-neon",
    modeId: "full-access",
    thinkingOptionId: "medium",
  });

  assert.equal(env.appendedItems.length, 1);
  assert.equal(env.appendedItems[0].item.kind, SMART_SWARM_DISPATCH_KIND);
  assert.equal(env.appendedItems[0].item.version, SMART_SWARM_TIMELINE_VERSION);
});

test("/swarm anti-nesting returns passthrough inside subagent or existing swarm-commander", async () => {
  resetDispatchStateForTests();
  const env = createMockEnv({
    agents: [
      { id: "sub-1", cwd: "/tmp/demo", parentAgentId: "root-1", labels: {} },
      {
        id: "cmd-1",
        cwd: "/tmp/demo",
        parentAgentId: null,
        labels: { [SMART_SWARM_ROLE_LABEL]: "swarm-commander" },
      },
    ],
  });

  const r1 = await handleSwarmDispatch({ parentAgentId: "sub-1", args: "nested" }, env.ctx);
  assert.equal(r1.mode, "passthrough");

  const r2 = await handleSwarmDispatch({ parentAgentId: "cmd-1", args: "nested" }, env.ctx);
  assert.equal(r2.mode, "passthrough");
  assert.equal(env.createdCalls.length, 0);
});

test("/swarm empty args posts 0-Token notice card without spawning child", async () => {
  resetDispatchStateForTests();
  const env = createMockEnv({
    agents: [{ id: "root-1", cwd: "/tmp/demo", provider: "antigravity", parentAgentId: null }],
  });

  const res = await handleSwarmDispatch({ parentAgentId: "root-1", args: "   " }, env.ctx);
  assert.equal(res.mode, "noop");
  assert.equal(env.createdCalls.length, 0);
  assert.equal(env.appendedItems.length, 1);
  assert.equal(env.appendedItems[0].item.kind, SMART_SWARM_NOTICE_KIND);
});

test("/swarm cross-provider auto-routes to antigravity, falls back to simulated Swarm when antigravity unavailable, and supports explicit @codex", async () => {
  resetDispatchStateForTests();
  // 1) Codex caller + antigravity available -> auto-routes to native Antigravity Swarm
  const okEnv = createMockEnv({
    availableProviders: [
      { provider: "codex", available: true },
      { provider: "antigravity", available: true },
    ],
    agents: [
      { id: "codex-root", cwd: "/tmp/demo", provider: "codex", model: "gpt-6.3-astra", parentAgentId: null },
    ],
  });

  const okRes = await handleSwarmDispatch({ parentAgentId: "codex-root", args: "多模块审计" }, okEnv.ctx);
  assert.equal(okRes.mode, "dispatched");
  assert.equal((okEnv.createdCalls[0].config as { provider: string }).provider, "antigravity/gemini-4-neon");
  assert.equal(okEnv.createdCalls[0].prompt, "/swarm 多模块审计");

  // 2) Host has no antigravity -> gracefully falls back to simulated Swarm on available codex
  const simFallbackEnv = createMockEnv({
    availableProviders: [
      { provider: "codex", available: true },
      { provider: "antigravity", available: false },
    ],
    agents: [
      { id: "codex-root", cwd: "/tmp/demo", provider: "codex", model: "gpt-6.3-astra", parentAgentId: null },
    ],
  });
  const simFallbackRes = await handleSwarmDispatch(
    { parentAgentId: "codex-root", args: "多模块审计" },
    simFallbackEnv.ctx,
  );
  assert.equal(simFallbackRes.mode, "dispatched");
  assert.equal((simFallbackEnv.createdCalls[0].config as { provider: string }).provider, "codex/gpt-6.3-astra");
  assert.match(String(simFallbackEnv.createdCalls[0].title), /^Swarm\(Sim\)/);
  assert.match(String(simFallbackEnv.createdCalls[0].prompt), /create_agent/);
  assert.match(String(simFallbackEnv.createdCalls[0].prompt), /worktree/);
  assert.match(String(simFallbackEnv.createdCalls[0].prompt), /archive_agent/);

  // 3) Explicit /swarm @codex even when antigravity IS available -> simulated Swarm on codex
  const explicitCodexRes = await handleSwarmDispatch(
    { parentAgentId: "codex-root", args: "@codex 并发重构认证层" },
    okEnv.ctx,
  );
  assert.equal(explicitCodexRes.mode, "dispatched");
  assert.equal((okEnv.createdCalls[1].config as { provider: string }).provider, "codex/gpt-6.3-astra");
  assert.match(String(okEnv.createdCalls[1].prompt), /并发重构认证层/);
  assert.match(String(okEnv.createdCalls[1].prompt), /Swarm Commander/);

  // 4) Explicit /swarm @codex with empty task -> noop usage card
  const emptyExplicitRes = await handleSwarmDispatch(
    { parentAgentId: "codex-root", args: "@codex   " },
    okEnv.ctx,
  );
  assert.equal(emptyExplicitRes.mode, "noop");

  // 5) No provider available at all -> unavailable warning card
  const unavailEnv = createMockEnv({
    availableProviders: [
      { provider: "codex", available: false },
      { provider: "antigravity", available: false },
      { provider: "claude", available: false },
    ],
    agents: [{ id: "codex-root", cwd: "/tmp/demo", provider: "codex", parentAgentId: null }],
  });
  const unavailRes = await handleSwarmDispatch({ parentAgentId: "codex-root", args: "多模块审计" }, unavailEnv.ctx);
  assert.equal(unavailRes.mode, "unavailable");
  assert.equal(unavailEnv.createdCalls.length, 0);
  assert.equal(unavailEnv.appendedItems[0].item.kind, SMART_SWARM_NOTICE_KIND);
});

test("/swarm completion waits for backgroundWork=0, emits idempotent card, and handles suppressed notification", async () => {
  resetDispatchStateForTests();
  const childSnap: MockAgentSnap = {
    id: "cmd-9",
    parentAgentId: "root-1",
    backgroundWork: { count: 2 },
    labels: {
      [SMART_SWARM_ROLE_LABEL]: "swarm-commander",
      [SMART_SWARM_PARENT_LABEL]: "root-1",
    },
  };
  const env = createMockEnv({
    agents: [childSnap],
    lastMessageByAgent: { "cmd-9": "全部 4 个分片已完成并通过测试。" },
    notificationStatus: "suppressed",
  });

  const event = {
    agent: {
      id: "cmd-9",
      workspaceId: "ws-1",
      parentAgentId: "root-1",
      provider: "antigravity",
      cwd: "/tmp/demo",
      title: "Swarm · 支付重构",
      background: false,
      metadata: {},
    },
    turnId: "t1",
    outcome: { kind: "completed" as const },
  };

  // Still running background workers -> suppressed
  const mid = await handleManagedChildTurnAfter(event, env.hookCtx, env.server);
  assert.equal(mid.notified, false);
  assert.equal(env.appendedItems.length, 0);
  assert.equal(env.sentNotifications.length, 0);

  // Workers done -> emit completion card + notification
  childSnap.backgroundWork = { count: 0 };
  const done = await handleManagedChildTurnAfter({ ...event, turnId: "t2" }, env.hookCtx, env.server);
  assert.equal(done.notified, true);
  assert.equal(done.notificationStatus, "suppressed");
  assert.equal(env.appendedItems.length, 1);
  assert.equal(env.appendedItems[0].item.id, "smart-swarm-complete-cmd-9");
  assert.equal(env.appendedItems[0].item.kind, SMART_SWARM_COMPLETE_KIND);
  assert.equal(env.sentNotifications.length, 1);
  assert.deepEqual(env.sentNotifications[0].open, { type: "agent", agentId: "root-1" });

  // Duplicate turn -> deduplicated
  const dup = await handleManagedChildTurnAfter({ ...event, turnId: "t3" }, env.hookCtx, env.server);
  assert.equal(dup.notified, false);
  assert.equal(env.appendedItems.length, 1);
  assert.equal(env.sentNotifications.length, 1);
});

// ── /sub tests ───────────────────────────────────────────────────────────────

test("/sub supports default provider inheritance, @codex routing prefix, and empty-args notice", async () => {
  resetDispatchStateForTests();
  const env = createMockEnv({
    availableProviders: [
      { provider: "antigravity", available: true },
      { provider: "codex", available: true },
    ],
    modelsByProvider: {
      codex: [{ id: "gpt-6.3-astra" }],
    },
    agents: [
      {
        id: "root-1",
        cwd: "/tmp/demo",
        provider: "antigravity",
        model: "gemini-4-neon",
        thinkingOptionId: "high",
        parentAgentId: null,
      },
    ],
  });

  // Empty args -> usage notice containing @codex example
  const emptyRes = await handleSubDispatch({ parentAgentId: "root-1", args: "" }, env.ctx);
  assert.equal(emptyRes.mode, "noop");
  assert.match(emptyRes.message, /@codex/);

  // Inherit caller provider/model/thinking
  const inheritRes = await handleSubDispatch(
    { parentAgentId: "root-1", args: "排查定时任务日志" },
    env.ctx,
  );
  assert.equal(inheritRes.mode, "dispatched");
  assert.deepEqual(env.createdCalls[0].config, {
    provider: "antigravity/gemini-4-neon",
    modeId: "full-access",
    thinkingOptionId: "high",
  });
  assert.equal(env.createdCalls[0].prompt, "排查定时任务日志");
  assert.deepEqual(env.createdCalls[0].labels, {
    [SMART_SWARM_ROLE_LABEL]: "subagent",
    [SMART_SWARM_PARENT_LABEL]: "root-1",
  });

  // @codex prefix routing
  const routedRes = await handleSubDispatch(
    { parentAgentId: "root-1", args: "@codex 排查日志中的 429 限流" },
    env.ctx,
  );
  assert.equal(routedRes.mode, "dispatched");
  assert.equal((env.createdCalls[1].config as { provider: string }).provider, "codex/gpt-6.3-astra");
  assert.equal(env.createdCalls[1].prompt, "排查日志中的 429 限流");
});

// ── /review tests ────────────────────────────────────────────────────────────

test("/review chooses cross-family provider, builds strict read-only prompt, and auto-archives on completion", async () => {
  resetDispatchStateForTests();
  const env = createMockEnv({
    availableProviders: [
      { provider: "antigravity", available: true },
      { provider: "codex", available: true },
    ],
    modelsByProvider: {
      codex: [{ id: "gpt-6.3-astra" }],
      antigravity: [{ id: "gemini-4-neon" }],
    },
    agents: [
      {
        id: "ag-root",
        cwd: "/tmp/demo",
        provider: "antigravity",
        model: "gemini-4-neon",
        parentAgentId: null,
      },
      {
        id: "codex-root",
        cwd: "/tmp/demo",
        provider: "codex",
        model: "gpt-6.3-astra",
        parentAgentId: null,
      },
    ],
    lastMessageByAgent: {
      "child-1": "[GATE] PASS\n未发现阻塞问题，所有边界与错误路径已覆盖。",
    },
  });

  // Antigravity caller -> Codex reviewer
  const r1 = await handleReviewDispatch({ parentAgentId: "ag-root", args: "PR #24" }, env.ctx);
  assert.equal(r1.mode, "dispatched");
  assert.equal(r1.degraded, false);
  assert.equal((env.createdCalls[0].config as { provider: string }).provider, "codex/gpt-6.3-astra");
  assert.match(String(env.createdCalls[0].prompt), /PR #24/);
  assert.match(String(env.createdCalls[0].prompt), /严禁修改/);
  assert.match(String(env.createdCalls[0].prompt), /\[GATE\] PASS/);

  // Codex caller -> Antigravity reviewer
  const r2 = await handleReviewDispatch({ parentAgentId: "codex-root", args: "" }, env.ctx);
  assert.equal(r2.mode, "dispatched");
  assert.equal(r2.degraded, false);
  assert.equal((env.createdCalls[1].config as { provider: string }).provider, "antigravity/gemini-4-neon");
  assert.match(String(env.createdCalls[1].prompt), /git diff/);

  // Completion of reviewer -> posts [GATE] PASS card + sends notification + auto-archives child-1
  const done = await handleManagedChildTurnAfter(
    {
      agent: {
        id: "child-1",
        workspaceId: "ws-1",
        parentAgentId: "ag-root",
        provider: "codex",
        cwd: "/tmp/demo",
        title: "Review · PR #24",
        background: false,
        metadata: {},
      },
      turnId: "rev-t1",
      outcome: { kind: "completed" },
    },
    env.hookCtx,
    env.server,
  );

  assert.equal(done.notified, true);
  assert.equal(done.autoArchived, true);
  assert.deepEqual(env.archivedIds, ["child-1"]);
  const completeCard = env.appendedItems.find((x) => x.item.kind === SMART_SWARM_COMPLETE_KIND);
  assert.ok(completeCard);
  const data = completeCard.item.data as { gateVerdict: string; autoArchived: boolean };
  assert.equal(data.gateVerdict, "PASS");
  assert.equal(data.autoArchived, true);
  assert.equal(env.sentNotifications.length, 1);
});

test("/review degrades gracefully when only a single provider is available", async () => {
  resetDispatchStateForTests();
  const env = createMockEnv({
    availableProviders: [{ provider: "antigravity", available: true }],
    agents: [
      {
        id: "ag-only",
        cwd: "/tmp/demo",
        provider: "antigravity",
        model: "gemini-4-neon",
        parentAgentId: null,
      },
    ],
  });

  const res = await handleReviewDispatch({ parentAgentId: "ag-only", args: "" }, env.ctx);
  assert.equal(res.mode, "dispatched");
  assert.equal(res.degraded, true);
  assert.equal(res.provider, "antigravity/gemini-4-neon");
  const cardData = env.appendedItems[0].item.data as { note: string | null };
  assert.match(cardData.note ?? "", /降级/);
});

// ── /clean tests ─────────────────────────────────────────────────────────────

test("/clean archives ONLY idle/closed/error direct children and NEVER kills running/initializing", async () => {
  resetDispatchStateForTests();
  const env = createMockEnv({
    agents: [
      { id: "c-idle", parentAgentId: "root-1", status: "idle", title: "Done 1", archivedAt: null },
      { id: "c-closed", parentAgentId: "root-1", status: "closed", title: "Done 2", archivedAt: null },
      { id: "c-error", parentAgentId: "root-1", status: "error", title: "Err 1", archivedAt: null },
      { id: "c-running", parentAgentId: "root-1", status: "running", title: "Busy 1", archivedAt: null },
      { id: "c-init", parentAgentId: "root-1", status: "initializing", title: "Starting 1", archivedAt: null },
      { id: "c-already", parentAgentId: "root-1", status: "idle", title: "Old", archivedAt: "2026-01-01T00:00:00Z" },
      { id: "other-parent-child", parentAgentId: "root-2", status: "idle", title: "Other", archivedAt: null },
    ],
  });

  const res = await handleCleanSubagents({ parentAgentId: "root-1" }, env.ctx);
  assert.equal(res.archivedCount, 3);
  assert.equal(res.runningCount, 2);
  assert.equal(res.failedCount, 0);
  assert.deepEqual(res.archivedIds, ["c-idle", "c-closed", "c-error"]);
  assert.deepEqual(env.archivedIds, ["c-idle", "c-closed", "c-error"]);
  assert.match(res.message, /已归档 3 个已完成子代理，保留 2 个运行中/);

  assert.equal(env.appendedItems.length, 1);
  assert.equal(env.appendedItems[0].item.kind, SMART_SWARM_CLEAN_KIND);
});

// ── Context alert tests ──────────────────────────────────────────────────────

test("0-Token context alert fires once at ~70% soft and once at ~85% hard, skips background & reviewer", async () => {
  resetContextAlertStateForTests();
  const env = createMockEnv();
  const baseEvent = {
    agent: {
      id: "main-1",
      workspaceId: "ws-1",
      parentAgentId: null,
      provider: "antigravity",
      cwd: "/tmp/demo",
      title: "Main",
      background: false,
      metadata: {},
    },
    turnId: "t1",
    outcome: { kind: "completed" as const },
  };

  // Below 70% -> no card
  const rLow = await handleContextAlertTurnAfter(baseEvent, env.hookCtx, {
    getUsage: async () => ({ usedTokens: 100_000, maxTokens: 200_000 }),
  });
  assert.equal(rLow.warnedTier, null);
  assert.equal(env.appendedItems.length, 0);

  // 72% -> soft card
  const rSoft = await handleContextAlertTurnAfter(baseEvent, env.hookCtx, {
    getUsage: async () => ({ usedTokens: 144_000, maxTokens: 200_000 }),
  });
  assert.equal(rSoft.warnedTier, "soft");
  assert.equal(env.appendedItems.length, 1);
  assert.equal(env.appendedItems[0].item.kind, SMART_SWARM_CONTEXT_WARNING_KIND);

  // Still 75% -> deduplicated
  const rSoftDup = await handleContextAlertTurnAfter(baseEvent, env.hookCtx, {
    getUsage: async () => ({ usedTokens: 150_000, maxTokens: 200_000 }),
  });
  assert.equal(rSoftDup.warnedTier, null);
  assert.equal(env.appendedItems.length, 1);

  // 86% -> hard card
  const rHard = await handleContextAlertTurnAfter(baseEvent, env.hookCtx, {
    getUsage: async () => ({ usedTokens: 172_000, maxTokens: 200_000 }),
  });
  assert.equal(rHard.warnedTier, "hard");
  assert.equal(env.appendedItems.length, 2);

  // Background agent -> skipped
  const rBg = await handleContextAlertTurnAfter(
    { ...baseEvent, agent: { ...baseEvent.agent, id: "bg-1", background: true } },
    env.hookCtx,
    { getUsage: async () => ({ usedTokens: 190_000, maxTokens: 200_000 }) },
  );
  assert.equal(rBg.skipped, true);
  assert.equal(env.appendedItems.length, 2);
});

// ── Hard Zero-Context & Hygiene Assertions ───────────────────────────────────

test("ZERO-CONTEXT HARD ASSERTION: server registers NO agent.open.before, NO tools, NO polling, NO hardcoded /Users/ paths", async () => {
  const hooks: string[] = [];
  const rpcs: string[] = [];
  const fakeServer = {
    addHook(name: string) {
      hooks.push(name);
      return () => {};
    },
    handle(contract: { name: string }) {
      rpcs.push(contract.name);
    },
  };

  const cleanup = contributeServer(fakeServer as unknown as PluginServerContext);
  try {
    assert.equal(hooks.includes("agent.open.before"), false, "MUST NOT register agent.open.before");
    assert.equal(hooks.includes("agent.create.before"), false, "MUST NOT register agent.create.before");
    for (const h of hooks) {
      assert.ok(
        h === "agent.turn.after" || h === "agent.archive.after",
        `Unexpected hook registered: ${h}`,
      );
    }
    assert.deepEqual(
      rpcs.sort(),
      ["smart-swarm.clean", "smart-swarm.review", "smart-swarm.sub", "smart-swarm.swarm"],
    );
  } finally {
    await cleanup?.();
  }

  // Validate Paseo strict client/server PluginIdSchema for all timeline kinds (lowercase letters, digits, dashes only — NO dots)
  const PASEO_ID_RE = /^[a-z][a-z0-9-]*$/;
  for (const kind of [
    SMART_SWARM_NOTICE_KIND,
    SMART_SWARM_DISPATCH_KIND,
    SMART_SWARM_COMPLETE_KIND,
    SMART_SWARM_CLEAN_KIND,
    SMART_SWARM_CONTEXT_WARNING_KIND,
  ]) {
    assert.match(kind, PASEO_ID_RE, `Timeline kind must match Paseo PluginIdSchema: ${kind}`);
  }

  // Scan all non-test source files for forbidden patterns
  const rootDir = path.resolve(import.meta.dirname, "..");
  const sourceFiles = [
    path.join(rootDir, "index.server.ts"),
    path.join(rootDir, "index.client.tsx"),
    ...(await readdir(path.join(rootDir, "server"))).map((f) => path.join(rootDir, "server", f)),
    ...(await readdir(path.join(rootDir, "shared"))).map((f) => path.join(rootDir, "shared", f)),
  ];

  for (const file of sourceFiles) {
    const content = await readFile(file, "utf8");
    assert.equal(/\/Users\//.test(content), false, `Hardcoded /Users/ path in ${file}`);
    assert.equal(/\bsetInterval\s*\(/.test(content), false, `Polling setInterval in ${file}`);
    assert.equal(/\bdefineAgentTool\b/.test(content), false, `Agent tool injection in ${file}`);
    assert.equal(/agent\.open\.before/.test(content) && !/\/\/.*agent\.open\.before/.test(content), false, `agent.open.before in ${file}`);
  }
});
