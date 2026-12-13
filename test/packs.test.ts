import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { composePhases, definePack, final, pipelineFromPacks, runPipeline, toolCall, defineTool } from '../src/index.js';
import { goodOutputs, phaseModel } from './helpers.js';

const sendEmail = defineTool({
  name: 'send_email',
  description: 'Send an email',
  input: z.object({ to: z.string() }),
  run: () => Promise.resolve('sent'),
});

const supportPack = definePack({
  name: 'support',
  context: 'You work for a customer support team. Be courteous.',
  tools: [sendEmail],
  sideEffectTools: ['send_email'],
  phases: { delivery: { appendInstructions: 'Draft the customer reply.' } },
});

describe('domain packs', () => {
  it('prepends pack context and appends phase instructions', () => {
    const phases = composePhases({ packs: [supportPack] });
    expect(phases[0]!.instructions.startsWith('[support] You work for a customer support team')).toBe(true);
    expect(phases.at(-1)!.instructions).toContain('Draft the customer reply.');
  });

  it('rejects overrides of unknown phases', () => {
    expect(() => composePhases({ packs: [{ name: 'x', phases: { nope: {} } }] })).toThrow(/unknown phase/);
  });

  it('replacing a schema drops the default gates', () => {
    const phases = composePhases({ packs: [{ name: 'x', phases: { decision: { output: z.object({ go: z.boolean() }) } } }] });
    expect(phases.find((p) => p.name === 'decision')!.gates).toEqual([]);
  });

  it('blocks side-effecting tools outside act phases', async () => {
    const answers = Object.fromEntries(Object.entries(goodOutputs).map(([k, v]) => [k, [final(v)]]));
    answers.research = [toolCall('send_email', { to: 'x' }, 'c1'), final(goodOutputs.research)];
    answers.delivery = [toolCall('send_email', { to: 'x' }, 'c2'), final(goodOutputs.delivery)];
    const opts = pipelineFromPacks({ goal: 'g', model: phaseModel(answers), packs: [supportPack] });
    const r = await runPipeline(opts);
    expect(r.status).toBe('completed');
    const research = r.phases.find((p) => p.phase === 'research')!.runs[0]!;
    const delivery = r.phases.find((p) => p.phase === 'delivery')!.runs[0]!;
    expect(research.history.find((t) => t.role === 'tool')).toMatchObject({ ok: false, errorKind: 'vetoed' });
    expect(delivery.history.find((t) => t.role === 'tool')).toMatchObject({ ok: true, output: 'sent' });
  });
});
