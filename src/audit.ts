import type { AuditHook } from './trace.js';
import type { ToolCallStep, ToolTurn, Turn } from './types.js';

/**
 * pass: continue.
 * veto: reject this step; the reason is fed back to the model so it can correct itself.
 * halt: stop the run immediately with status "halted".
 */
export type Verdict =
  | { action: 'pass' }
  | { action: 'veto'; reason: string }
  | { action: 'halt'; reason: string };

export const pass = (): Verdict => ({ action: 'pass' });
export const veto = (reason: string): Verdict => ({ action: 'veto', reason });
export const halt = (reason: string): Verdict => ({ action: 'halt', reason });

export interface AuditContext {
  runId: string;
  step: number;
  history: readonly Turn[];
}

type MaybePromise<T> = T | Promise<T>;

/**
 * An auditor watches the run at three points and can veto or halt. Auditors run in order;
 * the first halt wins, otherwise the first veto wins. An auditor that throws halts the run (fail closed).
 */
export interface Auditor {
  readonly name: string;
  onToolCall?(call: ToolCallStep, ctx: AuditContext): MaybePromise<Verdict>;
  onToolResult?(result: ToolTurn, ctx: AuditContext): MaybePromise<Verdict>;
  onFinal?(output: unknown, ctx: AuditContext): MaybePromise<Verdict>;
}

export type { AuditHook };
