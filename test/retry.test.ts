import { describe, expect, it } from 'vitest';
import { NonRetryableError, TimeoutError, backoffDelay, withRetry, withTimeout } from '../src/index.js';

const policy = { maxAttempts: 4, baseDelayMs: 1, maxDelayMs: 1, jitter: false, isRetryable: () => true };

describe('retry', () => {
  it('computes capped exponential backoff', () => {
    const p = { baseDelayMs: 100, maxDelayMs: 1000, jitter: false };
    expect([1, 2, 3, 4, 5].map((a) => backoffDelay(a, p))).toEqual([100, 200, 400, 800, 1000]);
  });

  it('keeps jitter within [delay/2, delay]', () => {
    const p = { baseDelayMs: 100, maxDelayMs: 1000, jitter: true };
    expect(backoffDelay(1, p, () => 0)).toBe(50);
    expect(backoffDelay(1, p, () => 0.999)).toBe(99);
  });

  it('retries until success', async () => {
    let n = 0;
    const v = await withRetry(() => (++n < 3 ? Promise.reject(new Error('x')) : Promise.resolve(n)), policy);
    expect(v).toBe(3);
  });

  it('does not retry non-retryable errors under the default predicate', async () => {
    const { defaultRetryPolicy } = await import('../src/index.js');
    let n = 0;
    await expect(
      withRetry(() => { n++; return Promise.reject(new NonRetryableError('no')); }, { ...defaultRetryPolicy, baseDelayMs: 1 }),
    ).rejects.toThrow('no');
    expect(n).toBe(1);
  });

  it('withTimeout rejects a hung promise and aborts its signal', async () => {
    let aborted = false;
    await expect(
      withTimeout((signal) => { signal.addEventListener('abort', () => (aborted = true)); return new Promise(() => undefined); }, 10),
    ).rejects.toBeInstanceOf(TimeoutError);
    expect(aborted).toBe(true);
  });
});
