import { z } from 'zod';
import type { Usage } from './cost.js';
import type { ToolErrorKind } from './errors.js';

/** One decision by the model: call a tool, or finish with an output. */
export type ModelStep =
  | { type: 'tool_call'; callId: string; tool: string; input: unknown; usage?: Usage }
  | { type: 'final'; output: unknown; usage?: Usage };

export type ToolCallStep = Extract<ModelStep, { type: 'tool_call' }>;

const usageSchema = z.object({
  inputTokens: z.number().nonnegative(),
  outputTokens: z.number().nonnegative(),
  cacheReadTokens: z.number().nonnegative().optional(),
  cacheWriteTokens: z.number().nonnegative().optional(),
  model: z.string().optional(),
  cached: z.boolean().optional(),
});

export const modelStepSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('tool_call'),
    callId: z.string().min(1),
    tool: z.string().min(1),
    input: z.unknown(),
    usage: usageSchema.optional(),
  }),
  z.object({ type: z.literal('final'), output: z.unknown(), usage: usageSchema.optional() }),
]);

export type ToolTurn =
  | { role: 'tool'; callId: string; tool: string; ok: true; output: unknown }
  | { role: 'tool'; callId: string; tool: string; ok: false; error: string; errorKind: ToolErrorKind };

/** The provider-neutral conversation the loop maintains and hands to the model each step. */
export type Turn =
  | { role: 'user'; content: unknown }
  | { role: 'assistant'; step: ModelStep }
  | ToolTurn
  | { role: 'auditor'; auditor: string; reason: string };

/** What the model sees about a tool. `input` is the zod schema; adapters convert it to JSON Schema. */
export interface ToolSpec {
  name: string;
  description: string;
  input: z.ZodTypeAny;
}

export interface ModelContext {
  runId: string;
  /** Standing instructions for this run (providers send it as the system prompt). */
  instructions?: string;
  step: number;
  history: readonly Turn[];
  tools: readonly ToolSpec[];
  signal: AbortSignal;
}

/**
 * The single seam between the loop and any model. Implement this to plug in a vendor,
 * a local model, a scripted test double, or a replay of a recorded run.
 */
export interface ModelAdapter {
  next(ctx: ModelContext): Promise<ModelStep>;
}

export type RunStatus =
  | 'completed'
  | 'halted'
  /** The model could not satisfy the auditors within maxConsecutiveVetoes. Retryable at a higher level. */
  | 'veto_limit'
  | 'max_steps'
  | 'timeout'
  | 'aborted'
  | 'tool_error_limit'
  /** maxCostUsd or maxTokens reached. */
  | 'budget_exceeded'
  | 'error';

export type PhaseStatus = 'passed' | 'failed' | 'halted' | 'rewound';
export type PipelineStatus = 'completed' | 'failed' | 'halted' | 'aborted' | 'budget_exceeded';
