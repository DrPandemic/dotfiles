// RPC contract shared by the server and the app bundle. Keep it free of
// Node imports: the app imports it at runtime for keyed sidebar reads.
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const windowSchema = z.object({
  label: z.string(),
  usedPercent: z.number(),
  resetsAt: z.string().nullable(),
});
export type QuotaWindow = z.infer<typeof windowSchema>;

const quotaSchema = z
  .object({ plan: z.string().nullable(), windows: z.array(windowSchema).min(1) })
  .nullable();
export type Quota = z.infer<typeof quotaSchema>;

// OpenRouter reports a dollar balance, not a percent window, so it stays out
// of `Quota` and the sidebar icons. It is only shown inside an open panel.
const creditsSchema = z
  .object({
    remaining: z.number(),
    total: z.number().nullable(),
    usage: z.number().nullable(),
  })
  .nullable();
export type Credits = z.infer<typeof creditsSchema>;

const quotasSchema = z.object({ anthropic: quotaSchema, openai: quotaSchema, openrouter: creditsSchema });
export type Quotas = z.infer<typeof quotasSchema>;

const estimateSchema = z.object({
  /** All prompt tokens: uncached input plus cache reads and writes. */
  inputTokens: z.number(),
  cacheReadTokens: z.number(),
  cacheWriteTokens: z.number(),
  outputTokens: z.number(),
  /** API list-price equivalent of the priced models. */
  costUsd: z.number(),
  /** Tokens from models with no known price (left out of costUsd). */
  unpricedModels: z.array(z.string()),
  models: z.array(
    z.object({
      model: z.string(),
      inputTokens: z.number(),
      outputTokens: z.number(),
      costUsd: z.number().nullable(),
    }),
  ),
});
export type Estimate = z.infer<typeof estimateSchema>;

const estimatesSchema = z.object({
  /** Keyed by `${provider}:${window label}`. */
  windows: z.record(z.string(), estimateSchema),
  /** Machines whose session logs could not be read. */
  unreachable: z.array(z.string()),
  /** Start of the month-to-date sum (`${provider}:month`). */
  monthStartMs: z.number(),
});
export type Estimates = z.infer<typeof estimatesSchema>;

const threadCostSchema = z.object({
  costUsd: z.number(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  /** Models with no known price, left out of costUsd. */
  unpricedModels: z.array(z.string()),
});
export type ThreadCost = z.infer<typeof threadCostSchema>;

export const rpcContract = defineRpcContract({
  quota: {
    input: z.object({ force: z.boolean() }),
    output: quotasSchema,
  },
  estimates: {
    input: z.object({}),
    output: estimatesSchema,
  },
  // All-time API-price equivalent of each thread (keyed by thread id), for
  // the sidebar hover card. Null when no logged request belongs to the thread.
  threadCosts: {
    input: z.object({ keys: z.array(z.string()).max(1000) }),
    output: z.record(z.string(), threadCostSchema.nullable()),
  },
});

export const estimateKey = (provider: "anthropic" | "openai", label: string) => `${provider}:${label}`;

/** Pseudo window label for the calendar month to date. */
export const MONTH_LABEL = "month";
