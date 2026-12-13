import { describe, expect, it } from 'vitest';
import {
  MemoryTraceSink,
  PHASE_ORDER,
  composePhases,
  defaultPhases,
  final,
  runPipeline,
  toolCall,
} from '../src/index.js';
import { addTool, goodOutputs, phaseModel } from './helpers.js';

const allGood = () => Object.fromEntries(Object.entries(goodOutputs).map(([k, v]) => [k, [final(v)]]));

describe('runPipeline', () => {
  it('runs the seven phases in order and returns typed outputs', async () => {
    const model = phaseModel(allGood());
    const sink = new MemoryTraceSink();
    const r = await runPipeline({ goal: 'g', model, phases: defaultPhases(), trace: sink });
    expect(r.status).toBe('completed');
    expect(model.seen).toEqual([...PHASE_ORDER]);
    expect(Object.keys(r.outputs)).toEqual([...PHASE_ORDER]);
    // defaults applied by the schema
    expect(r.outputs.research).toEqual({ findings: ['f1'], sources: [], openQuestions: [] });
    const kinds = sink.events.filter((e) => e.runId === r.runId).map((e) => e.kind);
    expect(kinds[0]).toBe('pipeline_start');
    expect(kinds.at(-1)).toBe('pipeline_end');
  });

  it('gives each phase the previous outputs', async () => {
    const seenPrevious: unknown[] = [];
    const answers = allGood();
    const model = phaseModel(answers);
    const wrapped = {
      next: (ctx: Parameters<typeof model.next>[0]) => {
        seenPrevious.push((ctx.history[0] as { content: { previous: object } }).content.previous);
        return model.next(ctx);
      },
    };
    await runPipeline({ goal: 'g', model: wrapped, phases: defaultPhases() });
    expect(Object.keys(seenPrevious[1] as object)).toEqual(['research']);
  });

  it('retries a phase whose output fails the schema, then moves on', async () => {
    const answers = allGood();
    answers.plan = [final({ steps: [] }), final({ steps: [] }), final({ steps: [] }), final(goodOutputs.plan)];
    const r = await runPipeline({ goal: 'g', model: phaseModel(answers), phases: defaultPhases() });
    expect(r.status).toBe('completed');
    const plan = r.phases.find((p) => p.phase === 'plan')!;
    expect(plan.attempts).toBe(2);
  });

  it('fails when a phase exhausts its attempts', async () => {
    const answers = allGood();
    answers.execute = Array.from({ length: 2 }, () =>
      final({ results: [{ stepId: 's1', ok: false, outcome: 'broke' }] }),
    );
    const r = await runPipeline({ goal: 'g', model: phaseModel(answers), phases: defaultPhases() });
    expect(r.status).toBe('failed');
    expect(r.reason).toContain('execute');
    expect(r.reason).toContain('broke');
    expect(r.outputs.production).toBeUndefined();
  });

  it('rewinds to plan when the decision is "revise"', async () => {
    const answers = allGood();
    answers.plan = [final(goodOutputs.plan), final(goodOutputs.plan)];
    answers.consider = [final(goodOutputs.consider), final(goodOutputs.consider)];
    answers.decision = [
      final({ decision: 'revise', rationale: 'too risky', chosenApproach: '' }),
      final(goodOutputs.decision),
    ];
    const model = phaseModel(answers);
    const r = await runPipeline({ goal: 'g', model, phases: defaultPhases() });
    expect(r.status).toBe('completed');
    expect(model.seen.slice(0, 7)).toEqual(['research', 'plan', 'consider', 'decision', 'plan', 'consider', 'decision']);
    expect(r.phases.find((p) => p.status === 'rewound')?.reason).toBe('too risky');
  });

  it('halts when the decision is "abort"', async () => {
    const answers = allGood();
    answers.decision = [final({ decision: 'abort', rationale: 'illegal', chosenApproach: '' })];
    const r = await runPipeline({ goal: 'g', model: phaseModel(answers), phases: defaultPhases() });
    expect(r.status).toBe('halted');
    expect(r.reason).toContain('illegal');
    expect(r.outputs.execute).toBeUndefined();
  });

  it('stops after the rewind limit', async () => {
    const revise = final({ decision: 'revise', rationale: 'again', chosenApproach: '' });
    const answers = allGood();
    answers.plan = Array.from({ length: 5 }, () => final(goodOutputs.plan));
    answers.consider = Array.from({ length: 5 }, () => final(goodOutputs.consider));
    answers.decision = Array.from({ length: 5 }, () => revise);
    const r = await runPipeline({ goal: 'g', model: phaseModel(answers), phases: defaultPhases(), maxRewinds: 1 });
    expect(r.status).toBe('failed');
    expect(r.reason).toContain('rewind limit');
  });

  it('lets a phase use tools', async () => {
    const answers = allGood();
    answers.execute = [toolCall('add', { a: 1, b: 1 }, 'c1'), final(goodOutputs.execute)];
    const phases = composePhases({ packs: [{ name: 't', phases: { execute: { tools: [addTool] } } }] });
    const r = await runPipeline({ goal: 'g', model: phaseModel(answers), phases });
    expect(r.status).toBe('completed');
  });
});
