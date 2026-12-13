import { summarizeUsage } from './cost.js';
import type { EvalReport } from './eval/runner.js';
import type { TraceEvent } from './trace.js';
import { TRACE_SCHEMA_VERSION } from './trace.js';

export interface ReportInput {
  /** Every event of the runs being reported on (one or many runs, pipeline included). */
  events: readonly TraceEvent[];
  eval?: EvalReport;
  /** Free-form metadata: system name, operator, version, deployment. */
  meta?: Record<string, string>;
  generatedAt?: Date;
}

export interface Report {
  generator: string;
  format: 'markdown' | 'json' | 'csv' | 'html' | 'text';
  content: string;
}

/**
 * Turns traces into a document. The core ships a neutral run log; industry packs supply
 * generators for their own record-keeping formats.
 */
export interface ReportGenerator {
  readonly name: string;
  readonly format: Report['format'];
  generate(input: ReportInput): Report | Promise<Report>;
}

export function groupByRun(events: readonly TraceEvent[]): Map<string, TraceEvent[]> {
  const runs = new Map<string, TraceEvent[]>();
  for (const e of events) {
    const list = runs.get(e.runId) ?? [];
    list.push(e);
    runs.set(e.runId, list);
  }
  for (const list of runs.values()) list.sort((a, b) => a.seq - b.seq);
  return runs;
}

const iso = (ts: number) => new Date(ts).toISOString();
const cell = (s: string | number) => String(s).replace(/\|/g, '\\|').replace(/\n/g, ' ');

/** Domain-neutral Markdown log: per run, what started it, every model step, tool call, auditor decision and outcome. */
export const runLogReport: ReportGenerator = {
  name: 'run-log',
  format: 'markdown',
  generate(input) {
    const lines: string[] = ['# Agent run log', ''];
    lines.push(`- Generated: ${(input.generatedAt ?? new Date()).toISOString()}`);
    lines.push(`- Trace schema: v${TRACE_SCHEMA_VERSION}`);
    for (const [k, v] of Object.entries(input.meta ?? {})) lines.push(`- ${k}: ${v}`);
    lines.push('');

    for (const [runId, events] of groupByRun(input.events)) {
      const first = events[0]!;
      const last = events.at(-1)!;
      const end = events.find((e) => e.kind === 'run_end' || e.kind === 'pipeline_end');
      lines.push(`## Run \`${runId}\``, '');
      lines.push(`- Window: ${iso(first.ts)} to ${iso(last.ts)}`);
      if (end && (end.kind === 'run_end' || end.kind === 'pipeline_end')) {
        lines.push(`- Outcome: **${end.status}**${end.reason ? ` (${end.reason})` : ''}`);
      }
      lines.push('', '| seq | time | event | detail |', '|---|---|---|---|');
      for (const e of events) {
        let detail = '';
        switch (e.kind) {
          case 'run_start': detail = `tools: ${e.tools.join(', ') || 'none'}`; break;
          case 'model_step': {
            const u = e.modelStep.usage;
            const what = e.modelStep.type === 'tool_call' ? `call ${e.modelStep.tool}` : 'final answer';
            const model = u?.model ? ` [${u.model}${u.cached ? ', cached' : ''}]` : '';
            const cost = e.costUsd !== undefined ? ` $${e.costUsd.toFixed(4)}` : '';
            detail = `${what}${model}${cost}`;
            break;
          }
          case 'model_retry': detail = `attempt ${e.attempt} failed: ${e.error}`; break;
          case 'tool_result': detail = `${e.tool} ${e.ok ? 'ok' : `failed (${e.errorKind}): ${e.error}`} in ${e.durationMs}ms`; break;
          case 'audit': detail = `${e.auditor}.${e.hook} -> ${e.action}${e.reason ? `: ${e.reason}` : ''}`; break;
          case 'run_end': detail = `${e.status} after ${e.steps} steps`; break;
          case 'pipeline_start': detail = `phases: ${e.phases.join(' -> ')}`; break;
          case 'phase_start': detail = `${e.phase} attempt ${e.attempt} (run ${e.childRunId})${e.downgraded ? ', downgraded model' : ''}`; break;
          case 'phase_gate': detail = `${e.phase}/${e.gate} -> ${e.action}${e.to ? ` to ${e.to}` : ''}${e.reason ? `: ${e.reason}` : ''}`; break;
          case 'phase_end': detail = `${e.phase} ${e.status} after ${e.attempts} attempt(s)`; break;
          case 'pipeline_end': detail = `${e.status}${e.costUsd !== undefined ? `, $${e.costUsd.toFixed(4)}` : ''}`; break;
        }
        lines.push(`| ${e.seq} | ${iso(e.ts)} | ${e.kind} | ${cell(detail)} |`);
      }
      lines.push('');
    }

    const { total, byModel } = summarizeUsage(input.events);
    if (total.calls) {
      lines.push('## Cost', '');
      lines.push(`- Model calls: ${total.calls} (${total.cachedCalls} from cache, ${total.unpricedCalls} unpriced)`);
      lines.push(`- Tokens: ${total.inputTokens} in, ${total.outputTokens} out, ${total.cacheReadTokens} cache read`);
      lines.push(`- Cost: $${total.costUsd.toFixed(4)}${total.unpricedCalls ? ' (excludes unpriced calls)' : ''}`, '');
      lines.push('| model | calls | input tokens | output tokens | cost (USD) |', '|---|---|---|---|---|');
      for (const [model, t] of Object.entries(byModel)) {
        lines.push(`| ${cell(model)} | ${t.calls} | ${t.inputTokens} | ${t.outputTokens} | ${t.costUsd.toFixed(4)} |`);
      }
      lines.push('');
    }

    if (input.eval) {
      lines.push('## Evaluation', '', `${input.eval.passed}/${input.eval.total} cases passed`, '');
      lines.push('| case | result | pass rate |', '|---|---|---|');
      for (const c of input.eval.cases) {
        lines.push(`| ${cell(c.name)} | ${c.pass ? 'PASS' : 'FAIL'} | ${Math.round(c.passRate * 100)}% |`);
      }
      lines.push('');
    }
    return { generator: 'run-log', format: 'markdown', content: lines.join('\n') };
  },
};
