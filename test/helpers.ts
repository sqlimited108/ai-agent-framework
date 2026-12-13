import { z } from 'zod';
import { defineTool } from '../src/index.js';

export const addTool = defineTool({
  name: 'add',
  description: 'Add two numbers',
  input: z.object({ a: z.number(), b: z.number() }),
  run: ({ a, b }) => Promise.resolve(a + b),
});

export const failTool = defineTool({
  name: 'fail',
  description: 'Always fails',
  input: z.object({}),
  run: () => Promise.reject(new Error('boom')),
});

export const slowTool = defineTool({
  name: 'slow',
  description: 'Never resolves',
  input: z.object({}),
  timeoutMs: 20,
  run: () => new Promise(() => undefined),
});

/** Deterministic clock: 1000, 1001, 1002, ... */
export const fakeClock = () => {
  let t = 1000;
  return () => t++;
};

export const noRetryDelay = { baseDelayMs: 1, maxDelayMs: 1, jitter: false };

import type { ModelAdapter, ModelStep } from '../src/index.js';

/** Answers per phase, reading the phase name from the pipeline's default input. Each list is consumed in order. */
export function phaseModel(answers: Record<string, ModelStep[]>): ModelAdapter & { seen: string[] } {
  const queues = Object.fromEntries(Object.entries(answers).map(([k, v]) => [k, [...v]]));
  const seen: string[] = [];
  return {
    seen,
    next(ctx) {
      const phase = (ctx.history[0] as { content: { phase: string } }).content.phase;
      seen.push(phase);
      const step = queues[phase]?.shift();
      return step ? Promise.resolve(step) : Promise.reject(new Error(`no scripted answer for ${phase}`));
    },
  };
}

export const goodOutputs = {
  research: { findings: ['f1'] },
  plan: { steps: [{ id: 's1', description: 'do it' }], successCriteria: ['done'] },
  consider: { risks: [{ risk: 'r', severity: 'low', mitigation: 'm' }] },
  decision: { decision: 'proceed', rationale: 'fine', chosenApproach: 'a' },
  execute: { results: [{ stepId: 's1', ok: true, outcome: 'ok' }] },
  production: { artifacts: [{ name: 'a', kind: 'doc' }], checks: [{ name: 'c', passed: true }] },
  delivery: { summary: 'shipped', deliverables: ['a'] },
};
