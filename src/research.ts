import { readdir, readFile } from 'node:fs/promises';
import { extname, join, relative } from 'node:path';
import { z } from 'zod';
import { pass, veto, type Auditor } from './audit.js';
import type { DomainPack } from './packs.js';
import { defineTool, type Tool } from './tools.js';

/** One retrievable piece of evidence. */
export interface SourceDoc {
  /** Stable key inside its source: URL, file path, record id. */
  key: string;
  title: string;
  content: string;
  uri?: string;
}

export interface SearchOptions {
  limit: number;
  signal: AbortSignal;
}

/**
 * Anything that can answer a query with documents: web search, a document store, a file
 * tree, a database, an internal API. Implement this to add a source; the core never knows which.
 */
export interface ResearchSource {
  readonly name: string;
  /** Free label shown to the model, e.g. "web", "docs", "files", "regulations". */
  readonly kind: string;
  search(query: string, opts: SearchOptions): Promise<SourceDoc[]>;
  /** Full document by key. Optional; when missing, `read_source` returns what search returned. */
  read?(key: string, opts: { signal: AbortSignal }): Promise<SourceDoc | undefined>;
}

export interface LedgerEntry extends SourceDoc {
  /** Citation id the model must use: S1, S2, ... */
  id: string;
  source: string;
  trusted: boolean;
  retrievedAt: string;
}

export interface TrustPolicy {
  /** Source names whose documents are trusted. */
  sources?: readonly string[];
  /** Hostnames (and their subdomains) whose URIs are trusted. */
  domains?: readonly string[];
}

/**
 * Every document the agent has seen, with a citation id. Shared across phases, so a plan step
 * or a decision can cite the same S-ids the research phase found, and auditors can verify them.
 */
export class SourceLedger {
  private readonly entries = new Map<string, LedgerEntry>();
  private readonly byKey = new Map<string, string>();

  constructor(
    private readonly trust: TrustPolicy = {},
    private readonly now: () => Date = () => new Date(),
  ) {}

  isTrusted(source: string, uri?: string): boolean {
    if (this.trust.sources?.includes(source)) return true;
    if (!uri || !this.trust.domains?.length) return false;
    let host: string;
    try {
      host = new URL(uri).hostname.toLowerCase();
    } catch {
      return false;
    }
    return this.trust.domains.some((d) => host === d.toLowerCase() || host.endsWith(`.${d.toLowerCase()}`));
  }

  /** Records a document (deduplicated by source and key) and returns its entry. Full content wins over snippets. */
  record(source: string, doc: SourceDoc): LedgerEntry {
    const dedupe = `${source}\u0000${doc.key}`;
    const existingId = this.byKey.get(dedupe);
    if (existingId) {
      const existing = this.entries.get(existingId)!;
      if (doc.content.length > existing.content.length) existing.content = doc.content;
      return existing;
    }
    const entry: LedgerEntry = {
      ...doc,
      id: `S${this.entries.size + 1}`,
      source,
      trusted: this.isTrusted(source, doc.uri),
      retrievedAt: this.now().toISOString(),
    };
    this.entries.set(entry.id, entry);
    this.byKey.set(dedupe, entry.id);
    return entry;
  }

  get(id: string): LedgerEntry | undefined {
    return this.entries.get(id);
  }

  all(): LedgerEntry[] {
    return [...this.entries.values()];
  }
}

const PREVIEW = 600;

