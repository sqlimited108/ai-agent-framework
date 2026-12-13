import { randomUUID } from 'node:crypto';
import type { AuditContext, Auditor, Verdict } from './audit.js';
import { addUsage, costOf, emptyTotals, type PriceTable, type UsageTotals } from './cost.js';
import {
  AbortedError,
  ModelOutputError,
  TimeoutError,
  ToolExecutionError,
  type ToolErrorKind,
} from './errors.js';
import { defaultRetryPolicy, throwIfAborted, withRetry, withTimeout, type RetryPolicy } from './retry.js';
import { ToolRegistry, type Tool } from './tools.js';
import { makeEvent, type AuditHook, type TraceEventBody, type TraceSink } from './trace.js';
import {
  modelStepSchema,
  type ModelAdapter,
  type ModelStep,
  type RunStatus,
  type ToolCallStep,
  type ToolTurn,
  type Turn,
} from './types.js';
import { errMsg, formatZodError } from './util.js';

export interface Budget {
  /** Model calls allowed in one run. */
  maxSteps: number;
  /** Wall-clock limit for the whole run. */
  timeoutMs: number;
  /** Failed tool calls allowed before the run stops. */
  maxToolErrors: number;
  /** Vetoes in a row allowed before the run halts (stops a model that cannot satisfy an auditor). */
  maxConsecutiveVetoes: number;
  /** Spend limit in USD (needs `pricing`). Checked before every model call. */
  maxCostUsd: number;
  /** Limit on input + output tokens across the run. */
  maxTokens: number;
}

export const defaultBudget: Budget = {
  maxSteps: 20,
  timeoutMs: 120_000,
  maxToolErrors: 5,
  maxConsecutiveVetoes: 3,
  maxCostUsd: Infinity,
  maxTokens: Infinity,
};

export interface RunOptions {
  model: ModelAdapter;
  input: unknown;
  /** Standing instructions (system prompt) passed to the model on every step. */
  instructions?: string;
  tools?: readonly Tool[];
  auditors?: readonly Auditor[];
  budget?: Partial<Budget>;
  /** Retry policy for model calls (transient API errors, malformed output, per-call timeouts). */
  modelRetry?: Partial<RetryPolicy>;
  /** Per model call. Default 60s. */
  modelTimeoutMs?: number;
  /** Per tool call, unless the tool sets its own. Default 30s. */
  toolTimeoutMs?: number;
  trace?: TraceSink | readonly TraceSink[];
  signal?: AbortSignal;
  runId?: string;
  /** Prices used to turn reported token usage into USD. */
  pricing?: PriceTable;
  /** Injectable clock for deterministic traces. */
  now?: () => number;
  /** Prior turns to resume from (the input is still recorded as the first user turn). */
  history?: readonly Turn[];
}

export interface RunResult {
  runId: string;
  status: RunStatus;
  output?: unknown;
  reason?: string;
  steps: number;
  history: Turn[];
  /** Errors thrown by trace sinks. Non-empty means the audit trail is incomplete. */
  traceErrors: string[];
  usage: UsageTotals;
}

interface RunEnd {
  status: RunStatus;
  output?: unknown;
  reason?: string;
}

const isSink = (x: TraceSink | readonly TraceSink[]): x is TraceSink =>
  typeof (x as TraceSink).write === 'function';

/**
 * Runs one bounded agent loop: ask the model for a step, audit it, execute the tool, audit the
 * result, repeat until a final answer passes every auditor or a budget is hit.
 * Never throws for run-level failures; inspect `status` instead.
 */
