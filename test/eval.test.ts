import { describe, expect, it } from 'vitest';
import {
  MemoryTraceSink,
  ScriptedModel,
  auditCleanlinessScorer,
  completedScorer,
  final,
  formatReport,
  normalizeTrace,
  outputSchemaAuditor,
  replayFromTrace,
  runAgent,
  runEval,
  runLogReport,
  stepEfficiencyScorer,
  toolCall,
  toolReliabilityScorer,
} from '../src/index.js';
import { z } from 'zod';
import { addTool, failTool, fakeClock } from './helpers.js';

async function record() {
  const sink = new MemoryTraceSink();
  await runAgent({
    model: new ScriptedModel([toolCall('add', { a: 2, b: 2 }, 'c1'), toolCall('fail', {}, 'c2'), final({ sum: 4 })]),
    input: 'add 2 and 2',
    tools: [addTool, failTool],
    trace: sink,
    runId: 'rec',
    now: fakeClock(),
  });
  return sink.events;
}

describe('replay', () => {
  it('reproduces a recorded run exactly, with no real tools', async () => {
    const recorded = await record();
    const replay = replayFromTrace(recorded);
    const sink = new MemoryTraceSink();
    const r = await runAgent({ ...replay, trace: sink, runId: 'replayed', now: fakeClock() });
    expect(r.status).toBe('completed');
    expect(replay.divergences).toEqual([]);
    expect(normalizeTrace(sink.events)).toEqual(normalizeTrace(recorded));
  });

  it('re-checks a recording against a new auditor', async () => {
    const replay = replayFromTrace(await record());
    const r = await runAgent({ ...replay, auditors: [outputSchemaAuditor(z.object({ sum: z.string() }))] });
    // the recorded model only had one final answer, so the stricter auditor makes the replay run dry
    expect(r.status).toBe('error');
    expect(replay.divergences[0]).toMatch(/model step 4 requested/);
  });

  it('matches the golden trace', async () => {
    expect(normalizeTrace(await record())).toMatchSnapshot();
  });
});

describe('runEval and scoring', () => {
  it('reports pass rate, scores and failures', async () => {
    const report = await runEval([
      {
        name: 'adds',
        setup: () => ({ model: new ScriptedModel([toolCall('add', { a: 1, b: 2 }), final(3)]), input: '', tools: [addTool] }),
        expect: { status: 'completed', output: 3, maxSteps: 2 },
        trials: 3,
        scorers: [completedScorer, toolReliabilityScorer, auditCleanlinessScorer, stepEfficiencyScorer(2)],
      },
      {
        name: 'wrong answer',
        setup: () => ({ model: new ScriptedModel([final(4)]), input: '' }),
        expect: { output: 3 },
      },
      {
        name: 'flaky tool',
        setup: () => ({ model: new ScriptedModel([toolCall('fail', {}), final(1)]), input: '', tools: [failTool] }),
        scorers: [toolReliabilityScorer],
      },
    ]);
    expect(report.passed).toBe(1);
    expect(report.cases[0]!.passRate).toBe(1);
    expect(report.cases[0]!.meanScores).toEqual({
      completed: 1,
      'tool-reliability': 1,
      'audit-cleanliness': 1,
      'step-efficiency': 1,
    });
    expect(report.cases[1]!.trials[0]!.failures[0]).toMatch(/output: expected 3, got 4/);
    expect(report.cases[2]!.trials[0]!.failures[0]).toMatch(/tool-reliability: 0.00/);
    expect(formatReport(report)).toContain('1/3 cases passed');
  });

  it('accepts a partial pass rate when allowed', async () => {
    let i = 0;
    const report = await runEval([
      {
        name: 'flaky',
        setup: () => ({ model: new ScriptedModel([final(i++ % 2)]), input: '' }),
        expect: { output: 0 },
        trials: 4,
        minPassRate: 0.5,
      },
    ]);
    expect(report.cases[0]!.passRate).toBe(0.5);
    expect(report.pass).toBe(true);
  });
});

describe('reports', () => {
  it('renders a neutral run log from traces', async () => {
    const events = await record();
    const report = await runLogReport.generate({ events, meta: { system: 'demo' }, generatedAt: new Date(0) });
    expect(report.format).toBe('markdown');
    expect(report.content).toContain('## Run `rec`');
    expect(report.content).toContain('Outcome: **completed**');
    expect(report.content).toContain('fail failed (exception): boom');
    expect(report.content).toContain('- system: demo');
  });
});
