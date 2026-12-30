import type { PluginHandlerContext } from "@getpaseo/plugin/server";

export const SUPPORTED_ROUTING_PROVIDERS = [
  "codex",
  "antigravity",
  "claude",
  "opencode",
] as const;

export type RoutingProviderId = (typeof SUPPORTED_ROUTING_PROVIDERS)[number];

const DEFAULT_MODEL_BY_PROVIDER: Record<string, readonly string[]> = {
  antigravity: ["gemini-4-neon", "gemini-3-pro"],
  codex: ["gpt-6.3-astra", "gpt-5.3-codex", "gpt-5-codex"],
  claude: ["claude-sonnet-4-6", "claude-opus-4-6"],
  opencode: [],
};

const DEFAULT_REVIEW_THINKING_BY_PROVIDER: Record<string, string | undefined> = {
  codex: "medium",
  antigravity: "high",
  claude: "medium",
};

export function parseProviderSpec(spec?: string | null): {
  providerId: string;
  modelId: string | null;
} {
  const clean = (spec ?? "").trim();
  if (!clean) return { providerId: "", modelId: null };
  const slashIdx = clean.indexOf("/");
  if (slashIdx === -1) {
    return { providerId: clean.toLowerCase(), modelId: null };
  }
  const providerId = clean.slice(0, slashIdx).trim().toLowerCase();
  const modelId = clean.slice(slashIdx + 1).trim() || null;
  return { providerId, modelId };
}

export function composeProviderSpec(provider?: string | null, model?: string | null): string {
  const cleanProvider = (provider ?? "").trim();
  const cleanModel = (model ?? "").trim();
  if (!cleanProvider && !cleanModel) return "";
  if (!cleanModel) return cleanProvider;
  if (!cleanProvider) return cleanModel;
  if (cleanModel.toLowerCase().startsWith(`${cleanProvider.toLowerCase()}/`)) {
    return cleanModel;
  }
  return `${cleanProvider}/${cleanModel}`;
}

export function parseSubRoutingPrefix(rawArgs: string): {
  targetProviderId: RoutingProviderId | null;
  taskText: string;
} {
  const trimmed = rawArgs.trim();
  if (!trimmed) return { targetProviderId: null, taskText: "" };
  const match = trimmed.match(/^@([a-z0-9_-]+)(?:\s+([\s\S]*))?$/i);
  if (!match) {
    return { targetProviderId: null, taskText: trimmed };
  }
  const candidate = match[1].toLowerCase();
  if ((SUPPORTED_ROUTING_PROVIDERS as readonly string[]).includes(candidate)) {
    return {
      targetProviderId: candidate as RoutingProviderId,
      taskText: (match[2] ?? "").trim(),
    };
  }
  return { targetProviderId: null, taskText: trimmed };
}

export interface AvailableProviderEntry {
  provider: string;
  available: boolean;
}

export async function listHostProviders(
  paseo: PluginHandlerContext["paseo"],
): Promise<AvailableProviderEntry[] | null> {
  if (typeof paseo.providers?.listAvailable !== "function") {
    return null;
  }
  const res = await paseo.providers.listAvailable().catch(() => null);
  const list = res?.providers;
  if (!Array.isArray(list) || list.length === 0) return null;
  return list.map((p) => ({
    provider: String(p.provider).toLowerCase(),
    available: Boolean(p.available),
  }));
}

async function resolveProviderModelSpec(
  providerId: string,
  preferredModels: readonly string[],
  paseo: PluginHandlerContext["paseo"],
  cwd?: string,
): Promise<string> {
  const normalized = providerId.toLowerCase();
  if (typeof paseo.providers?.listModels === "function") {
    const modelsRes = await paseo.providers
      .listModels(normalized as never, cwd ? { cwd } : undefined)
      .catch(() => null);
    const models = (modelsRes as { models?: Array<{ id?: string }> } | null)?.models;
    if (Array.isArray(models) && models.length > 0) {
      const ids = models
        .map((m) => (typeof m?.id === "string" ? m.id.trim() : ""))
        .filter(Boolean);
      for (const preferred of preferredModels) {
        const hit = ids.find((id) => id.toLowerCase() === preferred.toLowerCase());
        if (hit) return composeProviderSpec(normalized, hit);
      }
      if (ids[0]) return composeProviderSpec(normalized, ids[0]);
    }
  }
  const fallbackModel = preferredModels[0];
  return fallbackModel ? composeProviderSpec(normalized, fallbackModel) : normalized;
}

export type SwarmExecutionMode = "native" | "simulated";

