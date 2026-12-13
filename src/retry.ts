import { AbortedError, NonRetryableError, TimeoutError } from './errors.js';

export interface RetryPolicy {
  /** Total attempts including the first. 1 disables retry. */
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  /** Full jitter in [delay/2, delay]. Disable for deterministic tests. */
  jitter: boolean;
  isRetryable: (err: unknown) => boolean;
}

export const defaultRetryPolicy: RetryPolicy = {
  maxAttempts: 3,
  baseDelayMs: 250,
  maxDelayMs: 8_000,
  jitter: true,
  isRetryable: (err) => !(err instanceof AbortedError || err instanceof NonRetryableError),
};

export function backoffDelay(
  attempt: number,
  policy: Pick<RetryPolicy, 'baseDelayMs' | 'maxDelayMs' | 'jitter'>,
  rand: () => number = Math.random,
): number {
  const exp = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (attempt - 1));
  return policy.jitter ? Math.floor(exp / 2 + rand() * (exp / 2)) : exp;
}

function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new AbortedError('aborted');
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortReason(signal);
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortReason(signal));
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortReason(signal!));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface RetryHooks {
  signal?: AbortSignal;
  onRetry?: (attempt: number, err: unknown, delayMs: number) => void;
}

export async function withRetry<T>(
  fn: (attempt: number) => Promise<T>,
  policy: RetryPolicy,
  hooks: RetryHooks = {},
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    throwIfAborted(hooks.signal);
    try {
      return await fn(attempt);
    } catch (err) {
      if (hooks.signal?.aborted) throw abortReason(hooks.signal);
      if (attempt >= policy.maxAttempts || !policy.isRetryable(err)) throw err;
      const delay = backoffDelay(attempt, policy);
      hooks.onRetry?.(attempt, err, delay);
      await sleep(delay, hooks.signal);
    }
  }
}

/**
 * Runs `fn` with a child signal that aborts after `ms` or when `parent` aborts.
 * Settles on abort even if `fn` ignores its signal, so a hung call can never hang the loop.
 */
export async function withTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  ms: number,
  parent?: AbortSignal,
  label = 'operation',
): Promise<T> {
  const ctrl = new AbortController();
  const onParentAbort = () => ctrl.abort(abortReason(parent!));
  if (parent?.aborted) onParentAbort();
  else parent?.addEventListener('abort', onParentAbort, { once: true });

  const aborted = new Promise<never>((_, reject) => {
    const fail = () => reject(abortReason(ctrl.signal));
    if (ctrl.signal.aborted) fail();
    else ctrl.signal.addEventListener('abort', fail, { once: true });
  });
  const timer = setTimeout(
    () => ctrl.abort(new TimeoutError(`${label} timed out after ${ms}ms`)),
    ms,
  );
  const work = Promise.resolve().then(() => fn(ctrl.signal));
  work.catch(() => undefined); // a late rejection after we stopped waiting must not go unhandled
  try {
    return await Promise.race([work, aborted]);
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener('abort', onParentAbort);
  }
}
