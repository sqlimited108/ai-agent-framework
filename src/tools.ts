import type { z } from 'zod';
import type { ToolSpec } from './types.js';

export interface ToolContext {
  runId: string;
  step: number;
  callId: string;
  /** Aborted on tool timeout, run timeout, or caller cancel. Long-running tools should honour it. */
  signal: AbortSignal;
}

export interface Tool<S extends z.ZodTypeAny = z.ZodTypeAny, O = unknown> {
  readonly name: string;
  readonly description: string;
  /** Validated before `run` is called. Invalid input is reported back to the model, not thrown. */
  readonly input: S;
  /** Overrides the run-level `toolTimeoutMs` for this tool. */
  readonly timeoutMs?: number;
  run(input: z.output<S>, ctx: ToolContext): Promise<O>;
}

/** Identity helper that infers the input type of `run` from the schema. */
export function defineTool<S extends z.ZodTypeAny, O>(tool: Tool<S, O>): Tool<S, O> {
  return tool;
}

export class ToolRegistry {
  private readonly byName = new Map<string, Tool>();

  constructor(tools: readonly Tool[] = []) {
    for (const tool of tools) {
      if (this.byName.has(tool.name)) throw new Error(`duplicate tool name: ${tool.name}`);
      this.byName.set(tool.name, tool);
    }
  }

  get(name: string): Tool | undefined {
    return this.byName.get(name);
  }

  names(): string[] {
    return [...this.byName.keys()];
  }

  specs(): ToolSpec[] {
    return [...this.byName.values()].map((t) => ({
      name: t.name,
      description: t.description,
      input: t.input,
    }));
  }
}
