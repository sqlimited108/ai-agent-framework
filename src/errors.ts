/** Base class for every error raised by the framework. */
export class AgentError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** An operation exceeded its time limit. Retryable by default. */
export class TimeoutError extends AgentError {}

/** The run was cancelled by the caller's AbortSignal. Never retried. */
export class AbortedError extends AgentError {}

/** Errors that must not be retried, whatever the retry policy says. */
export class NonRetryableError extends AgentError {}

/** The model adapter returned something that is not a valid ModelStep. Retryable. */
export class ModelOutputError extends AgentError {}

/** A scripted or replayed model ran out of recorded steps. */
export class ScriptExhaustedError extends NonRetryableError {}

export type ToolErrorKind = 'unknown_tool' | 'invalid_input' | 'timeout' | 'exception' | 'vetoed';

/** Thrown by a tool to report a failure of a specific kind (used by replay to reproduce recorded errors). */
export class ToolExecutionError extends AgentError {
  constructor(
    message: string,
    readonly kind: ToolErrorKind = 'exception',
  ) {
    super(message);
  }
}
