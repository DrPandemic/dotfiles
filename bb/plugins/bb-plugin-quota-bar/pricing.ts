// Public API list prices in USD per million tokens, used to estimate what the
// subscription usage would have cost on pay-as-you-go API billing.
//
// Anthropic: Claude API pricing as of 2026-11 (cache writes are 1.25x input for
// the 5-minute TTL and 2x for the 1-hour TTL; fast mode doubles every rate).
// OpenAI: API list prices as of 2026-12 (cached input is the discounted read
// rate; Codex reports cache writes inside regular input).
//
// Update these when prices change. A model missing here is reported as
// unpriced rather than guessed.

export interface Rates {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
}

const claude = (input: number, output: number, cacheRead: number): Rates => ({
  input,
  output,
  cacheRead,
  cacheWrite5m: input * 1.25,
  cacheWrite1h: input * 2,
});

const openai = (input: number, output: number, cacheRead: number): Rates => ({
  input,
  output,
  cacheRead,
  cacheWrite5m: input,
  cacheWrite1h: input,
});

// Matched by prefix, longest first, so dated or suffixed ids still resolve.
const RATES_BY_PREFIX: Array<[string, Rates]> = [
  ["claude-fable-5-2", claude(8, 40, 0.2)],
  ["claude-mythos-5-2", claude(8, 40, 0.2)],
  ["claude-fable-5-1", claude(10, 50, 0.25)],
  ["claude-mythos-5-1", claude(10, 50, 0.25)],
  ["claude-fable-5", claude(10, 50, 1)],
  ["claude-mythos-5", claude(10, 50, 1)],
  ["claude-opus-5-5", claude(4, 20, 0.2)],
  ["claude-opus-5", claude(5, 25, 0.5)],
  ["claude-opus-4-8", claude(5, 25, 0.5)],
  ["claude-opus-4-7", claude(5, 25, 0.5)],
  ["claude-opus-4-6", claude(5, 25, 0.5)],
  ["claude-sonnet-5-5", claude(2, 10, 0.1)],
  ["claude-sonnet-5", claude(2, 10, 0.2)],
  ["claude-sonnet-4-6", claude(3, 15, 0.3)],
  ["claude-haiku-5-5", claude(0.1, 0.5, 0.01)],
  ["claude-haiku-4-5", claude(1, 5, 0.1)],
  ["gpt-6.2-astra", openai(8, 40, 0.4)],
  ["gpt-6.2-sol", openai(2, 10, 0.1)],
  ["gpt-6.1-sol", openai(2, 10, 0.1)],
];
const RATES = RATES_BY_PREFIX.sort((a, b) => b[0].length - a[0].length);

export function ratesFor(model: string): Rates | null {
  const id = model.toLowerCase();
  for (const [prefix, rates] of RATES) {
    if (id.startsWith(prefix)) return rates;
  }
  return null;
}

export interface TokenCounts {
  /** Prompt tokens billed at the full input rate (no cache involvement). */
  input: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  output: number;
}

export const emptyCounts = (): TokenCounts => ({
  input: 0,
  cacheRead: 0,
  cacheWrite5m: 0,
  cacheWrite1h: 0,
  output: 0,
});

export function addCounts(into: TokenCounts, from: TokenCounts): void {
  into.input += from.input;
  into.cacheRead += from.cacheRead;
  into.cacheWrite5m += from.cacheWrite5m;
  into.cacheWrite1h += from.cacheWrite1h;
  into.output += from.output;
}

/** USD at API list price (fast mode at 2x), or null for an unknown model. */
export function costUsd(model: string, fast: boolean, counts: TokenCounts): number | null {
  const rates = ratesFor(model);
  if (rates === null) return null;
  const usd =
    (counts.input * rates.input +
      counts.cacheRead * rates.cacheRead +
      counts.cacheWrite5m * rates.cacheWrite5m +
      counts.cacheWrite1h * rates.cacheWrite1h +
      counts.output * rates.output) /
    1_000_000;
  return fast ? usd * 2 : usd;
}
