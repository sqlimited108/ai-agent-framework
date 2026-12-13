import type { TraceEvent } from '../trace.js';

const VOLATILE = new Set(['runId', 'ts', 'durationMs', 'delayMs']);

/** Strips run ids, timestamps and durations so two traces of the same behaviour compare equal. */
export function normalizeTrace(events: readonly TraceEvent[]): Record<string, unknown>[] {
  return events.map((e) => Object.fromEntries(Object.entries(e).filter(([k]) => !VOLATILE.has(k))));
}