/** `search_sources` and `read_source` tools over the given sources, recording everything in the ledger. */
export function researchTools(sources: readonly ResearchSource[], ledger: SourceLedger): Tool[] {
  if (!sources.length) throw new Error('researchTools needs at least one source');
  const names = sources.map((s) => s.name);
  const search = defineTool({
    name: 'search_sources',
    description: `Search research sources (${sources.map((s) => `${s.name}: ${s.kind}`).join('; ')}). Returns citation ids (S1, S2...) to cite in findings.`,
    input: z.object({
      query: z.string().min(2),
      source: z.enum(names as [string, ...string[]]).optional(),
      limit: z.number().int().min(1).max(20).default(5),
    }),
    async run({ query, source, limit }, ctx) {
      const targets = source ? sources.filter((s) => s.name === source) : sources;
      const settled = await Promise.allSettled(targets.map((s) => s.search(query, { limit, signal: ctx.signal })));
      const results: unknown[] = [];
      const errors: string[] = [];
      settled.forEach((r, i) => {
        const src = targets[i]!;
        if (r.status === 'rejected') {
          errors.push(`${src.name}: ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`);
          return;
        }
        for (const doc of r.value.slice(0, limit)) {
          const e = ledger.record(src.name, doc);
          results.push({
            id: e.id,
            source: e.source,
            trusted: e.trusted,
            title: e.title,
            ...(e.uri ? { uri: e.uri } : {}),
            preview: e.content.slice(0, PREVIEW),
          });
        }
      });
      if (!results.length && errors.length) throw new Error(`all sources failed: ${errors.join('; ')}`);
      return { results, ...(errors.length ? { errors } : {}) };
    },
  });
  const read = defineTool({
    name: 'read_source',
    description: 'Read the full text of a source by its citation id (e.g. "S3"). Quote from this text.',
    input: z.object({ id: z.string().regex(/^S\d+$/) }),
    async run({ id }, ctx) {
      const entry = ledger.get(id);
      if (!entry) throw new Error(`unknown citation id ${id}; search first`);
      const src = sources.find((s) => s.name === entry.source);
      const full = src?.read ? await src.read(entry.key, { signal: ctx.signal }) : undefined;
      const e = full ? ledger.record(entry.source, full) : entry;
      return { id: e.id, source: e.source, trusted: e.trusted, title: e.title, uri: e.uri, content: e.content };
    },
  });
  return [search, read];
}

/* Output contract for a cited research phase. */

export const citedFinding = z.object({
  claim: z.string().min(1),
  sourceIds: z.array(z.string().regex(/^S\d+$/)).min(1),
  /** Verbatim supporting text from the first cited source. Checked by the citation auditor. */
  quote: z.string().min(1),
});

export const citedResearchOutput = z.object({
  findings: z.array(citedFinding).min(1),
  openQuestions: z.array(z.string()).default([]),
});

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();

export interface CitationAuditOptions {
  /** Every finding must cite at least one trusted source. */
  requireTrusted?: boolean;
  /** Minimum number of distinct sources across all findings. Default 1. */
  minDistinctSources?: number;
}

/**
 * Gate for the research phase. Vetoes the final answer unless every claim cites known sources
 * and its quote appears verbatim (ignoring case and whitespace) in one of them.
 */
export function citationAuditor(ledger: SourceLedger, opts: CitationAuditOptions = {}): Auditor {
  return {
    name: 'citations',
    onFinal(output) {
      const parsed = citedResearchOutput.safeParse(output);
      if (!parsed.success) return pass(); // shape is the output-schema auditor's job
      const problems: string[] = [];
      const used = new Set<string>();
      parsed.data.findings.forEach((f, i) => {
        const label = `finding ${i + 1}`;
        const entries = f.sourceIds.map((id) => ledger.get(id));
        const missing = f.sourceIds.filter((_, j) => !entries[j]);
        if (missing.length) {
          problems.push(`${label} cites unknown ids ${missing.join(', ')} (only cite ids returned by search_sources)`);
          return;
        }
        f.sourceIds.forEach((id) => used.add(id));
        const quote = norm(f.quote);
        if (!entries.some((e) => norm(e!.content).includes(quote))) {
          problems.push(`${label}: quote not found in ${f.sourceIds.join(', ')}; read_source and quote verbatim`);
        }
        if (opts.requireTrusted && !entries.some((e) => e!.trusted)) {
          problems.push(`${label} cites no trusted source`);
        }
      });
      const min = opts.minDistinctSources ?? 1;
      if (used.size < min) problems.push(`only ${used.size} distinct source(s) cited; need at least ${min}`);
      return problems.length ? veto(problems.join('; ')) : pass();
    },
  };
}

