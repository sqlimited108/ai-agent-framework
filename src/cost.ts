import type { TraceEvent } from './trace.js';

/** Token usage reported by a provider for one model call. */
export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** The model that actually served the call (may differ from the requested one). */
  model?: string;
  /** Served from the response cache: no tokens were billed. */
  cached?: boolean;
}

/** USD per million tokens. */
export interface ModelPrice {
  inputPerMTok: number;
  outputPerMTok: number;
  cacheReadPerMTok?: number;
  cacheWritePerMTok?: number;
}

export type PriceTable = Readonly<Record<string, ModelPrice>>;

/**
 * Anthropic first-party list prices as published on 2026-11-03. Prices change: pass your own
 * table (or spread this one and override) for anything you bill on.
 */
export const ANTHROPIC_PRICES_2026_11: PriceTable = {
  'claude-fable-5-2': { inputPerMTok: 8, outputPerMTok: 40, cacheReadPerMTok: 0.2 },
  'claude-opus-5-5': { inputPerMTok: 4, outputPerMTok: 20, cacheReadPerMTok: 0.2 },
  'claude-sonnet-5-5': { inputPerMTok: 2, outputPerMTok: 10, cacheReadPerMTok: 0.1 },
  'claude-haiku-5-5': { inputPerMTok: 0.1, outputPerMTok: 0.5 },
};

/** Cost in USD, or undefined when the model is not in the table (counted as unpriced, never guessed). */
export function costOf(usage: Usage, prices: PriceTable | undefined): number | undefined {
  if (usage.cached) return 0;
  if (!usage.model || !prices) return undefined;
  const p = prices[usage.model];
  if (!p) return undefined;
  return (
    (usage.inputTokens * p.inputPerMTok +
      usage.outputTokens * p.outputPerMTok +
      (usage.cacheReadTokens ?? 0) * (p.cacheReadPerMTok ?? p.inputPerMTok) +
      (usage.cacheWriteTokens ?? 0) * (p.cacheWritePerMTok ?? p.inputPerMTok)) /
    1_000_000
  );
}

export interface UsageTotals {
  calls: number;
  cachedCalls: number;
  /** Calls whose cost is unknown (no usage reported, or model missing from the price table). */
  unpricedCalls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  costUsd: number;
}

export const emptyTotals = (): UsageTotals => ({
  calls: 0,
  cachedCalls: 0,
  unpricedCalls: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  costUsd: 0,
});

export function addUsage(totals: UsageTotals, usage: Usage | undefined, cost: number | undefined): void {
  totals.calls++;
  if (usage?.cached) totals.cachedCalls++;
  if (cost === undefined) totals.unpricedCalls++;
  else totals.costUsd += cost;
  if (!usage) return;
  totals.inputTokens += usage.inputTokens;
  totals.outputTokens += usage.outputTokens;
  totals.cacheReadTokens += usage.cacheReadTokens ?? 0;
}

export function mergeTotals(into: UsageTotals, from: UsageTotals): void {
  into.calls += from.calls;
  into.cachedCalls += from.cachedCalls;
  into.unpricedCalls += from.unpricedCalls;
  into.inputTokens += from.inputTokens;
  into.outputTokens += from.outputTokens;
  into.cacheReadTokens += from.cacheReadTokens;
  into.costUsd += from.costUsd;
}

/** Usage totals from a trace, overall and per model. */
export function summarizeUsage(events: readonly TraceEvent[]): {
  total: UsageTotals;
  byModel: Record<string, UsageTotals>;
} {
  const total = emptyTotals();
  const byModel: Record<string, UsageTotals> = {};
  for (const e of events) {
    if (e.kind !== 'model_step') continue;
    const usage = e.modelStep.usage;
    addUsage(total, usage, e.costUsd);
    const key = usage?.model ?? 'unknown';
    addUsage((byModel[key] ??= emptyTotals()), usage, e.costUsd);
  }
  return { total, byModel };
}
