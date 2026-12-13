import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ToolErrorKind } from './errors.js';
import type { ModelStep, PhaseStatus, PipelineStatus, RunStatus } from './types.js';

export type AuditHook = 'onToolCall' | 'onToolResult' | 'onFinal';

export type TraceEventBody =
  | { kind: 'run_start'; input: unknown; tools: string[] }
  | { kind: 'model_step'; step: number; modelStep: ModelStep; costUsd?: number }
  | { kind: 'model_retry'; step: number; attempt: number; error: string; delayMs: number }
  | {
      kind: 'tool_result';
      step: number;
      callId: string;
      tool: string;
      ok: true;
      output: unknown;
      durationMs: number;
    }
  | {
      kind: 'tool_result';
      step: number;
      callId: string;
      tool: string;
      ok: false;
      error: string;
      errorKind: ToolErrorKind;
      durationMs: number;
    }
  | {
      kind: 'audit';
      step: number;
      auditor: string;
      hook: AuditHook;
      action: 'pass' | 'veto' | 'halt';
      reason?: string;
    }
  | { kind: 'run_end'; status: RunStatus; steps: number; output?: unknown; reason?: string }
  | { kind: 'pipeline_start'; goal: unknown; phases: string[] }
  | { kind: 'phase_start'; phase: string; attempt: number; childRunId: string; downgraded?: boolean }
  | {
      kind: 'phase_gate';
      phase: string;
      attempt: number;
      gate: string;
      action: 'pass' | 'veto' | 'halt' | 'rewind';
      reason?: string;
      to?: string;
    }
  | { kind: 'phase_end'; phase: string; status: PhaseStatus; attempts: number; reason?: string }
  | { kind: 'pipeline_end'; status: PipelineStatus; reason?: string; costUsd?: number };

/**
 * Bump on any breaking change to event shapes. Consumers (replay, scorers, report generators)
 * check it so old recordings fail loudly instead of being misread.
 */
export const TRACE_SCHEMA_VERSION = 1 as const;

export type TraceEvent = { v: typeof TRACE_SCHEMA_VERSION; runId: string; seq: number; ts: number } & TraceEventBody;

/** Stamps the envelope on a body. Used by the loop and the pipeline. */
export function makeEvent(runId: string, seq: number, ts: number, body: TraceEventBody): TraceEvent {
  return { v: TRACE_SCHEMA_VERSION, runId, seq, ts, ...body };
}

/** Receives every event of a run, in order. Errors thrown here are collected, never fatal. */
export interface TraceSink {
  write(event: TraceEvent): void | Promise<void>;
}

export class MemoryTraceSink implements TraceSink {
  readonly events: TraceEvent[] = [];
  write(event: TraceEvent): void {
    this.events.push(event);
  }
}

/** Appends one JSON object per line. Synchronous writes, so the file is complete if the process dies. */
export class JsonlTraceSink implements TraceSink {
  constructor(readonly path: string) {
    mkdirSync(dirname(path), { recursive: true });
  }
  write(event: TraceEvent): void {
    appendFileSync(this.path, JSON.stringify(event) + '\n');
  }
}

export function readJsonlTrace(path: string): TraceEvent[] {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line, i) => {
      const event = JSON.parse(line) as { v?: unknown };
      if (event.v !== TRACE_SCHEMA_VERSION) {
        const got = JSON.stringify(event.v) ?? 'missing';
        throw new Error(
          `${path}:${i + 1}: trace schema v${got} is not supported (expected v${String(TRACE_SCHEMA_VERSION)})`,
        );
      }
      return event as TraceEvent;
    });
}
