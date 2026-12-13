import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import type { Auditor } from './audit.js';
import { emptyTotals, mergeTotals, type UsageTotals } from './cost.js';
import { outputSchemaAuditor } from './auditors.js';
import { runAgent, type Budget, type RunOptions, type RunResult } from './loop.js';
import type { Tool } from './tools.js';
import { makeEvent, type TraceEventBody, type TraceSink } from './trace.js';
import type { ModelAdapter, PhaseStatus, PipelineStatus } from './types.js';
import { errMsg } from './util.js';

/** The canonical order. Every task goes through these, unless you pass your own phase list. */
export const PHASE_ORDER = [
  'research',
  'plan',
  'consider',
  'decision',
  'execute',
  'production',
  'delivery',
] as const;
export type DefaultPhaseName = (typeof PHASE_ORDER)[number];

export interface PhaseContext {
  goal: unknown;
  phase: string;
  attempt: number;
  /** Validated outputs of the phases that already passed, keyed by phase name. */
  outputs: Readonly<Record<string, unknown>>;
  /** Why earlier attempts of this phase (or a later phase that rewound here) were rejected. */
  feedback: readonly string[];
}

export type GateVerdict =
  | { action: 'pass' }
  | { action: 'veto'; reason: string }
  | { action: 'halt'; reason: string }
  /** Go back to an earlier phase (e.g. decision -> plan) and run forward again from there. */
  | { action: 'rewind'; to: string; reason: string };

/** Checked after a phase's output validates; decides whether the pipeline may move on. */
export interface PhaseGate<O = unknown> {
  readonly name: string;
  check(output: O, ctx: PhaseContext): GateVerdict | Promise<GateVerdict>;
}

export interface Phase<O = unknown> {
  readonly name: string;
  /** What the model must do in this phase. Sent as the system prompt. */
  readonly instructions: string;
  /** The phase's typed output. Enforced inside the loop by an output-schema auditor. */
  readonly output: z.ZodType<O, z.ZodTypeDef, unknown>;
  /** Tools for this phase only. Keep side-effecting tools out of research/plan/consider/decision. */
  readonly tools?: readonly Tool[];
  readonly auditors?: readonly Auditor[];
  readonly gates?: readonly PhaseGate<O>[];
  /** Override the pipeline model, e.g. a cheaper model for research and a stronger one for decision. */
  readonly model?: ModelAdapter;
  readonly budget?: Partial<Budget>;
  /** Attempts before the phase (and pipeline) fails. Default 2. */
  readonly maxAttempts?: number;
  /** Shape the loop input. Default: { goal, phase, previous outputs, feedback }. */
  readonly buildInput?: (ctx: PhaseContext) => unknown;
}

export function definePhase<O>(phase: Phase<O>): Phase<O> {
  return phase;
}

export interface PipelineOptions {
  goal: unknown;
  model: ModelAdapter;
  phases: readonly Phase<any>[]; // eslint-disable-line @typescript-eslint/no-explicit-any
  /** Tools and auditors available in every phase, added before the phase's own. */
  tools?: readonly Tool[];
  auditors?: readonly Auditor[];
  /** Default loop budget for every phase; a phase's own budget overrides it. */
  budget?: Partial<Budget>;
  /** Limit on rewinds across the whole pipeline. Default 2. */
  maxRewinds?: number;
  trace?: TraceSink | readonly TraceSink[];
  signal?: AbortSignal;
  runId?: string;
  now?: () => number;
  /** Passed through to every phase run. Set `pricing` to track cost. */
  runOptions?: Pick<RunOptions, 'modelRetry' | 'modelTimeoutMs' | 'toolTimeoutMs' | 'pricing'>;
  /** Spend limit in USD for the whole pipeline. Each phase run gets what is left. */
  maxCostUsd?: number;
  /**
   * Switch to a cheaper model once spend reaches `atFraction` of maxCostUsd (default 0.8),
   * so the remaining phases can still finish instead of failing on budget.
   */
  downgrade?: { model: ModelAdapter; atFraction?: number };
  /** Called after each phase settles (useful for progress UIs or checkpoints). */
  onPhaseEnd?: (report: PhaseReport) => void | Promise<void>;
}

export interface PhaseReport {
  phase: string;
  status: PhaseStatus;
  attempts: number;
  output?: unknown;
  reason?: string;
  runs: RunResult[];
}

