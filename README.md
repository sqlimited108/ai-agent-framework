# AI-Agent

A TypeScript framework for running AI agents on any project, unattended, with **reliability**, **auditability** and **cost control** built in. It works with any LLM and any industry.

- **Any model.** One small `ModelAdapter` interface. Ships with adapters for Claude (official SDK), any OpenAI-compatible server (OpenAI, Azure, Ollama, vLLM, LM Studio, OpenRouter, Groq, DeepSeek...) and a scripted model for tests. Add a vendor with `registerProvider`.
- **Seven gated phases.** Every task runs **research → plan → consider → decision → execute → production → delivery**. Each phase has a typed output, auditors inside the loop and gates between phases that can retry, rewind (decision → plan) or halt.
- **Research you can verify.** Pluggable sources (web, documents, files, APIs), a citation ledger (S1, S2...), and an auditor that rejects any claim whose quote is not found in the cited source. Citations carry through to plan, risks and decision.
- **Any industry.** Domain specifics (vocabulary, tools, auditors, gates, eval suites, report formats) live in *packs*. The core has no domain baked in.
- **Cost saving.** Token and USD tracking per step, phase and run; run and pipeline budgets; model routing per phase; automatic downgrade near the budget; a response cache.
- **Audit trail.** Versioned JSONL traces of every model step, tool call, auditor verdict and phase transition. Replay any recorded run offline, score it, and generate reports.

## Install

```bash
npm install            # zod and zod-to-json-schema are the only runtime dependencies
npm install @anthropic-ai/sdk   # only if you use the Claude adapter
```

Node 20+.

```bash
npm run check     # lint + typecheck + tests
npm run example   # full seven-phase run, offline, with a cost and audit report
```

## Quick start: one agent loop

```ts
import { z } from 'zod';
import { createModel, defineTool, runAgent, outputSchemaAuditor, JsonlTraceSink } from 'ai-agent';

const model = await createModel({ provider: 'anthropic', model: 'claude-opus-5-5' });
// or: { provider: 'openai-compatible', baseURL: 'http://localhost:11434/v1', model: 'llama3.1' }
// or: { provider: 'openai-compatible', baseURL: 'https://api.openai.com/v1', model: '...', apiKeyEnv: 'OPENAI_API_KEY' }

const lookup = defineTool({
  name: 'lookup_order',
  description: 'Fetch an order by id',
  input: z.object({ orderId: z.string() }),
  run: async ({ orderId }) => ({ orderId, status: 'shipped' }),
});

const result = await runAgent({
  model,
  input: 'What is the status of order 42?',
  instructions: 'Answer as JSON: {"status": string}',
  tools: [lookup],
  auditors: [outputSchemaAuditor(z.object({ status: z.string() }))],
  budget: { maxSteps: 10, timeoutMs: 60_000, maxCostUsd: 0.5 },
  trace: new JsonlTraceSink('.traces/order.jsonl'),
});

result.status; // 'completed' | 'halted' | 'veto_limit' | 'max_steps' | 'timeout' | 'budget_exceeded' | ...
```

`runAgent` never throws for run-level failures. It returns a status, the full history, usage totals and any trace-sink errors.

## The seven phases

```ts
import { defaultPhases, runPipeline, pipelineFromPacks } from 'ai-agent';

const result = await runPipeline({ goal: 'Migrate the billing service to the new API', model, phases: defaultPhases() });
result.outputs.plan;     // typed: { steps, assumptions, successCriteria }
result.outputs.delivery; // typed: { summary, deliverables, nextSteps }
```

| Phase | Output (zod schema) | Built-in gate |
|---|---|---|
| research | findings, sources, open questions (cited variant via `researchPack`) | citation auditor (with `researchPack`) |
| plan | steps with ids, dependencies and `sourceIds`; assumptions; success criteria | |
| consider | risks (severity, mitigation, `sourceIds`), alternatives, trade-offs | |
| decision | `proceed` / `revise` / `abort`, rationale, conditions | `revise` rewinds to plan, `abort` halts |
| execute | per-step `ok` and outcome | any failed step retries the phase |
| production | artifacts and quality checks | every check must pass |
| delivery | summary, deliverables, next steps | |

