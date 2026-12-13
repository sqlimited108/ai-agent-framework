import { z } from 'zod';
import { definePhase, type Phase, type PhaseGate } from './pipeline.js';

/* Typed outputs of the seven default phases. Packs can replace any schema. */

export const researchOutput = z.object({
  findings: z.array(z.string()).min(1),
  sources: z.array(z.string()).default([]),
  openQuestions: z.array(z.string()).default([]),
});

export const planOutput = z.object({
  steps: z
    .array(z.object({
        id: z.string(),
        description: z.string(),
        dependsOn: z.array(z.string()).default([]),
        sourceIds: z.array(z.string()).default([]),
      }))
    .min(1),
  assumptions: z.array(z.string()).default([]),
  successCriteria: z.array(z.string()).min(1),
});

export const considerOutput = z.object({
  risks: z.array(
    z.object({
      risk: z.string(),
      severity: z.enum(['low', 'medium', 'high']),
      mitigation: z.string(),
      sourceIds: z.array(z.string()).default([]),
    }),
  ),
  alternatives: z.array(z.string()).default([]),
  tradeoffs: z.array(z.string()).default([]),
});

export const decisionOutput = z.object({
  decision: z.enum(['proceed', 'revise', 'abort']),
  rationale: z.string().min(1),
  chosenApproach: z.string(),
  conditions: z.array(z.string()).default([]),
  sourceIds: z.array(z.string()).default([]),
});

export const executeOutput = z.object({
  results: z
    .array(z.object({ stepId: z.string(), ok: z.boolean(), outcome: z.string() }))
    .min(1),
});

export const productionOutput = z.object({
  artifacts: z.array(z.object({ name: z.string(), kind: z.string(), content: z.unknown().optional(), location: z.string().optional() })),
  checks: z.array(z.object({ name: z.string(), passed: z.boolean(), detail: z.string().optional() })).min(1),
});

export const deliveryOutput = z.object({
  summary: z.string().min(1),
  deliverables: z.array(z.string()),
  nextSteps: z.array(z.string()).default([]),
});

/* Built-in gates. */

/** abort -> halt the pipeline; revise -> rewind to plan with the rationale as feedback. */
export const decisionGate: PhaseGate<z.output<typeof decisionOutput>> = {
  name: 'decision',
  check(out) {
    if (out.decision === 'abort') return { action: 'halt', reason: `aborted: ${out.rationale}` };
    if (out.decision === 'revise') return { action: 'rewind', to: 'plan', reason: out.rationale };
    return { action: 'pass' };
  },
};

/** Any failed step vetoes the execute phase so it retries with the failures as feedback. */
export const executionGate: PhaseGate<z.output<typeof executeOutput>> = {
  name: 'all-steps-ok',
  check(out) {
    const failed = out.results.filter((r) => !r.ok);
    return failed.length
      ? { action: 'veto', reason: `failed steps: ${failed.map((f) => `${f.stepId} (${f.outcome})`).join('; ')}` }
      : { action: 'pass' };
  },
};

/** Every quality check must pass before anything is delivered. */
export const productionChecksGate: PhaseGate<z.output<typeof productionOutput>> = {
  name: 'quality-checks',
  check(out) {
    const failed = out.checks.filter((c) => !c.passed);
    return failed.length
      ? { action: 'veto', reason: `failed checks: ${failed.map((c) => c.name).join(', ')}` }
      : { action: 'pass' };
  },
};

const JSON_RULE =
  'Finish by returning a final answer that is a JSON object matching the required output schema exactly.';

/** The seven domain-agnostic phases in canonical order. */
export function defaultPhases(): Phase[] {
  return [
    definePhase({
      name: 'research',
      instructions: `Phase 1 of 7: RESEARCH. Gather the facts needed to achieve the goal. Use read-only tools only; change nothing. Record findings, where each came from, and open questions. ${JSON_RULE}`,
      output: researchOutput,
    }),
    definePhase({
      name: 'plan',
      instructions: `Phase 2 of 7: PLAN. Using the research, write ordered, concrete steps with ids and dependencies, the assumptions they rely on, and measurable success criteria. If feedback says the plan was sent back, address every point. ${JSON_RULE}`,
      output: planOutput,
    }),
    definePhase({
      name: 'consider',
      instructions: `Phase 3 of 7: CONSIDER. Challenge the plan. List risks with severity and mitigation, realistic alternatives, and trade-offs. Be critical; do not rubber-stamp. ${JSON_RULE}`,
      output: considerOutput,
    }),
    definePhase({
      name: 'decision',
      instructions: `Phase 4 of 7: DECISION. Weigh the plan against the risks. Decide "proceed", "revise" (the plan goes back for rework with your rationale), or "abort". State the approach and any conditions for proceeding. ${JSON_RULE}`,
      output: decisionOutput,
      gates: [decisionGate],
    }),
    definePhase({
      name: 'execute',
      instructions: `Phase 5 of 7: EXECUTE. Carry out the approved plan step by step with the available tools, honouring the decision's conditions. Report every step with ok true/false and its outcome. Never claim success you did not observe. ${JSON_RULE}`,
      output: executeOutput,
      gates: [executionGate],
    }),
    definePhase({
      name: 'production',
      instructions: `Phase 6 of 7: PRODUCTION. Turn the execution results into finished, production-ready artifacts. Run quality checks against the plan's success criteria and report each check honestly. ${JSON_RULE}`,
      output: productionOutput,
      gates: [productionChecksGate],
    }),
    definePhase({
      name: 'delivery',
      instructions: `Phase 7 of 7: DELIVERY. Hand over the result: a concise summary for the requester, the list of deliverables, and recommended next steps. ${JSON_RULE}`,
      output: deliveryOutput,
    }),
  ];
}