export type ProviderResolutionResult =
  | {
      ok: true;
      provider: string;
      thinkingOptionId?: string;
      degraded?: boolean;
      swarmMode?: SwarmExecutionMode;
      note?: string;
    }
  | { ok: false; reason: string };

export async function resolveProviderForSwarm(
  targetProviderId: RoutingProviderId | null,
  callerProvider: string | null | undefined,
  callerModel: string | null | undefined,
  callerThinking: string | undefined,
  paseo: PluginHandlerContext["paseo"],
  cwd?: string,
): Promise<ProviderResolutionResult> {
  const callerSpec = composeProviderSpec(callerProvider, callerModel);
  const { providerId: callerPid } = parseProviderSpec(callerSpec);
  const hostProviders = await listHostProviders(paseo);
  const isAvailableOnHost = (pid: string): boolean => {
    if (!hostProviders) return true;
    const found = hostProviders.find((p) => p.provider === pid);
    return Boolean(found?.available);
  };

  // 1. Explicit non-Antigravity target (e.g. /swarm @codex <task>) -> simulated Swarm via Paseo subagents
  if (targetProviderId && targetProviderId !== "antigravity") {
    if (!isAvailableOnHost(targetProviderId)) {
      return {
        ok: false,
        reason: `宿主机未检测到可用的 \`${targetProviderId}\` Provider，无法启动 \`@${targetProviderId}\` 模拟 Swarm 指挥官。`,
      };
    }
    const provider =
      targetProviderId === callerPid && callerSpec.includes("/")
        ? callerSpec
        : await resolveProviderModelSpec(
            targetProviderId,
            DEFAULT_MODEL_BY_PROVIDER[targetProviderId] ?? [],
            paseo,
            cwd,
          );
    const thinkingOptionId =
      targetProviderId === callerPid && callerThinking ? callerThinking : undefined;
    return {
      ok: true,
      provider,
      ...(thinkingOptionId ? { thinkingOptionId } : {}),
      swarmMode: "simulated",
      note: `按 \`@${targetProviderId}\` 启动 Paseo 子代理模拟 Swarm（\`${provider}\`）`,
    };
  }

  // 2. Native Antigravity path (default or explicit @antigravity)
  if (callerPid === "antigravity" && (!targetProviderId || targetProviderId === "antigravity")) {
    const provider = callerSpec.includes("/")
      ? callerSpec
      : await resolveProviderModelSpec(
          "antigravity",
          DEFAULT_MODEL_BY_PROVIDER.antigravity,
          paseo,
          cwd,
        );
    return {
      ok: true,
      provider,
      ...(callerThinking ? { thinkingOptionId: callerThinking } : {}),
      swarmMode: "native",
    };
  }

  if (isAvailableOnHost("antigravity")) {
    const provider = await resolveProviderModelSpec(
      "antigravity",
      DEFAULT_MODEL_BY_PROVIDER.antigravity,
      paseo,
      cwd,
    );
    return {
      ok: true,
      provider,
      thinkingOptionId: "medium",
      swarmMode: "native",
      note:
        targetProviderId === "antigravity"
          ? `已按 \`@antigravity\` 路由至原生 Swarm（\`${provider}\`）`
          : `已从 \`${callerPid || "unknown"}\` 自动路由至原生 Swarm（\`${provider}\`）`,
    };
  }

  if (targetProviderId === "antigravity") {
    return {
      ok: false,
      reason: "宿主机未检测到可用的 `antigravity` Provider，无法启动 `@antigravity` 原生 Swarm 指挥官。",
    };
  }

  // 3. Zero-tool graceful fallback when host has no Antigravity: simulate Swarm on an available provider
  const fallbackCandidates = [
    ...(callerPid && callerPid !== "antigravity" ? [callerPid] : []),
    "codex",
    "claude",
    "opencode",
  ].filter((pid, idx, arr) => arr.indexOf(pid) === idx);

  const chosenFallback = fallbackCandidates.find((pid) => isAvailableOnHost(pid)) ?? null;
  if (chosenFallback) {
    const provider =
      chosenFallback === callerPid && callerSpec.includes("/")
        ? callerSpec
        : await resolveProviderModelSpec(
            chosenFallback,
            DEFAULT_MODEL_BY_PROVIDER[chosenFallback] ?? [],
            paseo,
            cwd,
          );
    const thinkingOptionId =
      chosenFallback === callerPid && callerThinking ? callerThinking : undefined;
    return {
      ok: true,
      provider,
      ...(thinkingOptionId ? { thinkingOptionId } : {}),
      degraded: true,
      swarmMode: "simulated",
      note: `宿主机未检测到可用 \`antigravity\`，已降级为 Paseo 子代理模拟 Swarm（\`${provider}\`）`,
    };
  }

  return {
    ok: false,
    reason:
      "宿主机未检测到任何可用的 Provider（`antigravity` / `codex` / `claude` / `opencode`），无法启动 `/swarm` 指挥官。",
  };
}