Each phase is a bounded agent loop. A phase whose output fails its schema or an auditor gets the reason as feedback and retries (`maxAttempts`, default 2). Rewinds are capped (`maxRewinds`, default 2). Replace or reorder phases freely: `runPipeline` accepts any list of `definePhase(...)`.

## Industry packs

A pack is plain data. The core never imports one.

```ts
import { definePack, composePhases } from 'ai-agent';

const supportPack = definePack({
  name: 'customer-support',
  context: 'You resolve support tickets. Follow policy exactly.',   // prepended to every phase
  tools: [sendReply, lookupOrder],
  sideEffectTools: ['send_reply'],          // blocked outside execute/production/delivery
  auditors: [noCardNumbersAuditor],         // runs in every phase
  phases: {
    research: { appendInstructions: 'Find the policy sections that apply.' },
    production: { gates: [toneCheckGate] },
    decision: { model: strongModel },       // per-phase model
  },
  scorers: [resolutionScorer],              // domain eval scoring
  reports: [ticketAuditReport],             // domain report formats
});

const options = pipelineFromPacks({ goal, model, packs: [supportPack] });
```

See [`examples/packs.ts`](examples/packs.ts) for a customer-support pack and a software-delivery pack.

## Research with verifiable citations

```ts
import { SourceLedger, researchPack, memorySource, fileSource } from 'ai-agent';

const ledger = new SourceLedger({ domains: ['law.example.gov'], sources: ['internal-wiki'] }); // trusted sources
const research = researchPack({
  sources: [fileSource('internal-wiki', './docs'), myWebSearchSource],
  ledger,
  audit: { requireTrusted: true, minDistinctSources: 2 },
});
```

- `search_sources` and `read_source` tools record every document in the ledger with a citation id.
- The research phase must return `{ claim, sourceIds, quote }` findings. The **citation auditor** vetoes any finding whose ids are unknown, whose quote does not appear in the cited text, or (optionally) that cites no trusted source. The model is told why and tries again.
- Later phases can read sources too, and the **citation integrity auditor** rejects any `sourceIds` the ledger has never seen.
- Add a source by implementing `ResearchSource { name, kind, search(query), read?(key) }`: a web search API, a vector store, a database, a regulator's feed.

## Cost control

```ts
import { ANTHROPIC_PRICES_2026_11, cachedModel, FileCacheStore, modelRoutingPack } from 'ai-agent';

const result = await runPipeline(
  pipelineFromPacks({
    goal,
    model: cachedModel(strong, { store: new FileCacheStore('.cache/llm') }),
    packs: [modelRoutingPack({ research: cheap, plan: cheap, delivery: cheap }), supportPack],
    runOptions: { pricing: ANTHROPIC_PRICES_2026_11 },
    maxCostUsd: 2,                                  // whole pipeline
    downgrade: { model: cheap, atFraction: 0.8 },  // switch to the cheap model at 80% of budget
    budget: { maxTokens: 400_000 },                // per phase run
  }),
);
result.usage;        // calls, cached calls, tokens, costUsd
result.usageByPhase; // the same, per phase
```

- Providers report token usage; `pricing` turns it into USD. Unknown models are counted as unpriced, never guessed. The bundled price table is dated; pass your own for billing.
- Budgets are checked before every model call, so a run stops before it overspends, not after.
- `cachedModel` returns identical requests from a memory or file cache at zero cost. Use it for reruns, evals and deterministic sub-tasks.

## Reliability

