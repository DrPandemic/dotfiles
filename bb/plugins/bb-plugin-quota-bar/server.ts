import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { hostContract, MAX_LOOKBACK_MS, type SessionRow, type UsageRow } from "./contract";
import { addCounts, costUsd, emptyCounts, type TokenCounts } from "./pricing";
import {
  estimateKey,
  MONTH_LABEL,
  rpcContract,
  windowSchema,
  type Credits,
  type Estimate,
  type Quota,
  type ThreadCost,
} from "./rpc";

const usageSchema = z.object({
  machines: z.array(
    z.object({
      id: z.string(),
      displayName: z.string().nullish(),
      status: z.string(),
      providers: z.array(
        z.object({
          providerId: z.string(),
          usage: z
            .object({
              status: z.string(),
              planLabel: z.string().nullish(),
              windows: z.array(windowSchema).optional(),
            })
            .nullable(),
        }),
      ),
    }),
  ),
});

const PROVIDER_IDS = { anthropic: "claude-code", openai: "codex" } as const;

const OPENROUTER_CREDITS_URL = "https://openrouter.ai/api/v1/credits";
const OPENROUTER_KEY_URL = "https://openrouter.ai/api/v1/key";
const CREDITS_TTL_MS = 60_000;

let creditsCache: { at: number; value: Credits } | null = null;

/**
 * Read the OpenRouter credential Pi is authenticated with: an explicit env
 * override first, then Pi's own auth store (OAuth access token or API key) at
 * ~/.pi/agent/auth.json. This mirrors what Pi shows in its footer.
 */
async function readPiOpenRouterKey(): Promise<string | null> {
  const fromEnv = process.env.OPENROUTER_API_KEY?.trim();
  if (fromEnv) return fromEnv;
  try {
    const raw = await readFile(join(homedir(), ".pi", "agent", "auth.json"), "utf8");
    const parsed = JSON.parse(raw) as { openrouter?: Record<string, unknown> };
    const entry = parsed.openrouter;
    if (entry === undefined || entry === null) return null;
    for (const field of ["access", "key", "apiKey"]) {
      const value = entry[field];
      if (typeof value === "string" && value.trim().length > 0) return value.trim();
    }
  } catch {
    // No Pi auth file, or it is unreadable/not JSON: report no credits.
  }
  return null;
}

async function fetchOpenRouterCredits(signal: AbortSignal): Promise<Credits> {
  const apiKey = await readPiOpenRouterKey();
  if (apiKey === null) return null;
  const headers = { authorization: `Bearer ${apiKey}` };
  try {
    const response = await fetch(OPENROUTER_CREDITS_URL, { headers, signal });
    if (response.ok) {
      const body = (await response.json()) as {
        data?: { total_credits?: unknown; total_usage?: unknown };
      };
      const total = body.data?.total_credits;
      const usage = body.data?.total_usage;
      if (typeof total === "number" && typeof usage === "number") {
        return { remaining: total - usage, total, usage };
      }
    }
  } catch {
    // Fall through to the key-level endpoint below.
  }
  try {
    const response = await fetch(OPENROUTER_KEY_URL, { headers, signal });
    if (!response.ok) return null;
    const body = (await response.json()) as { data?: { limit_remaining?: unknown } };
    const remaining = body.data?.limit_remaining;
    if (typeof remaining === "number") return { remaining, total: null, usage: null };
  } catch {
    // Ignore: the panel reports credits as unavailable.
  }
  return null;
}

async function openRouterCredits(force: boolean): Promise<Credits> {
  const now = Date.now();
  if (!force && creditsCache !== null && now - creditsCache.at < CREDITS_TTL_MS) {
    return creditsCache.value;
  }
  const value = await fetchOpenRouterCredits(AbortSignal.timeout(15_000));
  creditsCache = { at: now, value };
  return value;
}

const HOUR_MS = 60 * 60 * 1000;

/** Length of a quota window from its label, or null when unknown. */
function windowDurationMs(label: string): number | null {
  if (/five-hour|5-hour|\b5h\b/i.test(label)) return 5 * HOUR_MS;
  if (/weekly|7-day|seven-day/i.test(label)) return 7 * 24 * HOUR_MS;
  return null;
}

const normalize = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, "");

/** "Weekly · Fable" only counts models whose id contains "fable". */
function modelFilter(label: string): (model: string) => boolean {
  const scope = label.split("·")[1];
  const needle = scope === undefined ? "" : normalize(scope);
  return needle === "" ? () => true : (model) => normalize(model).includes(needle);
}

