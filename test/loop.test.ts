import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  JsonlTraceSink,
  MemoryTraceSink,
  ScriptedModel,
  final,
  readJsonlTrace,
  runAgent,
  toolCall,
  type ModelAdapter,
} from '../src/index.js';
import { addTool, failTool, fakeClock, noRetryDelay, slowTool } from './helpers.js';

describe('runAgent', () => {
  it('completes with a direct final answer', async () => {
    const r = await runAgent({ model: new ScriptedModel([final('hi')]), input: 'q' });
    expect(r.status).toBe('completed');
    expect(r.output).toBe('hi');
    expect(r.steps).toBe(1);
  });

  it('runs a tool and feeds the result back to the model', async () => {
    const model = new ScriptedModel([toolCall('add', { a: 2, b: 3 }), final(5)]);
    const r = await runAgent({ model, input: 'add', tools: [addTool] });
    expect(r.status).toBe('completed');
    expect(r.output).toBe(5);
    expect(model.calls[1]!.history.at(-1)).toMatchObject({ role: 'tool', ok: true, output: 5 });
    expect(model.calls[0]!.tools.map((t) => t.name)).toEqual(['add']);
  });

  it('passes instructions to the model', async () => {
    const model = new ScriptedModel([final(1)]);
    await runAgent({ model, input: 'x', instructions: 'be brief' });
    expect(model.calls[0]!.instructions).toBe('be brief');
  });

  it('reports unknown tools and invalid input to the model instead of throwing', async () => {
    const model = new ScriptedModel([
      toolCall('nope', {}),
      toolCall('add', { a: 'x' }),
      final('done'),
    ]);
    const r = await runAgent({ model, input: '', tools: [addTool] });
    expect(r.status).toBe('completed');
    const toolTurns = r.history.filter((t) => t.role === 'tool');
    expect(toolTurns).toMatchObject([
      { ok: false, errorKind: 'unknown_tool' },
      { ok: false, errorKind: 'invalid_input' },
    ]);
  });

  it('times out a hung tool and keeps going', async () => {
    const model = new ScriptedModel([toolCall('slow', {}), final('ok')]);
    const r = await runAgent({ model, input: '', tools: [slowTool] });
    expect(r.status).toBe('completed');
    expect(r.history.find((t) => t.role === 'tool')).toMatchObject({ ok: false, errorKind: 'timeout' });
  });

  it('stops at the tool error limit', async () => {
    const model = new ScriptedModel(Array.from({ length: 5 }, () => toolCall('fail', {})));
    const r = await runAgent({ model, input: '', tools: [failTool], budget: { maxToolErrors: 2 } });
    expect(r.status).toBe('tool_error_limit');
    expect(r.steps).toBe(2);
  });

  it('stops at the step budget', async () => {
    const model = new ScriptedModel(Array.from({ length: 10 }, (_, i) => toolCall('add', { a: i, b: 1 })));
    const r = await runAgent({ model, input: '', tools: [addTool], budget: { maxSteps: 3 } });
    expect(r.status).toBe('max_steps');
    expect(r.steps).toBe(3);
  });

  it('retries transient model errors with backoff', async () => {
    const sink = new MemoryTraceSink();
    const model = new ScriptedModel([new Error('503'), new Error('503'), final('ok')]);
    const r = await runAgent({ model, input: '', modelRetry: noRetryDelay, trace: sink });
    expect(r.status).toBe('completed');
    expect(sink.events.filter((e) => e.kind === 'model_retry')).toHaveLength(2);
  });

  it('returns error status when retries are exhausted', async () => {
    const model = new ScriptedModel([new Error('a'), new Error('b'), new Error('c')]);
    const r = await runAgent({ model, input: '', modelRetry: noRetryDelay });
    expect(r.status).toBe('error');
    expect(r.reason).toBe('c');
  });

  it('retries malformed model output', async () => {
    let n = 0;
    const model: ModelAdapter = {
      next: () => Promise.resolve(n++ === 0 ? ({ type: 'bogus' } as never) : final('fixed')),
    };
    const r = await runAgent({ model, input: '', modelRetry: noRetryDelay });
    expect(r.status).toBe('completed');
  });

  it('enforces the run timeout even if the model ignores its signal', async () => {
    const model: ModelAdapter = { next: () => new Promise(() => undefined) };
    const r = await runAgent({ model, input: '', budget: { timeoutMs: 30 } });
    expect(r.status).toBe('timeout');
  });

  it('honours the caller abort signal', async () => {
    const ctrl = new AbortController();
    const model: ModelAdapter = { next: () => new Promise(() => undefined) };
    setTimeout(() => ctrl.abort(), 10);
    const r = await runAgent({ model, input: '', signal: ctrl.signal });
    expect(r.status).toBe('aborted');
  });

  it('writes an ordered, versioned trace', async () => {
    const sink = new MemoryTraceSink();
    await runAgent({
      model: new ScriptedModel([toolCall('add', { a: 1, b: 1 }), final(2)]),
      input: 'x',
      tools: [addTool],
      trace: sink,
      runId: 'r1',
      now: fakeClock(),
    });
    expect(sink.events.map((e) => e.kind)).toEqual([
      'run_start',
      'model_step',
      'tool_result',
      'model_step',
      'run_end',
    ]);
    expect(sink.events.map((e) => e.seq)).toEqual([0, 1, 2, 3, 4]);
    expect(sink.events.every((e) => e.v === 1 && e.runId === 'r1')).toBe(true);
  });

  it('collects trace sink errors without failing the run', async () => {
    const r = await runAgent({
      model: new ScriptedModel([final(1)]),
      input: '',
      trace: { write: () => { throw new Error('disk full'); } },
    });
    expect(r.status).toBe('completed');
    expect(r.traceErrors[0]).toBe('disk full');
  });

  it('round-trips a JSONL trace', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'agent-')), 'run.jsonl');
    await runAgent({ model: new ScriptedModel([final('x')]), input: '', trace: new JsonlTraceSink(path) });
    const events = readJsonlTrace(path);
    expect(events.map((e) => e.kind)).toEqual(['run_start', 'model_step', 'run_end']);
  });
});
