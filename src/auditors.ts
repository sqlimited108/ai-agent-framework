import type { z } from 'zod';
import { halt, pass, veto, type Auditor } from './audit.js';
import { formatZodError, stableStringify } from './util.js';

/** Vetoes a final answer that does not match the schema; the model gets the validation errors and retries. */
export function outputSchemaAuditor(schema: z.ZodTypeAny, name = 'output-schema'): Auditor {
  return {
    name,
    onFinal(output) {
      const parsed = schema.safeParse(output);
      return parsed.success ? pass() : veto(`output does not match schema: ${formatZodError(parsed.error)}`);
    },
  };
}

/** Vetoes the same tool call (same tool, same input) made more than `maxIdenticalCalls` times. Breaks loops. */
export function repetitionAuditor(opts: { maxIdenticalCalls?: number } = {}): Auditor {
  const max = opts.maxIdenticalCalls ?? 3;
  return {
    name: 'repetition',
    onToolCall(call, ctx) {
      const key = `${call.tool}:${stableStringify(call.input)}`;
      const count = ctx.history.filter(
        (t) =>
          t.role === 'assistant' &&
          t.step.type === 'tool_call' &&
          `${t.step.tool}:${stableStringify(t.step.input)}` === key,
      ).length;
      return count > max
        ? veto(`"${call.tool}" called ${count} times with identical input; change approach`)
        : pass();
    },
  };
}

/** Enforces which tools may be called. Use `deny` for side-effecting tools in read-only phases. */
export function toolPolicyAuditor(opts: {
  allow?: readonly string[];
  deny?: readonly string[];
  onViolation?: 'veto' | 'halt';
}): Auditor {
  const act = opts.onViolation === 'veto' ? veto : halt;
  return {
    name: 'tool-policy',
    onToolCall(call) {
      if (opts.deny?.includes(call.tool)) return act(`tool "${call.tool}" is denied by policy`);
      if (opts.allow && !opts.allow.includes(call.tool)) {
        return act(`tool "${call.tool}" is not in the allow list`);
      }
      return pass();
    },
  };
}