export interface PipelineResult {
  runId: string;
  status: PipelineStatus;
  reason?: string;
  /** Validated outputs of every phase that passed, keyed by phase name. */
  outputs: Record<string, unknown>;
  /** Every phase execution in order, including rewound and failed ones. */
  phases: PhaseReport[];
  traceErrors: string[];
  usage: UsageTotals;
  /** Usage per phase name, summed over attempts and rewinds. */
  usageByPhase: Record<string, UsageTotals>;
}

const defaultBuildInput = (ctx: PhaseContext) => ({
  goal: ctx.goal,
  phase: ctx.phase,
  previous: ctx.outputs,
  ...(ctx.feedback.length ? { feedback: ctx.feedback } : {}),
});

const isSink = (x: TraceSink | readonly TraceSink[]): x is TraceSink =>
  typeof (x as TraceSink).write === 'function';

/**
 * Runs the phases in order. Each phase is a bounded agent loop whose output must match the
 * phase schema, then pass the phase gates. A veto retries the phase with feedback, a rewind
 * jumps back to an earlier phase, a halt stops everything. Never throws for phase failures.
 */
export async function runPipeline(opts: PipelineOptions): Promise<PipelineResult> {
  const names = opts.phases.map((p) => p.name);
  if (new Set(names).size !== names.length) throw new Error('phase names must be unique');
  if (names.length === 0) throw new Error('pipeline needs at least one phase');

  const runId = opts.runId ?? randomUUID();
  const now = opts.now ?? Date.now;
  const sinks: readonly TraceSink[] = !opts.trace ? [] : isSink(opts.trace) ? [opts.trace] : opts.trace;
  const maxRewinds = opts.maxRewinds ?? 2;
  const traceErrors: string[] = [];
  let seq = 0;
  const emit = async (body: TraceEventBody): Promise<void> => {
    const event = makeEvent(runId, seq++, now(), body);
    for (const sink of sinks) {
      try {
        await sink.write(event);
      } catch (err) {
        traceErrors.push(errMsg(err));
      }
    }
  };

  const outputs: Record<string, unknown> = {};
  const reports: PhaseReport[] = [];
  const feedback = new Map<string, string[]>();
  let rewinds = 0;
  let runCounter = 0;
  const usage = emptyTotals();
  const usageByPhase: Record<string, UsageTotals> = {};
  const maxCost = opts.maxCostUsd ?? Infinity;
  const downgradeAt = maxCost * (opts.downgrade?.atFraction ?? 0.8);

  const finish = async (status: PipelineStatus, reason?: string): Promise<PipelineResult> => {
    await emit({ kind: 'pipeline_end', status, ...(reason ? { reason } : {}), costUsd: usage.costUsd });
    return {
      runId,
      status,
      ...(reason ? { reason } : {}),
      outputs,
      phases: reports,
      traceErrors,
      usage,
      usageByPhase,
    };
  };

  const settle = async (report: PhaseReport) => {
    reports.push(report);
    await emit({
      kind: 'phase_end',
      phase: report.phase,
      status: report.status,
      attempts: report.attempts,
      ...(report.reason ? { reason: report.reason } : {}),
    });
    await opts.onPhaseEnd?.(report);
  };

  await emit({ kind: 'pipeline_start', goal: opts.goal, phases: names });

  let i = 0;
  while (i < opts.phases.length) {
    const phase = opts.phases[i]!;
    const maxAttempts = phase.maxAttempts ?? 2;
    const runs: RunResult[] = [];
    let next: number | undefined;

    for (let attempt = 1; attempt <= maxAttempts && next === undefined; attempt++) {
      if (opts.signal?.aborted) return finish('aborted', 'aborted by caller');
      const remaining = maxCost - usage.costUsd;
      if (remaining <= 0) {
        await settle({ phase: phase.name, status: 'failed', attempts: attempt - 1, reason: 'cost budget exhausted', runs });
        return finish('budget_exceeded', `spent $${usage.costUsd.toFixed(4)} of $${maxCost} before ${phase.name}`);
      }
      const downgraded = opts.downgrade !== undefined && usage.costUsd >= downgradeAt;
      const fb = feedback.get(phase.name) ?? [];
      const ctx: PhaseContext = { goal: opts.goal, phase: phase.name, attempt, outputs: { ...outputs }, feedback: fb };
      const childRunId = `${runId}/${++runCounter}-${phase.name}`;
      await emit({ kind: 'phase_start', phase: phase.name, attempt, childRunId, ...(downgraded ? { downgraded } : {}) });

      const result = await runAgent({
        ...opts.runOptions,
        runId: childRunId,
        model: downgraded ? opts.downgrade!.model : (phase.model ?? opts.model),
        instructions: phase.instructions,
        input: (phase.buildInput ?? defaultBuildInput)(ctx),
        tools: [...(opts.tools ?? []), ...(phase.tools ?? [])],
        auditors: [...(opts.auditors ?? []), ...(phase.auditors ?? []), outputSchemaAuditor(phase.output)],
        budget: {
          ...opts.budget,
          ...phase.budget,
          maxCostUsd: Math.min(phase.budget?.maxCostUsd ?? opts.budget?.maxCostUsd ?? Infinity, remaining),
        },
        ...(opts.trace ? { trace: opts.trace } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
        now,
      });
      runs.push(result);
      traceErrors.push(...result.traceErrors);
      mergeTotals(usage, result.usage);
      mergeTotals((usageByPhase[phase.name] ??= emptyTotals()), result.usage);

      if (result.status === 'aborted') return finish('aborted', 'aborted by caller');
      if (result.status === 'budget_exceeded' && usage.costUsd >= maxCost) {
        await settle({ phase: phase.name, status: 'failed', attempts: attempt, reason: result.reason ?? 'budget', runs });
        return finish('budget_exceeded', `${phase.name}: ${result.reason ?? 'cost budget exhausted'}`);
      }
      if (result.status !== 'completed') {
        fb.push(`attempt ${attempt} ended with ${result.status}: ${result.reason ?? ''}`);
        feedback.set(phase.name, fb);
        if (result.status === 'halted') {
          await settle({ phase: phase.name, status: 'halted', attempts: attempt, reason: result.reason ?? 'halted', runs });
          return finish('halted', `${phase.name}: ${result.reason ?? 'halted'}`);
        }
        continue;
      }

      const output: unknown = phase.output.parse(result.output);
      let verdict: GateVerdict = { action: 'pass' };
      let gateName = '';
      for (const gate of phase.gates ?? []) {
        try {
          verdict = await gate.check(output, ctx);
        } catch (err) {
          verdict = { action: 'halt', reason: `gate threw: ${errMsg(err)}` };
        }
        await emit({
          kind: 'phase_gate',
          phase: phase.name,
          attempt,
          gate: gate.name,
          action: verdict.action,
          ...(verdict.action !== 'pass' ? { reason: verdict.reason } : {}),
          ...(verdict.action === 'rewind' ? { to: verdict.to } : {}),
        });
        gateName = gate.name;
        if (verdict.action !== 'pass') break;
      }

      if (verdict.action === 'pass') {
        outputs[phase.name] = output;
        feedback.delete(phase.name);
        await settle({ phase: phase.name, status: 'passed', attempts: attempt, output, runs });
        next = i + 1;
      } else if (verdict.action === 'halt') {
        await settle({ phase: phase.name, status: 'halted', attempts: attempt, output, reason: verdict.reason, runs });
        return finish('halted', `${phase.name}/${gateName}: ${verdict.reason}`);
      } else if (verdict.action === 'rewind') {
        const target = names.indexOf(verdict.to);
        if (target < 0 || target >= i) {
          await settle({ phase: phase.name, status: 'halted', attempts: attempt, output, reason: `invalid rewind target "${verdict.to}"`, runs });
          return finish('halted', `${phase.name}/${gateName}: can only rewind to an earlier phase, got "${verdict.to}"`);
        }
        if (++rewinds > maxRewinds) {
          await settle({ phase: phase.name, status: 'failed', attempts: attempt, output, reason: 'rewind limit reached', runs });
          return finish('failed', `rewind limit of ${maxRewinds} reached at ${phase.name}`);
        }
        await settle({ phase: phase.name, status: 'rewound', attempts: attempt, output, reason: verdict.reason, runs });
        const targetName = names[target]!;
        feedback.set(targetName, [
          ...(feedback.get(targetName) ?? []),
          `${phase.name} sent this back (${gateName}): ${verdict.reason}`,
        ]);
        for (const later of names.slice(target)) delete outputs[later];
        next = target;
      } else {
        fb.push(`attempt ${attempt} rejected by gate ${gateName}: ${verdict.reason}`);
        feedback.set(phase.name, fb);
      }
    }

    if (next === undefined) {
      const reason = (feedback.get(phase.name) ?? []).at(-1) ?? 'no attempt passed';
      await settle({ phase: phase.name, status: 'failed', attempts: maxAttempts, reason, runs });
      return finish('failed', `${phase.name} failed after ${maxAttempts} attempts: ${reason}`);
    }
    i = next;
  }
  return finish('completed');
}
