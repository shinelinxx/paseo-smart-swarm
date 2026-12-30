import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const SMART_SWARM_TIMELINE_VERSION = 1 as const;

export const SMART_SWARM_NOTICE_KIND = "smart-swarm.notice" as const;
export const SMART_SWARM_DISPATCH_KIND = "smart-swarm.dispatch" as const;
export const SMART_SWARM_COMPLETE_KIND = "smart-swarm.complete" as const;
export const SMART_SWARM_CLEAN_KIND = "smart-swarm.clean" as const;
export const SMART_SWARM_CONTEXT_WARNING_KIND = "smart-swarm.context-warning" as const;

export const ManagedChildRoleSchema = z.enum(["swarm-commander", "subagent", "reviewer"]);
export type ManagedChildRole = z.output<typeof ManagedChildRoleSchema>;

export const GateVerdictSchema = z.enum(["PASS", "CONCERNS", "VETO"]);
export type GateVerdict = z.output<typeof GateVerdictSchema>;

export const NoticeCardDataSchema = z.object({
  level: z.enum(["info", "warning"]),
  title: z.string().min(1),
  message: z.string().min(1),
});
export type NoticeCardData = z.output<typeof NoticeCardDataSchema>;

export const DispatchCardDataSchema = z.object({
  role: ManagedChildRoleSchema,
  childAgentId: z.string().min(1),
  parentAgentId: z.string().min(1),
  title: z.string().min(1),
  taskSummary: z.string().min(1),
  provider: z.string().min(1),
  thinkingOptionId: z.string().nullable().default(null),
  note: z.string().nullable().default(null),
  createdAt: z.string().min(1),
});
export type DispatchCardData = z.output<typeof DispatchCardDataSchema>;

export const CompleteCardDataSchema = z.object({
  role: ManagedChildRoleSchema,
  childAgentId: z.string().min(1),
  parentAgentId: z.string().min(1),
  title: z.string().min(1),
  outcome: z.enum(["completed", "failed", "canceled"]),
  elapsedMs: z.number().int().nonnegative().default(0),
  summary: z.string().nullable().default(null),
  gateVerdict: GateVerdictSchema.nullable().default(null),
  autoArchived: z.boolean().default(false),
  message: z.string().min(1),
  errorMessage: z.string().nullable().default(null),
  completedAt: z.string().min(1),
});
export type CompleteCardData = z.output<typeof CompleteCardDataSchema>;

export const CleanSummaryCardDataSchema = z.object({
  archivedCount: z.number().int().nonnegative(),
  runningCount: z.number().int().nonnegative(),
  failedCount: z.number().int().nonnegative().default(0),
  archivedTitles: z.array(z.string()).default([]),
  message: z.string().min(1),
});
export type CleanSummaryCardData = z.output<typeof CleanSummaryCardDataSchema>;

export const ContextWarningCardDataSchema = z.object({
  level: z.enum(["info", "warning"]),
  tier: z.enum(["soft", "hard"]),
  title: z.string().min(1),
  message: z.string().min(1),
  usedTokens: z.number().int().nonnegative(),
  thresholdTokens: z.number().int().positive(),
  percent: z.number().int().nonnegative().default(0),
});
export type ContextWarningCardData = z.output<typeof ContextWarningCardDataSchema>;

const BaseDispatchInputSchema = z.object({
  parentAgentId: z.string().min(1),
  workspaceId: z.string().optional(),
  cwd: z.string().optional(),
  args: z.string().default(""),
  provider: z.string().optional(),
  model: z.string().optional(),
  thinkingOptionId: z.string().optional(),
});

const BaseDispatchOutputSchema = z.object({
  mode: z.enum(["dispatched", "passthrough", "noop", "unavailable"]),
  childAgentId: z.string().nullable(),
  title: z.string().nullable(),
  provider: z.string().nullable().default(null),
  message: z.string(),
});

export const swarmDispatchRpc = defineRpc({
  name: "smart-swarm.swarm",
  input: BaseDispatchInputSchema,
  output: BaseDispatchOutputSchema,
});

export const subDispatchRpc = defineRpc({
  name: "smart-swarm.sub",
  input: BaseDispatchInputSchema,
  output: BaseDispatchOutputSchema,
});

export const reviewDispatchRpc = defineRpc({
  name: "smart-swarm.review",
  input: BaseDispatchInputSchema,
  output: BaseDispatchOutputSchema.extend({
    degraded: z.boolean().default(false),
  }),
});

export const cleanSubagentsRpc = defineRpc({
  name: "smart-swarm.clean",
  input: z.object({
    parentAgentId: z.string().min(1),
  }),
  output: z.object({
    archivedCount: z.number().int().nonnegative(),
    runningCount: z.number().int().nonnegative(),
    failedCount: z.number().int().nonnegative(),
    archivedIds: z.array(z.string()),
    message: z.string(),
  }),
});
