import { describe, expect, it } from 'vitest';
import {
  ANTHROPIC_PRICES_2026_11,
  MemoryTraceSink,
  ScriptedModel,
  cachedModel,
  composePhases,
  costOf,
  defaultPhases,
  final,
  modelRoutingPack,
  runAgent,
  runLogReport,
  runPipeline,
  toolCall,
  type ModelStep,
  type PriceTable,
} from '../src/index.js';
import { addTool, goodOutputs, phaseModel } from './helpers.js';

const prices: PriceTable = { big: { inputPerMTok: 10, outputPerMTok: 50 }, small: { inputPerMTok: 1, outputPerMTok: 5 } };
const withUsage = (step: ModelStep, model: string, inputTokens = 100_000, outputTokens = 10_000): ModelStep => ({
  ...step,
  usage: { model, inputTokens, outputTokens },
});

describe('cost tracking', () => {
  it('prices usage and refuses to guess unknown models', () => {
    expect(costOf({ model: 'big', inputTokens: 1_000_000, outputTokens: 1_000_000 }, prices)).toBe(60);
    expect(costOf({ model: 'mystery', inputTokens: 1, outputTokens: 1 }, prices)).toBeUndefined();
    expect(costOf({ model: 'claude-opus-5-5', inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 1_000_000 }, ANTHROPIC_PRICES_2026_11)).toBeCloseTo(4.2);
  });

  it('totals usage per run and stamps cost on the trace', async () => {
    const sink = new MemoryTraceSink();
    const r = await runAgent({
      model: new ScriptedModel([withUsage(toolCall('add', { a: 1, b: 1 }), 'big'), withUsage(final(2), 'big')]),
      input: '',
      tools: [addTool],
      pricing: prices,
      trace: sink,
    });
    expect(r.usage).toMatchObject({ calls: 2, inputTokens: 200_000, outputTokens: 20_000, unpricedCalls: 0 });
    expect(r.usage.costUsd).toBeCloseTo(3);
    expect(sink.events.filter((e) => e.kind === 'model_step').map((e) => e.kind === 'model_step' && e.costUsd)).toEqual([1.5, 1.5]);
    const report = await runLogReport.generate({ events: sink.events });
    expect(report.content).toContain('- Cost: $3.0000');
  });

  it('stops before the next model call once the cost budget is spent', async () => {
    const model = new ScriptedModel(Array.from({ length: 5 }, () => withUsage(toolCall('add', { a: 1, b: 1 }), 'big')));
    const r = await runAgent({ model, input: '', tools: [addTool], pricing: prices, budget: { maxCostUsd: 2 } });
    expect(r.status).toBe('budget_exceeded');
    expect(r.steps).toBe(2);
  });

  it('stops on a token budget even without prices', async () => {
    const model = new ScriptedModel(Array.from({ length: 5 }, () => withUsage(toolCall('add', { a: 1, b: 1 }), 'x', 600, 0)));
    const r = await runAgent({ model, input: '', tools: [addTool], budget: { maxTokens: 1000 } });
    expect(r.status).toBe('budget_exceeded');
    expect(r.usage.unpricedCalls).toBe(2);
  });
});

describe('response cache', () => {
  it('serves identical requests from cache with zero billed tokens', async () => {
    const inner = new ScriptedModel([withUsage(final('a'), 'big')]);
    const model = cachedModel(inner);
    const first = await runAgent({ model, input: 'same', pricing: prices });
    const second = await runAgent({ model, input: 'same', pricing: prices });
    expect(second.output).toBe('a');
    expect(model.stats).toEqual({ hits: 1, misses: 1 });
    expect(first.usage.costUsd).toBeCloseTo(1.5);
    expect(second.usage).toMatchObject({ costUsd: 0, cachedCalls: 1 });
  });

  it('misses when the input differs', async () => {
    const model = cachedModel(new ScriptedModel([final('a'), final('b')]));
    await runAgent({ model, input: 'one' });
    const r = await runAgent({ model, input: 'two' });
    expect(r.output).toBe('b');
  });
});

describe('pipeline cost control', () => {
  const answers = (model: string) =>
    Object.fromEntries(Object.entries(goodOutputs).map(([k, v]) => [k, [withUsage(final(v), model)]]));

  it('routes phases to different models and reports usage per phase', async () => {
    const big = phaseModel(answers('big'));
    const small = phaseModel(answers('small'));
    const phases = composePhases({ packs: [modelRoutingPack({ research: small, delivery: small })] });
    const r = await runPipeline({ goal: 'g', model: big, phases, runOptions: { pricing: prices } });
    expect(r.status).toBe('completed');
    expect(small.seen).toEqual(['research', 'delivery']);
    expect(r.usageByPhase.research!.costUsd).toBeCloseTo(0.15);
    expect(r.usageByPhase.decision!.costUsd).toBeCloseTo(1.5);
    expect(r.usage.costUsd).toBeCloseTo(0.15 * 2 + 1.5 * 5);
  });

  it('downgrades to the cheap model near the budget instead of failing', async () => {
    const big = phaseModel(answers('big'));
    const small = phaseModel(answers('small'));
    const r = await runPipeline({
      goal: 'g',
      model: big,
      phases: defaultPhases(),
      runOptions: { pricing: prices },
      maxCostUsd: 5,
      downgrade: { model: small, atFraction: 0.5 },
    });
    expect(r.status).toBe('completed');
    expect(big.seen).toEqual(['research', 'plan']);
    expect(small.seen).toEqual(['consider', 'decision', 'execute', 'production', 'delivery']);
    expect(r.usage.costUsd).toBeLessThanOrEqual(5);
  });

  it('stops with budget_exceeded when the pipeline budget runs out', async () => {
    const r = await runPipeline({
      goal: 'g',
      model: phaseModel(answers('big')),
      phases: defaultPhases(),
      runOptions: { pricing: prices },
      maxCostUsd: 2,
    });
    expect(r.status).toBe('budget_exceeded');
    expect(Object.keys(r.outputs)).toEqual(['research', 'plan']);
  });
});
