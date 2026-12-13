import { isDeepStrictEqual } from 'node:util';
import { runAgent, type RunOptions, type RunResult } from '../loop.js';
import { MemoryTraceSink, type TraceEvent, type TraceSink } from '../trace.js';
import type { RunStatus } from '../types.js';
import { errMsg } from '../util.js';
import { applyScorers, type Score, type Scorer } from './scoring.js';

export interface EvalCase {
  name: string;
  /** Called once per trial so scripted models and mocks never leak state between trials. */
  setup: () => RunOptions | Promise<RunOptions>;
  expect?: { status?: RunStatus; output?: unknown; maxSteps?: number };
  /** Extra assertions. Return failure messages (or throw) to fail the trial. */
  check?: (result: RunResult, trace: TraceEvent[]) => string[] | void | Promise<string[] | void>;
  /** Run the case N times to measure consistency. Default 1. */
  trials?: number;
  /** Fraction of trials that must pass. Default 1 (all). */
  minPassRate?: number;
  /** Scored on every trial. A failing score fails the trial. */
  scorers?: readonly Scorer[];
}

export interface TrialReport {
  pass: boolean;
  failures: string[];
  result: RunResult;
  trace: TraceEvent[];
  scores: Score[];
}

export interface CaseReport {
  name: string;
  pass: boolean;
  passRate: number;
  /** Mean of each scorer across trials. */
  meanScores: Record<string, number>;
  trials: TrialReport[];
}

export interface EvalReport {
  pass: boolean;
  total: number;
  passed: number;
  failed: number;
  cases: CaseReport[];
}

async function runTrial(c: EvalCase): Promise<TrialReport> {
  const opts = await c.setup();
  const mem = new MemoryTraceSink();
  const existing: readonly TraceSink[] = !opts.trace
    ? []
    : 'write' in opts.trace
      ? [opts.trace]
      : (opts.trace);
  const result = await runAgent({ ...opts, trace: [...existing, mem] });

  const failures: string[] = [];
  const exp = c.expect ?? {};
  if (exp.status !== undefined && result.status !== exp.status) {
    failures.push(`status: expected ${exp.status}, got ${result.status} (${result.reason ?? ''})`);
  }
  if ('output' in exp && !isDeepStrictEqual(result.output, exp.output)) {
    failures.push(`output: expected ${JSON.stringify(exp.output)}, got ${JSON.stringify(result.output)}`);
  }
  if (exp.maxSteps !== undefined && result.steps > exp.maxSteps) {
    failures.push(`steps: expected <= ${exp.maxSteps}, got ${result.steps}`);
  }
  if (result.traceErrors.length) failures.push(`trace errors: ${result.traceErrors.join('; ')}`);
  if (c.check) {
    try {
      failures.push(...((await c.check(result, mem.events)) ?? []));
    } catch (err) {
      failures.push(`check threw: ${errMsg(err)}`);
    }
  }
  const scores = applyScorers(c.scorers ?? [], result, mem.events);
  for (const s of scores) {
    if (!s.pass) failures.push(`score ${s.scorer}: ${s.value.toFixed(2)}${s.detail ? ` (${s.detail})` : ''}`);
  }
  return { pass: failures.length === 0, failures, result, trace: mem.events, scores };
}

/** Runs cases sequentially and reports pass rate per case. Never throws for a failing case. */
export async function runEval(cases: readonly EvalCase[]): Promise<EvalReport> {
  const reports: CaseReport[] = [];
  for (const c of cases) {
    const trials: TrialReport[] = [];
    for (let i = 0; i < (c.trials ?? 1); i++) trials.push(await runTrial(c));
    const passRate = trials.filter((t) => t.pass).length / trials.length;
    const meanScores: Record<string, number> = {};
    for (const s of c.scorers ?? []) {
      const values = trials.flatMap((t) => t.scores.filter((x) => x.scorer === s.name).map((x) => x.value));
      meanScores[s.name] = values.reduce((a, b) => a + b, 0) / Math.max(1, values.length);
    }
    reports.push({ name: c.name, pass: passRate >= (c.minPassRate ?? 1), passRate, meanScores, trials });
  }
  const passed = reports.filter((r) => r.pass).length;
  return {
    pass: passed === reports.length,
    total: reports.length,
    passed,
    failed: reports.length - passed,
    cases: reports,
  };
}

export function formatReport(report: EvalReport): string {
  const lines = report.cases.map((c) => {
    const first = c.trials.find((t) => !t.pass)?.failures[0];
    const rate = `${Math.round(c.passRate * 100)}%`.padStart(4);
    return `${c.pass ? 'PASS' : 'FAIL'} ${rate}  ${c.name}${first ? `  -> ${first}` : ''}`;
  });
  lines.push(`${report.passed}/${report.total} cases passed`);
  return lines.join('\n');
}