| Mechanism | Where |
|---|---|
| Step, time, tool-error, veto, cost and token budgets | `runAgent` `budget` |
| Retry with capped exponential backoff and jitter; non-retryable errors (refusals, 4xx) fail fast | `modelRetry`, `NonRetryableError` |
| Per-model-call and per-tool timeouts that settle even if the callee ignores its AbortSignal | `modelTimeoutMs`, `toolTimeoutMs`, `Tool.timeoutMs` |
| Model output validated before use; malformed output is retried | `modelStepSchema` |
| Unknown tools and invalid tool input reported back to the model, not thrown | `executeTool` |
| Auditors at tool call, tool result and final answer: pass, veto (model retries with the reason) or halt. Auditors that throw halt the run (fail closed) | `Auditor` |
| Loop breaking for repeated identical calls | `repetitionAuditor` |
| Allow and deny lists for tools; side-effect tools blocked in read-only phases | `toolPolicyAuditor`, `sideEffectTools` |

## Audit trail, replay and evals

Every event carries `{ v, runId, seq, ts }`. `v` is the trace schema version (`TRACE_SCHEMA_VERSION`, currently 1); readers reject versions they do not understand.

```ts
import { readJsonlTrace, replayFromTrace, runAgent, runEval, runLogReport, completedScorer } from 'ai-agent';

// Replay a recorded run offline, with no API calls and no side effects, under today's auditors.
const replay = replayFromTrace(readJsonlTrace('.traces/order.jsonl'));
const rerun = await runAgent({ ...replay, auditors: currentAuditors });
replay.divergences; // where behaviour departed from the recording

// Measure consistency across repeated trials and score each one.
const report = await runEval([
  { name: 'order status', setup: () => ({ model, input: 'status of 42?', tools }), expect: { status: 'completed' },
    trials: 5, minPassRate: 0.8, scorers: [completedScorer] },
]);

// Turn traces into a document: the neutral run log, or a pack's own format.
const log = await runLogReport.generate({ events, eval: report });
```

Generic scorers: `completedScorer`, `toolReliabilityScorer`, `auditCleanlinessScorer`, `stepEfficiencyScorer(n)`. Packs add domain scorers and report generators through the same interfaces.

## Adding a model provider

```ts
import { registerProvider, createModel, type ModelAdapter } from 'ai-agent';

registerProvider('my-gateway', (config) => myGatewayAdapter(config)); // returns a ModelAdapter
const model = await createModel({ provider: 'my-gateway', model: 'x', region: 'ap-southeast-1' });
```

A `ModelAdapter` has one method, `next(ctx)`, which receives the instructions, the provider-neutral history, the tool specs (zod schemas; `toolJsonSchema` converts them) and an AbortSignal, and returns either a tool call or a final answer, plus optional token usage.

## Layout

```
src/
  loop.ts            bounded agent loop (budgets, retries, timeouts, auditors, tracing)
  pipeline.ts        phase runner (retries, gates, rewinds, cost budget, downgrade)
  phases.ts          the seven default phases, output schemas and gates
  packs.ts           domain packs, phase composition, model routing
  research.ts        sources, citation ledger, citation auditors, research pack
  audit.ts           auditor interface;  auditors.ts  built-in auditors
  cost.ts            usage, pricing, totals;  cache.ts  response cache
  trace.ts           versioned trace events and sinks;  report.ts  report generators
  eval/              replay, eval runner, scorers, trace normalisation
  providers/         anthropic, openai-compatible, registry
  testing/           ScriptedModel for deterministic tests
examples/            quickstart and two example industry packs
test/                vitest suites for every layer
```

## Limits worth knowing

- One tool call per model step. The bundled adapters disable parallel tool use so history stays strictly paired.
- `replayFromTrace` replays successful model steps only; failed attempts recorded as `model_retry` are not re-injected.
- The bundled price table reflects published list prices on 2026-11-03.
- Packs and report generators can encode a regulation's record-keeping requirements, but the framework itself makes no compliance claim.

## License

[MIT](LICENSE)
