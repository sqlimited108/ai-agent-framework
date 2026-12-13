import { z } from 'zod';
import { ScriptExhaustedError, ToolExecutionError } from '../errors.js';
import { defineTool, type Tool } from '../tools.js';
import type { TraceEvent } from '../trace.js';
import type { ModelAdapter, ModelStep } from '../types.js';
import { stableStringify } from '../util.js';

export interface Replay {
  input: unknown;
  model: ModelAdapter;
  tools: Tool[];
  /** Filled during the replayed run whenever behaviour departs from the recording. */
  divergences: string[];
}

type ToolResultEvent = Extract<TraceEvent, { kind: 'tool_result' }>;

/**
 * Rebuilds a recorded run with no network and no side effects: the model returns the recorded
 * steps, and each tool returns its recorded result. Run it again with the current auditors to
 * regression-test them against real traffic. Failed model attempts (model_retry) are not replayed.
 */
export function replayFromTrace(events: readonly TraceEvent[], runId?: string): Replay {
  const id = runId ?? events.find((e) => e.kind === 'run_start')?.runId;
  const own = events.filter((e) => e.runId === id);
  const start = own.find((e): e is Extract<TraceEvent, { kind: 'run_start' }> => e.kind === 'run_start');
  if (!start) throw new Error('trace has no run_start event');

  const steps: ModelStep[] = [];
  const inputs = new Map<string, unknown>();
  const results = new Map<string, ToolResultEvent>();
  for (const e of own) {
    if (e.kind === 'model_step') {
      steps.push(e.modelStep);
      if (e.modelStep.type === 'tool_call') inputs.set(e.modelStep.callId, e.modelStep.input);
    } else if (e.kind === 'tool_result') {
      results.set(e.callId, e);
    }
  }

  const divergences: string[] = [];
  let index = 0;
  const model: ModelAdapter = {
    next() {
      const step = steps[index++];
      if (!step) {
        divergences.push(`model step ${index} requested; recording has ${steps.length}`);
        return Promise.reject(new ScriptExhaustedError('replay exhausted'));
      }
      return Promise.resolve(step);
    },
  };

  const tools = start.tools.map((name) =>
    defineTool({
      name,
      description: `replay of ${name}`,
      input: z.unknown(),
      run(input, ctx) {
        const rec = results.get(ctx.callId);
        if (!rec || rec.tool !== name) {
          divergences.push(`call ${ctx.callId} to "${name}" was not recorded`);
          return Promise.reject(new ToolExecutionError('replay divergence: unrecorded call'));
        }
        if (stableStringify(input) !== stableStringify(inputs.get(ctx.callId))) {
          divergences.push(`call ${ctx.callId} to "${name}" has different input than recorded`);
        }
        return rec.ok
          ? Promise.resolve(rec.output)
          : Promise.reject(new ToolExecutionError(rec.error, rec.errorKind));
      },
    }),
  );

  return { input: start.input, model, tools, divergences };
}