function summarize(rows: UsageRow[]): Estimate {
  const byModel = new Map<string, { counts: TokenCounts; cost: number | null }>();
  for (const row of rows) {
    const entry = byModel.get(row.model) ?? { counts: emptyCounts(), cost: 0 };
    addCounts(entry.counts, row.counts);
    const cost = costUsd(row.model, row.fast, row.counts);
    entry.cost = cost === null || entry.cost === null ? null : entry.cost + cost;
    byModel.set(row.model, entry);
  }
  const estimate: Estimate = {
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    unpricedModels: [],
    models: [],
  };
  for (const [model, { counts, cost }] of byModel) {
    const input = counts.input + counts.cacheRead + counts.cacheWrite5m + counts.cacheWrite1h;
    estimate.inputTokens += input;
    estimate.cacheReadTokens += counts.cacheRead;
    estimate.cacheWriteTokens += counts.cacheWrite5m + counts.cacheWrite1h;
    estimate.outputTokens += counts.output;
    if (cost === null) estimate.unpricedModels.push(model);
    else estimate.costUsd += cost;
    estimate.models.push({ model, inputTokens: input, outputTokens: counts.output, costUsd: cost });
  }
  estimate.models.sort((a, b) => (b.costUsd ?? 0) - (a.costUsd ?? 0));
  return estimate;
}

