import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const tokenCountsSchema = z.object({
  input: z.number(),
  cacheRead: z.number(),
  cacheWrite5m: z.number(),
  cacheWrite1h: z.number(),
  output: z.number(),
});

const usageFields = {
  provider: z.enum(["anthropic", "openai"]),
  model: z.string(),
  fast: z.boolean(),
  counts: tokenCountsSchema,
};

export const usageRowSchema = z.object({ windowKey: z.string(), ...usageFields });
export type UsageRow = z.infer<typeof usageRowSchema>;

export const sessionRowSchema = z.object({ sessionId: z.string(), ...usageFields });
export type SessionRow = z.infer<typeof sessionRowSchema>;

/**
 * Oldest window start the server asks for (enough for a calendar month), so
 * a bad window can't sum all history.
 */
export const MAX_LOOKBACK_MS = 32 * 24 * 60 * 60 * 1000;

export const hostContract = defineRpcContract({
  // Sums the per-request token usage Claude Code and Codex log on this machine
  // for each window [startMs, now].
  tokenUsage: {
    input: z.object({
      windows: z.array(z.object({ key: z.string(), startMs: z.number() })).max(16),
    }),
    output: z.object({ rows: z.array(usageRowSchema) }),
  },
  // All-time usage of the given provider sessions (Claude Code session ids,
  // Codex root session ids), as logged on this machine.
  sessionUsage: {
    input: z.object({ sessionIds: z.array(z.string()).max(5000) }),
    output: z.object({ rows: z.array(sessionRowSchema) }),
  },
});
