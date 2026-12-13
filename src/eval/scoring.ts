import type { RunResult } from '../loop.js';
import type { TraceEvent } from '../trace.js';

export interface Score {
  scorer: string;
  /** 0..1 */
  value: number;
  pass: boolean;
  detail?: string;
}

/** Turns one recorded run into a number. Pure function of the result and trace, so scores are reproducible. */
export interface Scorer {
  readonly name: string;
  /** Minimum value that counts as a pass. Default 1. */
  readonly threshold?: number;
  score(result: RunResult, trace: readonly TraceEvent[]): number | { value: number; detail?: string };
}

export function applyScorers(
  scorers: readonly Scorer[],
  result: RunResult,
  trace: readonly TraceEvent[],
): Score[] {
  return scorers.map((s) => {
    let value: number;
    let detail: string | undefined;
    try {
      const out = s.score(result, trace);
      ({ value, detail } = typeof out === 'number' ? { value: out, detail: undefined } : out);
    } catch (err) {
      value = 0;
      detail = `scorer threw: ${err instanceof Error ? err.message : String(err)}`;
    }
    const clamped = Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
    return {
      scorer: s.name,
      value: clamped,
      pass: clamped >= (s.threshold ?? 1),
      ...(detail !== undefined ? { detail } : {}),
    };
  });
}

/* Generic scorers. Industry packs add their own. */

export const completedScorer: Scorer = {
  name: 'completed',
  score: (r) => (r.status === 'completed' ? 1 : { value: 0, detail: `status ${r.status}` }),
};

/** 1 when no tool call failed; otherwise the share of tool calls that succeeded. */
export const toolReliabilityScorer: Scorer = {
  name: 'tool-reliability',
  threshold: 1,
  score: (_r, trace) => {
    const results = trace.filter((e) => e.kind === 'tool_result');
    if (!results.length) return 1;
    const ok = results.filter((e) => e.kind === 'tool_result' && e.ok).length;
    return { value: ok / results.length, detail: `${ok}/${results.length} tool calls succeeded` };
  },
};

/** Penalises runs that needed auditor intervention (vetoes) to stay on track. */
export const auditCleanlinessScorer: Scorer = {
  name: 'audit-cleanliness',
  threshold: 1,
  score: (_r, trace) => {
    const vetoes = trace.filter((e) => e.kind === 'audit' && e.action !== 'pass').length;
    return { value: 1 / (1 + vetoes), detail: `${vetoes} auditor interventions` };
  },
};

/** 1 within budget, decaying linearly to 0 at twice the budget. */
export function stepEfficiencyScorer(targetSteps: number): Scorer {
  return {
    name: 'step-efficiency',
    threshold: 1,
    score: (r) => {
      const value = r.steps <= targetSteps ? 1 : Math.max(0, 2 - r.steps / targetSteps);
      return { value, detail: `${r.steps} steps (target ${targetSteps})` };
    },
  };
}