export default async function plugin(bb: BbPluginApi) {
  const host = bb.hosts.experimental_client({ contract: hostContract });

  const fetchUsage = (force: boolean) =>
    bb.sdk.plugins.callRpc({
      pluginId: "bb--provider-usage",
      method: "getUsage",
      input: {
        force,
        machineIds: null,
        providerIds: Object.values(PROVIDER_IDS),
        maxAgeMs: 60_000,
      },
      outputSchema: usageSchema,
      signal: AbortSignal.timeout(45_000),
    });

  // Provider session ids per thread, from its `thread/identity` events. A
  // thread gets a new id when its agent starts a fresh session, so this is
  // dropped whenever the thread goes idle.
  const sessionsByThread = new Map<string, Promise<string[]>>();
  const threadSessions = (threadId: string): Promise<string[]> => {
    let sessions = sessionsByThread.get(threadId);
    if (sessions === undefined) {
      sessions = (async () => {
        const ids = new Set<string>();
        let beforeSeq: string | undefined;
        // Pages are capped at 100 events; a long thread can log more.
        for (let page = 0; page < 50; page += 1) {
          const rows = await bb.sdk.threads.events.list({
            threadId,
            types: ["thread/identity"],
            order: "desc",
            limit: "100",
            ...(beforeSeq === undefined ? {} : { beforeSeq }),
          });
          for (const row of rows) {
            const id = (row.data as { providerThreadId?: unknown }).providerThreadId;
            if (typeof id === "string" && id !== "") ids.add(id);
          }
          if (rows.length < 100) break;
          beforeSeq = String(Math.min(...rows.map((row) => row.seq)));
        }
        return [...ids];
      })()
        .catch((cause: unknown) => {
          bb.log.warn(
            `Sessions of ${threadId} unavailable: ${cause instanceof Error ? cause.message : String(cause)}`,
          );
          sessionsByThread.delete(threadId);
          return [];
        });
      sessionsByThread.set(threadId, sessions);
    }
    return sessions;
  };

  bb.events.on("thread.idle", ({ thread }) => {
    sessionsByThread.delete(thread.id);
  });

  async function threadCosts(threadIds: string[]): Promise<Record<string, ThreadCost | null>> {
    const sessions = new Map<string, string[]>();
    // Bounded fan-out: the first sidebar load asks for every visible thread.
    const queue = [...threadIds];
    await Promise.all(
      Array.from({ length: 8 }, async () => {
        for (let id = queue.shift(); id !== undefined; id = queue.shift()) sessions.set(id, await threadSessions(id));
      }),
    );
    const sessionIds = [...new Set([...sessions.values()].flat())];
    const rowsBySession = new Map<string, SessionRow[]>();
    if (sessionIds.length > 0) {
      // The logs live on whichever machine ran the thread: ask them all.
      const { machines } = await fetchUsage(false);
      const results = await Promise.all(
        machines
          .filter((machine) => machine.status === "connected")
          .map((machine) =>
            host
              .call("sessionUsage", { sessionIds }, { hostId: machine.id, timeoutMs: 60_000 })
              .then(({ rows }) => rows)
              .catch((cause: unknown) => {
                bb.log.warn(
                  `Thread usage unavailable on ${machine.displayName ?? machine.id}: ${
                    cause instanceof Error ? cause.message : String(cause)
                  }`,
                );
                return [] as SessionRow[];
              }),
          ),
      );
      for (const row of results.flat()) {
        const list = rowsBySession.get(row.sessionId);
        if (list === undefined) rowsBySession.set(row.sessionId, [row]);
        else list.push(row);
      }
    }
    const costs: Record<string, ThreadCost | null> = {};
    for (const threadId of threadIds) {
      const rows = (sessions.get(threadId) ?? []).flatMap((id) => rowsBySession.get(id) ?? []);
      if (rows.length === 0) {
        costs[threadId] = null;
        continue;
      }
      const { costUsd, inputTokens, outputTokens, unpricedModels } = summarize(
        rows.map((row) => ({ ...row, windowKey: "" })),
      );
      costs[threadId] = { costUsd, inputTokens, outputTokens, unpricedModels };
    }
    return costs;
  }

  bb.rpc.register(rpcContract, {
    threadCosts: ({ keys }) => threadCosts(keys),

    async quota({ force }) {
      // Credits come from OpenRouter directly and must not take the panel down
      // when the key is missing or the request fails.
      const creditsPromise = openRouterCredits(force).catch((cause: unknown) => {
        bb.log.warn(
          `OpenRouter credits unavailable: ${cause instanceof Error ? cause.message : String(cause)}`,
        );
        return null;
      });
      const { machines } = await fetchUsage(force);
      // getUsage lists the primary host first, so the first ok entry wins.
      const quotaFor = (providerId: string): Quota => {
        for (const machine of machines) {
          for (const provider of machine.providers) {
            const usage = provider.usage;
            if (provider.providerId !== providerId || usage?.status !== "ok" || !usage.windows?.length) continue;
            return { plan: usage.planLabel ?? null, windows: usage.windows };
          }
        }
        return null;
      };
      return {
        anthropic: quotaFor(PROVIDER_IDS.anthropic),
        openai: quotaFor(PROVIDER_IDS.openai),
        openrouter: await creditsPromise,
      };
    },

    async estimates() {
      const { machines } = await fetchUsage(false);
      const now = Date.now();
      const today = new Date(now);
      const monthStartMs = new Date(today.getFullYear(), today.getMonth(), 1).getTime();
      // Every window of both providers, as reported by the first machine
      // that has it (the limits are per account, not per machine).
      const windows = new Map<string, { provider: "anthropic" | "openai"; startMs: number; label: string }>();
      for (const [provider, providerId] of Object.entries(PROVIDER_IDS) as Array<
        ["anthropic" | "openai", string]
      >) {
        for (const machine of machines) {
          for (const entry of machine.providers) {
            if (entry.providerId !== providerId || entry.usage?.status !== "ok") continue;
            for (const window of entry.usage.windows ?? []) {
              const key = estimateKey(provider, window.label);
              const duration = windowDurationMs(window.label);
              const resetsAt = window.resetsAt === null ? Number.NaN : Date.parse(window.resetsAt);
              if (windows.has(key) || duration === null || !Number.isFinite(resetsAt)) continue;
              const startMs = Math.max(resetsAt - duration, now - MAX_LOOKBACK_MS);
              windows.set(key, { provider, startMs, label: window.label });
            }
          }
        }
        // Calendar month to date (server-local time), like an API bill.
        windows.set(estimateKey(provider, MONTH_LABEL), { provider, startMs: monthStartMs, label: MONTH_LABEL });
      }

      // Session logs live on whichever machine ran the agent: ask them all.
      const input = { windows: [...windows].map(([key, { startMs }]) => ({ key, startMs })) };
      const unreachable: string[] = [];
      const results = await Promise.all(
        machines.map(async (machine) => {
          const name = machine.displayName ?? machine.id;
          if (machine.status !== "connected") {
            unreachable.push(name);
            return [];
          }
          try {
            const { rows } = await host.call("tokenUsage", input, { hostId: machine.id, timeoutMs: 60_000 });
            return rows;
          } catch (cause) {
            bb.log.warn(
              `Token usage unavailable on ${name}: ${cause instanceof Error ? cause.message : String(cause)}`,
            );
            unreachable.push(name);
            return [];
          }
        }),
      );
      const rows = results.flat();
      const estimates: Record<string, Estimate> = {};
      for (const [key, { provider, label }] of windows) {
        const includes = modelFilter(label);
        estimates[key] = summarize(
          rows.filter((row) => row.windowKey === key && row.provider === provider && includes(row.model)),
        );
      }
      return { windows: estimates, unreachable, monthStartMs };
    },
  });
}
