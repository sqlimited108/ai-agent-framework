/**
 * End-to-end demo: research -> plan -> consider -> decision -> execute -> production -> delivery,
 * with cited research, an industry pack, cost tracking and an audit report.
 *
 * Runs offline with a scripted model. To use a real model, set AGENT_MODEL_CONFIG, e.g.
 *   AGENT_MODEL_CONFIG='{"provider":"anthropic","model":"claude-opus-5-5"}'
 *   AGENT_MODEL_CONFIG='{"provider":"openai-compatible","baseURL":"http://localhost:11434/v1","model":"llama3.1"}'
 *
 *   npm run example
 */
import {
  ANTHROPIC_PRICES_2026_11,
  JsonlTraceSink,
  MemoryTraceSink,
  SourceLedger,
  createModel,
  memorySource,
  pipelineFromPacks,
  researchPack,
  runLogReport,
  runPipeline,
  type ModelAdapter,
  type ModelConfig,
  type ModelStep,
} from '../src/index.js';
import { customerSupportPack } from './packs.js';

const policy = memorySource('policy', [
  {
    key: 'refunds',
    title: 'Refund policy',
    content:
      'Customers can request a full refund within 30 days of delivery. Refunds go back to the original payment method.',
    uri: 'https://help.example.com/refunds',
  },
]);

/** Offline stand-in that answers each phase with a valid output, so the demo runs without a key. */
function demoModel(): ModelAdapter {
  const usage = { model: 'claude-haiku-5-5', inputTokens: 1200, outputTokens: 300 };
  const final = (output: unknown): ModelStep => ({ type: 'final', output, usage });
  const script: Record<string, ModelStep[]> = {
    research: [
      { type: 'tool_call', callId: 'r1', tool: 'search_sources', input: { query: 'refund delivery' }, usage },
      final({
        findings: [
          {
            claim: 'Full refunds are allowed within 30 days of delivery',
            sourceIds: ['S1'],
            quote: 'full refund within 30 days of delivery',
          },
        ],
      }),
    ],
    plan: [
      final({
        steps: [
          { id: 's1', description: 'Confirm the order is within 30 days', sourceIds: ['S1'] },
          { id: 's2', description: 'Approve the refund and reply', dependsOn: ['s1'] },
        ],
        successCriteria: ['Customer receives a policy-compliant answer'],
      }),
    ],
    consider: [
      final({
        risks: [{ risk: 'Order is outside the window', severity: 'medium', mitigation: 'Check delivery date first' }],
      }),
    ],
    decision: [
      final({ decision: 'proceed', rationale: 'Within policy', chosenApproach: 'Approve and reply', sourceIds: ['S1'] }),
    ],
    execute: [
      final({
        results: [
          { stepId: 's1', ok: true, outcome: 'Delivered 12 days ago' },
          { stepId: 's2', ok: true, outcome: 'Refund approved' },
        ],
      }),
    ],
    production: [
      final({
        artifacts: [{ name: 'reply', kind: 'email', content: 'Your refund is approved.' }],
        checks: [{ name: 'policy-compliant', passed: true }],
      }),
    ],
    delivery: [
      {
        type: 'tool_call',
        callId: 'd1',
        tool: 'send_reply',
        input: { ticketId: 'T-1', body: 'Your refund is approved.' },
        usage,
      },
      final({ summary: 'Refund approved and customer notified', deliverables: ['reply to T-1'] }),
    ],
  };
  return {
    next(ctx) {
      const phase = (ctx.history[0] as { content: { phase: string } }).content.phase;
      const step = script[phase]?.shift();
      return step ? Promise.resolve(step) : Promise.reject(new Error(`demo has no answer for ${phase}`));
    },
  };
}

async function main() {
  const configured = process.env.AGENT_MODEL_CONFIG;
  const model = configured ? await createModel(JSON.parse(configured) as ModelConfig) : demoModel();

  const ledger = new SourceLedger({ domains: ['help.example.com'] });
  const memory = new MemoryTraceSink();
  const result = await runPipeline(
    pipelineFromPacks({
      goal: 'Ticket T-1: customer asks for a refund on an order delivered 12 days ago.',
      model,
      packs: [researchPack({ sources: [policy], ledger, audit: { requireTrusted: true } }), customerSupportPack],
      trace: [memory, new JsonlTraceSink('.traces/quickstart.jsonl')],
      runOptions: { pricing: ANTHROPIC_PRICES_2026_11 },
      maxCostUsd: 1,
    }),
  );

  console.log(`status: ${result.status}${result.reason ? ` (${result.reason})` : ''}`);
  console.log(`cost: $${result.usage.costUsd.toFixed(4)} over ${result.usage.calls} model calls`);
  console.log('delivery:', result.outputs.delivery);
  const report = await runLogReport.generate({ events: memory.events, meta: { system: 'quickstart' } });
  console.log(`\n${report.content.split('\n').slice(0, 12).join('\n')}\n...`);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
