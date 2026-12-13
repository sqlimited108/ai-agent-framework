import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import {
  MemoryTraceSink,
  ScriptedModel,
  final,
  halt,
  outputSchemaAuditor,
  repetitionAuditor,
  runAgent,
  toolCall,
  toolPolicyAuditor,
  type Auditor,
} from '../src/index.js';
import { addTool } from './helpers.js';

describe('auditors', () => {
  it('vetoes an invalid final answer and lets the model correct it', async () => {
    const model = new ScriptedModel([final({ total: 'x' }), final({ total: 5 })]);
    const r = await runAgent({
      model,
      input: '',
      auditors: [outputSchemaAuditor(z.object({ total: z.number() }))],
    });
    expect(r.status).toBe('completed');
    expect(r.output).toEqual({ total: 5 });
    expect(model.calls[1]!.history.at(-1)).toMatchObject({ role: 'auditor', auditor: 'output-schema' });
  });

  it('halts after too many consecutive vetoes', async () => {
    const model = new ScriptedModel(Array.from({ length: 5 }, () => final('bad')));
    const r = await runAgent({
      model,
      input: '',
      auditors: [outputSchemaAuditor(z.number())],
      budget: { maxConsecutiveVetoes: 2 },
    });
    expect(r.status).toBe('veto_limit');
    expect(r.steps).toBe(2);
  });

  it('vetoes a tool call without running it, and pairs it with a tool turn', async () => {
    let ran = false;
    const tool = { ...addTool, run: () => { ran = true; return Promise.resolve(0); } };
    const r = await runAgent({
      model: new ScriptedModel([toolCall('add', { a: 1, b: 2 }), final('ok')]),
      input: '',
      tools: [tool],
      auditors: [toolPolicyAuditor({ deny: ['add'], onViolation: 'veto' })],
    });
    expect(ran).toBe(false);
    expect(r.status).toBe('completed');
    expect(r.history.find((t) => t.role === 'tool')).toMatchObject({ ok: false, errorKind: 'vetoed' });
  });

  it('halts on a policy violation by default', async () => {
    const r = await runAgent({
      model: new ScriptedModel([toolCall('add', { a: 1, b: 2 })]),
      input: '',
      tools: [addTool],
      auditors: [toolPolicyAuditor({ allow: [] })],
    });
    expect(r.status).toBe('halted');
    expect(r.reason).toContain('tool-policy');
  });

  it('breaks identical-call loops', async () => {
    const model = new ScriptedModel([
      ...Array.from({ length: 3 }, () => toolCall('add', { a: 1, b: 1 })),
      toolCall('add', { b: 1, a: 1 }), // same input, different key order
      final('stopped'),
    ]);
    const r = await runAgent({ model, input: '', tools: [addTool], auditors: [repetitionAuditor({ maxIdenticalCalls: 3 })] });
    expect(r.status).toBe('completed');
    expect(r.history.filter((t) => t.role === 'tool' && !t.ok)).toHaveLength(1);
  });

  it('fails closed when an auditor throws', async () => {
    const broken: Auditor = { name: 'broken', onFinal: () => { throw new Error('bug'); } };
    const r = await runAgent({ model: new ScriptedModel([final(1)]), input: '', auditors: [broken] });
    expect(r.status).toBe('halted');
    expect(r.reason).toContain('auditor threw: bug');
  });

  it('can halt after seeing a tool result, and traces every verdict', async () => {
    const sink = new MemoryTraceSink();
    const guard: Auditor = { name: 'guard', onToolResult: (t) => (t.ok && t.output === 3 ? halt('3 is forbidden') : { action: 'pass' }) };
    const r = await runAgent({
      model: new ScriptedModel([toolCall('add', { a: 1, b: 2 })]),
      input: '',
      tools: [addTool],
      auditors: [guard],
      trace: sink,
    });
    expect(r.status).toBe('halted');
    expect(sink.events.filter((e) => e.kind === 'audit')).toMatchObject([{ auditor: 'guard', hook: 'onToolResult', action: 'halt' }]);
  });
});
