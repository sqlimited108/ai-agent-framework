import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  SourceLedger,
  citationAuditor,
  citationIntegrityAuditor,
  composePhases,
  fileSource,
  final,
  memorySource,
  researchPack,
  researchTools,
  runAgent,
  runPipeline,
  toolCall,
  type ResearchSource,
} from '../src/index.js';
import { goodOutputs, phaseModel } from './helpers.js';

const docs = memorySource('handbook', [
  { key: 'refunds', title: 'Refund policy', content: 'Refunds are issued within 14 days of purchase.', uri: 'https://policy.example.com/refunds' },
  { key: 'shipping', title: 'Shipping', content: 'Orders ship in 2 business days.', uri: 'https://blog.other.net/shipping' },
]);

const signal = new AbortController().signal;

describe('research sources and ledger', () => {
  it('assigns stable citation ids and dedupes', () => {
    const ledger = new SourceLedger();
    const a = ledger.record('s', { key: 'k', title: 't', content: 'short' });
    const b = ledger.record('s', { key: 'k', title: 't', content: 'longer content' });
    expect(a.id).toBe('S1');
    expect(b.id).toBe('S1');
    expect(ledger.get('S1')!.content).toBe('longer content');
  });

  it('marks trust by source name or domain', () => {
    const ledger = new SourceLedger({ domains: ['example.com'], sources: ['regs'] });
    expect(ledger.record('x', { key: '1', title: '', content: '', uri: 'https://policy.example.com/a' }).trusted).toBe(true);
    expect(ledger.record('x', { key: '2', title: '', content: '', uri: 'https://example.com.evil.io/a' }).trusted).toBe(false);
    expect(ledger.record('regs', { key: '3', title: '', content: '' }).trusted).toBe(true);
  });

  it('search_sources records results and survives a failing source', async () => {
    const ledger = new SourceLedger();
    const broken: ResearchSource = { name: 'web', kind: 'web', search: () => Promise.reject(new Error('rate limited')) };
    const [search] = researchTools([docs, broken], ledger);
    const out = (await search!.run(
      { query: 'refund purchase', limit: 5 },
      { runId: 'r', step: 1, callId: 'c', signal },
    )) as { results: { id: string }[]; errors: string[] };
    expect(out.results.map((r) => r.id)).toEqual(['S1']);
    expect(out.errors[0]).toContain('rate limited');
  });

  it('reads local files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'src-'));
    writeFileSync(join(dir, 'notes.md'), 'The launch date is March 3.');
    writeFileSync(join(dir, 'image.png'), 'binary');
    const src = fileSource('files', dir);
    const found = await src.search('launch date', { limit: 5, signal });
    expect(found.map((d) => d.key)).toEqual(['notes.md']);
  });
});

describe('citation auditors', () => {
  const ledger = new SourceLedger({ domains: ['example.com'] });
  ledger.record('handbook', { key: 'refunds', title: 'Refund policy', content: 'Refunds are issued within 14 days of purchase.', uri: 'https://policy.example.com/refunds' });
  ledger.record('handbook', { key: 'shipping', title: 'Shipping', content: 'Orders ship in 2 business days.', uri: 'https://blog.other.net/shipping' });
  const ctx = { runId: 'r', step: 1, history: [] };
  const finding = (sourceIds: string[], quote: string) => ({ findings: [{ claim: 'c', sourceIds, quote }] });

  it('passes a claim whose quote is in the cited source', () => {
    expect(citationAuditor(ledger).onFinal!(finding(['S1'], 'issued  within 14 DAYS'), ctx)).toEqual({ action: 'pass' });
  });

  it('vetoes fabricated quotes, unknown ids and untrusted-only claims', () => {
    expect(citationAuditor(ledger).onFinal!(finding(['S1'], 'within 30 days'), ctx)).toMatchObject({ action: 'veto' });
    expect(citationAuditor(ledger).onFinal!(finding(['S9'], 'x'), ctx)).toMatchObject({ action: 'veto' });
    expect(citationAuditor(ledger, { requireTrusted: true }).onFinal!(finding(['S2'], 'ship in 2'), ctx)).toMatchObject({
      action: 'veto',
      reason: expect.stringContaining('trusted') as string,
    });
  });

  it('checks sourceIds anywhere in later-phase outputs', () => {
    const a = citationIntegrityAuditor(ledger);
    expect(a.onFinal!({ steps: [{ id: '1', sourceIds: ['S1'] }] }, ctx)).toEqual({ action: 'pass' });
    expect(a.onFinal!({ steps: [{ id: '1', sourceIds: ['S7'] }] }, ctx)).toMatchObject({ action: 'veto' });
  });
});

describe('research pack in a pipeline', () => {
  it('forces the model to search, read and quote before moving to plan', async () => {
    const ledger = new SourceLedger({ domains: ['example.com'] });
    const answers = Object.fromEntries(Object.entries(goodOutputs).map(([k, v]) => [k, [final(v)]]));
    answers.research = [
      toolCall('search_sources', { query: 'refund' }, 'c1'),
      // a made-up quote is vetoed by the citation auditor...
      final({ findings: [{ claim: 'Refunds take 30 days', sourceIds: ['S1'], quote: 'within 30 days' }] }),
      toolCall('read_source', { id: 'S1' }, 'c2'),
      // ...so the model reads the source and quotes it correctly
      final({ findings: [{ claim: 'Refunds take 14 days', sourceIds: ['S1'], quote: 'within 14 days of purchase' }] }),
    ];
    answers.plan = [final({ ...goodOutputs.plan, steps: [{ id: 's1', description: 'refund', sourceIds: ['S1'] }] })];
    const phases = composePhases({ packs: [researchPack({ sources: [docs], ledger, audit: { requireTrusted: true } })] });
    const r = await runPipeline({ goal: 'refund policy', model: phaseModel(answers), phases });
    expect(r.status).toBe('completed');
    expect(r.outputs.research).toMatchObject({ findings: [{ sourceIds: ['S1'] }] });
    expect(r.outputs.plan).toMatchObject({ steps: [{ sourceIds: ['S1'] }] });
    const research = r.phases.find((p) => p.phase === 'research')!.runs[0]!;
    expect(research.history.filter((t) => t.role === 'auditor')).toHaveLength(1);
  });

  it('rejects a plan that cites a source research never saw', async () => {
    const ledger = new SourceLedger();
    const r = await runAgent({
      model: { next: () => Promise.resolve(final({ steps: [{ sourceIds: ['S42'] }] })) },
      input: '',
      auditors: [citationIntegrityAuditor(ledger)],
      budget: { maxConsecutiveVetoes: 1 },
    });
    expect(r.status).toBe('veto_limit');
  });
});
