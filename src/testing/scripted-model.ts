import { ScriptExhaustedError } from '../errors.js';
import type { ModelAdapter, ModelContext, ModelStep } from '../types.js';

export type ScriptEntry =
  | ModelStep
  | Error
  | ((ctx: ModelContext) => ModelStep | Promise<ModelStep>);

/**
 * Deterministic test double: returns the scripted steps in order. An Error entry is thrown
 * (to simulate a failing API call). Tool calls with an empty callId get `call_<step>`.
 */
export class ScriptedModel implements ModelAdapter {
  private index = 0;
  readonly calls: ModelContext[] = [];

  constructor(private readonly script: readonly ScriptEntry[]) {}

  async next(ctx: ModelContext): Promise<ModelStep> {
    this.calls.push(ctx);
    const entry = this.script[this.index++];
    if (entry === undefined) {
      throw new ScriptExhaustedError(`script exhausted after ${this.script.length} entries`);
    }
    if (entry instanceof Error) throw entry;
    const step = typeof entry === 'function' ? await entry(ctx) : entry;
    if (step.type === 'tool_call' && step.callId === '') {
      return { ...step, callId: `call_${ctx.step}` };
    }
    return step;
  }
}

export const toolCall = (tool: string, input: unknown, callId = ''): ModelStep => ({
  type: 'tool_call',
  callId,
  tool,
  input,
});

export const final = (output: unknown): ModelStep => ({ type: 'final', output });