export async function resolveAntigravityForSwarm(
  callerProvider: string | null | undefined,
  callerModel: string | null | undefined,
  callerThinking: string | undefined,
  paseo: PluginHandlerContext["paseo"],
  cwd?: string,
): Promise<ProviderResolutionResult> {
  return resolveProviderForSwarm(null, callerProvider, callerModel, callerThinking, paseo, cwd);
}

export async function resolveProviderForSub(
  targetProviderId: RoutingProviderId | null,
  callerProvider: string | null | undefined,
  callerModel: string | null | undefined,
  callerThinking: string | undefined,
  paseo: PluginHandlerContext["paseo"],
  cwd?: string,
): Promise<ProviderResolutionResult> {
  const callerSpec = composeProviderSpec(callerProvider, callerModel);
  const { providerId: callerPid } = parseProviderSpec(callerSpec);

  if (!targetProviderId || targetProviderId === callerPid) {
    if (!callerSpec) {
      return {
        ok: false,
        reason: "无法确定当前会话的 Provider，请通过 `@codex` / `@antigravity` 显式指定。",
      };
    }
    return {
      ok: true,
      provider: callerSpec,
      ...(callerThinking ? { thinkingOptionId: callerThinking } : {}),
    };
  }

  const hostProviders = await listHostProviders(paseo);
  if (hostProviders) {
    const match = hostProviders.find((p) => p.provider === targetProviderId);
    if (!match || !match.available) {
      return {
        ok: false,
        reason: `宿主机未检测到可用的 \`${targetProviderId}\` Provider，无法派发 \`@${targetProviderId}\` 子代理。`,
      };
    }
  }

  const provider = await resolveProviderModelSpec(
    targetProviderId,
    DEFAULT_MODEL_BY_PROVIDER[targetProviderId] ?? [],
    paseo,
    cwd,
  );
  return {
    ok: true,
    provider,
    note: `已按 \`@${targetProviderId}\` 路由至 \`${provider}\``,
  };
}

export async function resolveCrossFamilyReviewer(
  callerProvider: string | null | undefined,
  callerModel: string | null | undefined,
  callerThinking: string | undefined,
  paseo: PluginHandlerContext["paseo"],
  cwd?: string,
): Promise<ProviderResolutionResult> {
  const callerSpec = composeProviderSpec(callerProvider, callerModel);
  const { providerId: callerPid } = parseProviderSpec(callerSpec);

  const preferenceOrder: string[] =
    callerPid === "antigravity"
      ? ["codex", "claude", "opencode"]
      : callerPid === "codex"
        ? ["antigravity", "claude", "opencode"]
        : ["codex", "antigravity", "claude", "opencode"].filter((p) => p !== callerPid);

  const hostProviders = await listHostProviders(paseo);
  const availableSet = hostProviders
    ? new Set(hostProviders.filter((p) => p.available).map((p) => p.provider))
    : null;

  let chosenProviderId: string | null = null;
  if (availableSet) {
    chosenProviderId = preferenceOrder.find((p) => availableSet.has(p)) ?? null;
  } else {
    chosenProviderId = preferenceOrder[0] ?? null;
  }

  if (chosenProviderId) {
    const provider = await resolveProviderModelSpec(
      chosenProviderId,
      DEFAULT_MODEL_BY_PROVIDER[chosenProviderId] ?? [],
      paseo,
      cwd,
    );
    const thinkingOptionId = DEFAULT_REVIEW_THINKING_BY_PROVIDER[chosenProviderId];
    return {
      ok: true,
      provider,
      ...(thinkingOptionId ? { thinkingOptionId } : {}),
      degraded: false,
      note: `跨家族只读审官（主会话 \`${callerPid || "unknown"}\` → 审官 \`${provider}\`）`,
    };
  }

  // Graceful single-provider fallback
  if (callerSpec) {
    return {
      ok: true,
      provider: callerSpec,
      ...(callerThinking ? { thinkingOptionId: callerThinking } : {}),
      degraded: true,
      note: `宿主机仅检测到单一可用 Provider，已友好降级为同家族只读审官（\`${callerSpec}\`）`,
    };
  }

  return {
    ok: false,
    reason: "宿主机未检测到可用于 `/review` 的 Provider。",
  };
}