export async function runAgent(opts: RunOptions): Promise<RunResult> {
  const budget: Budget = { ...defaultBudget, ...opts.budget };
  const retry: RetryPolicy = { ...defaultRetryPolicy, ...opts.modelRetry };
  const modelTimeoutMs = opts.modelTimeoutMs ?? 60_000;
  const toolTimeoutMs = opts.toolTimeoutMs ?? 30_000;
  const registry = new ToolRegistry(opts.tools);
  const auditors = opts.auditors ?? [];
  const runId = opts.runId ?? randomUUID();
  const now = opts.now ?? Date.now;
  const sinks: readonly TraceSink[] = !opts.trace ? [] : isSink(opts.trace) ? [opts.trace] : opts.trace;

  const history: Turn[] = [{ role: 'user', content: opts.input }, ...(opts.history ?? [])];
  const traceErrors: string[] = [];
  let seq = 0;
  let steps = 0;
  const usage = emptyTotals();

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

  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort(new TimeoutError(`run timed out after ${budget.timeoutMs}ms`));
  }, budget.timeoutMs);
  const onCallerAbort = () => ctrl.abort(new AbortedError('run aborted by caller'));
  if (opts.signal?.aborted) onCallerAbort();
  else opts.signal?.addEventListener('abort', onCallerAbort, { once: true });

  async function audit(
    hook: AuditHook,
    step: number,
    invoke: (a: Auditor, ctx: AuditContext) => Verdict | Promise<Verdict> | undefined,
  ): Promise<{ verdict: Verdict; auditor?: string }> {
    let firstVeto: { verdict: Verdict; auditor: string } | undefined;
    for (const auditor of auditors) {
      let verdict: Verdict;
      try {
        const out = invoke(auditor, { runId, step, history: history.slice() });
        if (out === undefined) continue;
        verdict = await out;
      } catch (err) {
        verdict = { action: 'halt', reason: `auditor threw: ${errMsg(err)}` };
      }
      await emit({
        kind: 'audit',
        step,
        auditor: auditor.name,
        hook,
        action: verdict.action,
        ...(verdict.action === 'pass' ? {} : { reason: verdict.reason }),
      });
      if (verdict.action === 'halt') return { verdict, auditor: auditor.name };
      if (verdict.action === 'veto' && !firstVeto) firstVeto = { verdict, auditor: auditor.name };
    }
    return firstVeto ?? { verdict: { action: 'pass' } };
  }

  async function nextModelStep(step: number): Promise<ModelStep> {
    return withRetry(
      () =>
        withTimeout(
          async (signal) => {
            const raw = await opts.model.next({
              runId,
              ...(opts.instructions !== undefined ? { instructions: opts.instructions } : {}),
              step,
              history: history.slice(),
              tools: registry.specs(),
              signal,
            });
            const parsed = modelStepSchema.safeParse(raw);
            if (!parsed.success) {
              throw new ModelOutputError(`invalid model step: ${formatZodError(parsed.error)}`);
            }
            return parsed.data as ModelStep;
          },
          modelTimeoutMs,
          ctrl.signal,
          'model call',
        ),
      retry,
      {
        signal: ctrl.signal,
        onRetry: (attempt, err, delayMs) =>
          void emit({ kind: 'model_retry', step, attempt, error: errMsg(err), delayMs }),
      },
    );
  }

  async function executeTool(
    call: ToolCallStep,
    step: number,
  ): Promise<{ turn: ToolTurn; durationMs: number }> {
    const started = now();
    const base = { role: 'tool' as const, callId: call.callId, tool: call.tool };
    const fail = (errorKind: ToolErrorKind, error: string) => ({
      turn: { ...base, ok: false as const, error, errorKind },
      durationMs: now() - started,
    });

    const tool = registry.get(call.tool);
    if (!tool) {
      const available = registry.names().join(', ') || '(none)';
      return fail('unknown_tool', `unknown tool "${call.tool}"; available: ${available}`);
    }
    const parsed = tool.input.safeParse(call.input);
    if (!parsed.success) {
      return fail('invalid_input', `invalid input for "${call.tool}": ${formatZodError(parsed.error)}`);
    }
    try {
      const output = await withTimeout(
        (signal) => tool.run(parsed.data, { runId, step, callId: call.callId, signal }),
        tool.timeoutMs ?? toolTimeoutMs,
        ctrl.signal,
        `tool "${call.tool}"`,
      );
      return { turn: { ...base, ok: true, output }, durationMs: now() - started };
    } catch (err) {
      if (ctrl.signal.aborted) throw err; // run-level stop, not a tool failure
      const kind =
        err instanceof TimeoutError
          ? 'timeout'
          : err instanceof ToolExecutionError
            ? err.kind
            : 'exception';
      return fail(kind, errMsg(err));
    }
  }

  async function loop(): Promise<RunEnd> {
    let toolErrors = 0;
    let consecutiveVetoes = 0;
    const vetoed = (): RunEnd | undefined => {
      consecutiveVetoes++;
      return consecutiveVetoes >= budget.maxConsecutiveVetoes
        ? { status: 'veto_limit', reason: `${consecutiveVetoes} consecutive vetoes` }
        : undefined;
    };

    while (steps < budget.maxSteps) {
      throwIfAborted(ctrl.signal);
      if (usage.costUsd >= budget.maxCostUsd) {
        return { status: 'budget_exceeded', reason: `spent $${usage.costUsd.toFixed(4)} of $${budget.maxCostUsd} budget` };
      }
      if (usage.inputTokens + usage.outputTokens >= budget.maxTokens) {
        return { status: 'budget_exceeded', reason: `used ${usage.inputTokens + usage.outputTokens} of ${budget.maxTokens} tokens` };
      }
      const step = ++steps;
      const modelStep = await nextModelStep(step);
      const cost = modelStep.usage ? costOf(modelStep.usage, opts.pricing) : undefined;
      addUsage(usage, modelStep.usage, cost);
      await emit({ kind: 'model_step', step, modelStep, ...(cost !== undefined ? { costUsd: cost } : {}) });
      history.push({ role: 'assistant', step: modelStep });

      if (modelStep.type === 'final') {
        const { verdict, auditor } = await audit('onFinal', step, (a, ctx) =>
          a.onFinal?.(modelStep.output, ctx),
        );
        if (verdict.action === 'pass') return { status: 'completed', output: modelStep.output };
        if (verdict.action === 'halt') return { status: 'halted', reason: `${auditor}: ${verdict.reason}` };
        history.push({ role: 'auditor', auditor: auditor!, reason: verdict.reason });
        const end = vetoed();
        if (end) return end;
        continue;
      }

      const pre = await audit('onToolCall', step, (a, ctx) => a.onToolCall?.(modelStep, ctx));
      if (pre.verdict.action === 'halt') {
        return { status: 'halted', reason: `${pre.auditor}: ${pre.verdict.reason}` };
      }
      if (pre.verdict.action === 'veto') {
        // Every tool call gets a tool turn, so adapters can always pair call and result.
        history.push({
          role: 'tool',
          callId: modelStep.callId,
          tool: modelStep.tool,
          ok: false,
          errorKind: 'vetoed',
          error: `vetoed by ${pre.auditor}: ${pre.verdict.reason}`,
        });
        const end = vetoed();
        if (end) return end;
        continue;
      }

      const { turn, durationMs } = await executeTool(modelStep, step);
      history.push(turn);
      await emit(toolResultEvent(turn, step, durationMs));

      const post = await audit('onToolResult', step, (a, ctx) => a.onToolResult?.(turn, ctx));
      if (post.verdict.action === 'halt') {
        return { status: 'halted', reason: `${post.auditor}: ${post.verdict.reason}` };
      }
      if (post.verdict.action === 'veto') {
        history.push({ role: 'auditor', auditor: post.auditor!, reason: post.verdict.reason });
        const end = vetoed();
        if (end) return end;
      } else {
        consecutiveVetoes = 0;
      }

      if (!turn.ok) {
        toolErrors++;
        if (toolErrors >= budget.maxToolErrors) {
          return { status: 'tool_error_limit', reason: `${toolErrors} failed tool calls` };
        }
      }
    }
    return { status: 'max_steps', reason: `step budget of ${budget.maxSteps} exhausted` };
  }

  let end: RunEnd;
  await emit({ kind: 'run_start', input: opts.input, tools: registry.names() });
  try {
    end = await loop();
  } catch (err) {
    if (ctrl.signal.aborted) {
      end = timedOut
        ? { status: 'timeout', reason: `run timed out after ${budget.timeoutMs}ms` }
        : { status: 'aborted', reason: 'run aborted by caller' };
    } else {
      end = { status: 'error', reason: errMsg(err) };
    }
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onCallerAbort);
  }

  await emit({
    kind: 'run_end',
    status: end.status,
    steps,
    ...(end.output !== undefined ? { output: end.output } : {}),
    ...(end.reason !== undefined ? { reason: end.reason } : {}),
  });

  return {
    runId,
    status: end.status,
    ...(end.output !== undefined ? { output: end.output } : {}),
    ...(end.reason !== undefined ? { reason: end.reason } : {}),
    steps,
    history,
    traceErrors,
    usage,
  };
}

function toolResultEvent(turn: ToolTurn, step: number, durationMs: number): TraceEventBody {
  const { callId, tool } = turn;
  return turn.ok
    ? { kind: 'tool_result', step, callId, tool, ok: true, output: turn.output, durationMs }
    : {
        kind: 'tool_result',
        step,
        callId,
        tool,
        ok: false,
        error: turn.error,
        errorKind: turn.errorKind,
        durationMs,
      };
}