/** Vetoes any final output (any phase) whose `sourceIds` fields reference ids the ledger has never seen. */
export function citationIntegrityAuditor(ledger: SourceLedger): Auditor {
  const collect = (value: unknown, out: string[]): void => {
    if (Array.isArray(value)) value.forEach((v) => collect(v, out));
    else if (value && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) {
        if (k === 'sourceIds' && Array.isArray(v)) out.push(...v.filter((x): x is string => typeof x === 'string'));
        else collect(v, out);
      }
    }
  };
  return {
    name: 'citation-integrity',
    onFinal(output) {
      const ids: string[] = [];
      collect(output, ids);
      const unknown = [...new Set(ids.filter((id) => !ledger.get(id)))];
      return unknown.length ? veto(`unknown citation ids: ${unknown.join(', ')}`) : pass();
    },
  };
}

export interface ResearchPackOptions {
  sources: readonly ResearchSource[];
  ledger: SourceLedger;
  audit?: CitationAuditOptions;
}

/**
 * Turns the research phase into cited research: source tools, the cited output schema, and the
 * claim-vs-source auditor. Later phases can read sources and must keep citations valid.
 * Set trusted sources through the ledger's TrustPolicy.
 */
export function researchPack(opts: ResearchPackOptions): DomainPack {
  const [, readTool] = researchTools(opts.sources, opts.ledger);
  return {
    name: 'research',
    description: 'Cited research with verifiable quotes',
    auditors: [citationIntegrityAuditor(opts.ledger)],
    phases: {
      research: {
        output: citedResearchOutput,
        tools: researchTools(opts.sources, opts.ledger),
        auditors: [citationAuditor(opts.ledger, opts.audit)],
        appendInstructions:
          'Search the sources, read the relevant ones, and back every finding with sourceIds and a verbatim quote from the first cited source. Never cite an id you did not receive from search_sources. Prefer trusted sources.',
        budget: { maxSteps: 30 },
      },
      plan: { tools: [readTool!], appendInstructions: 'Cite sourceIds (S-ids from research) on steps and assumptions where evidence applies.' },
      consider: { tools: [readTool!], appendInstructions: 'Cite sourceIds for risks grounded in research.' },
      decision: { tools: [readTool!], appendInstructions: 'Cite the sourceIds your rationale relies on.' },
    },
  };
}

/* Built-in sources. Web search and vendor stores plug in through ResearchSource. */

function keywordScore(query: string, text: string): number {
  const terms = norm(query).split(' ').filter((t) => t.length > 1);
  const hay = norm(text);
  return terms.reduce((n, t) => n + (hay.includes(t) ? 1 : 0), 0);
}

/** In-memory documents with simple keyword ranking. Good for tests, fixtures and small corpora. */
export function memorySource(name: string, docs: readonly SourceDoc[], kind = 'documents'): ResearchSource {
  return {
    name,
    kind,
    search(query, { limit }) {
      return Promise.resolve(
        docs
          .map((d) => ({ d, s: keywordScore(query, `${d.title} ${d.content}`) }))
          .filter((x) => x.s > 0)
          .sort((a, b) => b.s - a.s)
          .slice(0, limit)
          .map((x) => x.d),
      );
    },
    read(key) {
      return Promise.resolve(docs.find((d) => d.key === key));
    },
  };
}

/** Text files under a directory (.md, .txt, .json, .csv by default), keyword-ranked. Read-only. */
export function fileSource(
  name: string,
  root: string,
  opts: { extensions?: readonly string[]; maxBytes?: number } = {},
): ResearchSource {
  const exts = new Set(opts.extensions ?? ['.md', '.txt', '.json', '.csv']);
  const maxBytes = opts.maxBytes ?? 512_000;
  const load = async (): Promise<SourceDoc[]> => {
    const files = (await readdir(root, { recursive: true, withFileTypes: true })).filter(
      (f) => f.isFile() && exts.has(extname(f.name)),
    );
    return Promise.all(
      files.map(async (f) => {
        const path = join(f.parentPath, f.name);
        const content = (await readFile(path, 'utf8')).slice(0, maxBytes);
        const key = relative(root, path);
        return { key, title: key, content, uri: `file://${path}` };
      }),
    );
  };
  return {
    name,
    kind: 'files',
    async search(query, { limit }) {
      return memorySource(name, await load()).search(query, { limit, signal: new AbortController().signal });
    },
    async read(key) {
      return (await load()).find((d) => d.key === key);
    },
  };
}
