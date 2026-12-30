import type {
  PluginHandlerContext,
  PluginHookContext,
  PluginServerContext,
} from "@getpaseo/plugin/server";
import {
  SMART_SWARM_NOTICE_KIND,
  SMART_SWARM_TIMELINE_VERSION,
  type GateVerdict,
} from "../shared/contracts";

export const SMART_SWARM_ROLE_LABEL = "smart-swarm/role" as const;
export const SMART_SWARM_PARENT_LABEL = "smart-swarm/parent" as const;

export function setBoundedMap<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  maxSize: number,
): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxSize) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) {
      map.delete(oldest);
    }
  }
  map.set(key, value);
}

export function summarizeText(raw: string, maxLen = 40, fallback = "异步任务"): string {
  const singleLine = raw.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
  if (!singleLine) return fallback;
  if (singleLine.length <= maxLen) return singleLine;
  return `${singleLine.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

export function extractGateVerdict(text: string | null | undefined): GateVerdict | null {
  if (!text) return null;
  const m = text.match(/\[GATE\]\s*(PASS|CONCERNS|VETO)\b/i);
  if (!m) return null;
  return m[1].toUpperCase() as GateVerdict;
}

export interface AgentInspection {
  id: string;
  parentAgentId: string | null;
  cwd: string | null;
  provider: string | null;
  model: string | null;
  thinkingOptionId: string | null;
  status: string | null;
  archivedAt: string | null;
  backgroundWorkCount: number;
  labels: Readonly<Record<string, string>>;
  lastUsage: {
    contextWindowUsedTokens?: number;
    contextWindowMaxTokens?: number;
  } | null;
}

function normalizeSnapshot(
  agentId: string,
  snap: Record<string, unknown>,
): AgentInspection {
  const labels = (snap.labels ?? {}) as Readonly<Record<string, string>>;
  const rawParent =
    (typeof snap.parentAgentId === "string" && snap.parentAgentId) ||
    labels[SMART_SWARM_PARENT_LABEL] ||
    null;
  const bg = snap.backgroundWork as { count?: number } | undefined;
  const lastUsage = (snap.lastUsage ?? null) as AgentInspection["lastUsage"];
  return {
    id: agentId,
    parentAgentId: rawParent,
    cwd: typeof snap.cwd === "string" ? snap.cwd : null,
    provider: typeof snap.provider === "string" ? snap.provider : null,
    model: typeof snap.model === "string" ? snap.model : null,
    thinkingOptionId: typeof snap.thinkingOptionId === "string" ? snap.thinkingOptionId : null,
    status: typeof snap.status === "string" ? snap.status : null,
    archivedAt: typeof snap.archivedAt === "string" ? snap.archivedAt : null,
    backgroundWorkCount: typeof bg?.count === "number" ? bg.count : 0,
    labels,
    lastUsage,
  };
}

export async function inspectAgentSnapshot(
  agentId: string,
  paseo: PluginHandlerContext["paseo"],
): Promise<AgentInspection | null> {
  try {
    const ref = paseo.agents.ref(agentId);
    const refreshed = await ref.refresh().catch(() => null);
    const snap = refreshed?.agent ?? ref.current?.() ?? null;
    if (snap) {
      return normalizeSnapshot(agentId, snap as unknown as Record<string, unknown>);
    }
  } catch {
    // fall through
  }

  try {
    const listRes = await paseo.agents.list({ scope: "active" });
    const found = listRes.entries.find((e) => e.agent.id === agentId)?.agent;
    if (found) {
      return normalizeSnapshot(agentId, found as unknown as Record<string, unknown>);
    }
  } catch {
    // ignore
  }
  return null;
}

export async function extractLastAssistantMessage(
  agentId: string,
  paseo: PluginHookContext["paseo"],
  maxLen = 220,
): Promise<string | null> {
  try {
    const ref = paseo.agents.ref(agentId);
    if (typeof ref.timeline?.refetch !== "function") return null;
    const page = await ref.timeline
      .refetch({ direction: "tail", limit: 4, wholeTurns: true })
      .catch(() => null);
    const msgs = (page?.entries ?? [])
      .map((e) => e.item)
      .filter(
        (item): item is Extract<typeof item, { type: "assistant_message" }> =>
          item.type === "assistant_message",
      )
      .map((item) => item.text.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim())
      .filter(Boolean);
    const last = msgs[msgs.length - 1];
    if (!last) return null;
    return last.length <= maxLen ? last : `${last.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
  } catch {
    return null;
  }
}

export async function appendNoticeCard(
  paseo: PluginHandlerContext["paseo"],
  agentId: string,
  payload: { id: string; level: "info" | "warning"; title: string; message: string },
): Promise<void> {
  await paseo.agents
    .ref(agentId)
    .timeline.append({
      type: "plugin",
      id: payload.id,
      kind: SMART_SWARM_NOTICE_KIND,
      version: SMART_SWARM_TIMELINE_VERSION,
      data: {
        level: payload.level,
        title: payload.title,
        message: payload.message,
      },
    })
    .catch((err) => {
      console.error("[smart-swarm] appendNoticeCard timeline.append failed:", err);
    });
}

export interface PluginNotificationPayload {
  title: string;
  body: string;
  key?: string;
  open?: { type: "agent"; agentId: string };
}

export interface PluginNotificationResult {
  status: "sent" | "suppressed" | "deduplicated" | "rate_limited" | "unavailable";
  reason?: string;
}

interface ServerWithNotifications {
  notifications?: {
    send(payload: PluginNotificationPayload): Promise<PluginNotificationResult>;
  };
}

export async function sendPluginNotification(
  server: PluginServerContext | null | undefined,
  payload: PluginNotificationPayload,
): Promise<PluginNotificationResult> {
  const notifier = (server as unknown as ServerWithNotifications | null | undefined)?.notifications;
  if (!notifier || typeof notifier.send !== "function") {
    return { status: "unavailable" };
  }
  try {
    const res = await notifier.send(payload);
    if (res && typeof res.status === "string") {
      return res;
    }
    return { status: "sent" };
  } catch {
    return { status: "unavailable" };
  }
}
