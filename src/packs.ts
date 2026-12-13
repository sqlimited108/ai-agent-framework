import type { z } from 'zod';
import type { Auditor } from './audit.js';
import { toolPolicyAuditor } from './auditors.js';
import type { Budget } from './loop.js';
import { defaultPhases } from './phases.js';
import type { Phase, PhaseGate, PipelineOptions } from './pipeline.js';
import type { EvalCase } from './eval/runner.js';
import type { Scorer } from './eval/scoring.js';
import type { ReportGenerator } from './report.js';
import type { Tool } from './tools.js';
import type { ModelAdapter } from './types.js';

export interface PhaseOverride {
  /** Replaces the phase instructions entirely. */
  instructions?: string;
  /** Appended to the phase instructions (most packs only need this). */
  appendInstructions?: string;
  /** Replaces the output schema. Existing gates are dropped unless `gates` is also given. */
  output?: z.ZodTypeAny;
  tools?: readonly Tool[];
  auditors?: readonly Auditor[];
  /** Added to the phase's gates (or replace them if `output` is replaced). */
  gates?: readonly PhaseGate<any>[]; // eslint-disable-line @typescript-eslint/no-explicit-any
  model?: ModelAdapter;
  budget?: Partial<Budget>;
  maxAttempts?: number;
}

/**
 * Everything industry-specific lives in a pack: vocabulary and rules (context), tools,
 * auditors, and per-phase overrides. The core never imports a pack.
 */
export interface DomainPack {
  name: string;
  description?: string;
  /** Domain context prepended to every phase's instructions: terminology, regulations, house style. */
  context?: string;
  /** Available in every phase (subject to `sideEffectTools`). */
  tools?: readonly Tool[];
  /** Run in every phase. Typical: compliance, PII, cost or policy checks. */
  auditors?: readonly Auditor[];
  /** Tools that change the world (write, send, pay, deploy). Denied outside `actPhases`. */
  sideEffectTools?: readonly string[];
  phases?: Readonly<Record<string, PhaseOverride>>;
  /** Domain scorers applied when evaluating runs that use this pack. */
  scorers?: readonly Scorer[];
  /** Domain eval suite (regression cases with scripted or replayed models). */
  evalCases?: readonly EvalCase[];
  /** Domain record-keeping / reporting formats. */
  reports?: readonly ReportGenerator[];
}

export function definePack(pack: DomainPack): DomainPack {
  return pack;
}

/** Phases where side-effecting tools are allowed by default. */
export const DEFAULT_ACT_PHASES: readonly string[] = ['execute', 'production', 'delivery'];

export interface ComposeOptions {
  packs?: readonly DomainPack[];
  base?: readonly Phase[];
  actPhases?: readonly string[];
}

/**
 * Applies packs to the base phases (default: the seven canonical ones), in order.
 * Also installs a tool-policy auditor that blocks every pack's side-effecting tools outside act phases.
 */
export function composePhases(opts: ComposeOptions = {}): Phase[] {
  const packs = opts.packs ?? [];
  const act = new Set(opts.actPhases ?? DEFAULT_ACT_PHASES);
  const phaseNames = new Set((opts.base ?? defaultPhases()).map((p) => p.name));
  for (const pack of packs) {
    for (const name of Object.keys(pack.phases ?? {})) {
      if (!phaseNames.has(name)) throw new Error(`pack "${pack.name}" overrides unknown phase "${name}"`);
    }
  }
  const sideEffects = packs.flatMap((p) => p.sideEffectTools ?? []);
  const context = packs
    .filter((p) => p.context)
    .map((p) => `[${p.name}] ${p.context}`)
    .join('\n');

  return (opts.base ?? defaultPhases()).map((base) => {
    let phase: Phase = { ...base };
    for (const pack of packs) {
      const o = pack.phases?.[base.name];
      if (!o) continue;
      phase = {
        ...phase,
        instructions: [o.instructions ?? phase.instructions, o.appendInstructions].filter(Boolean).join('\n'),
        ...(o.output ? { output: o.output as Phase['output'] } : {}),
        tools: [...(phase.tools ?? []), ...(o.tools ?? [])],
        auditors: [...(phase.auditors ?? []), ...(o.auditors ?? [])],
        gates: [...(o.output ? [] : (phase.gates ?? [])), ...(o.gates ?? [])],
        ...(o.model ? { model: o.model } : {}),
        ...(o.budget ? { budget: { ...phase.budget, ...o.budget } } : {}),
        ...(o.maxAttempts ? { maxAttempts: o.maxAttempts } : {}),
      };
    }
    const guard =
      sideEffects.length && !act.has(base.name)
        ? [toolPolicyAuditor({ deny: sideEffects, onViolation: 'veto' })]
        : [];
    return {
      ...phase,
      instructions: context ? `${context}\n\n${phase.instructions}` : phase.instructions,
      auditors: [...guard, ...(phase.auditors ?? [])],
    };
  });
}

/** Builds pipeline options from packs: phases plus the packs' shared tools and auditors. */
export function pipelineFromPacks(
  opts: Omit<PipelineOptions, 'phases'> & ComposeOptions,
): PipelineOptions {
  const { packs = [], base, actPhases, ...rest } = opts;
  return {
    ...rest,
    phases: composePhases({ packs, ...(base ? { base } : {}), ...(actPhases ? { actPhases } : {}) }),
    tools: [...(rest.tools ?? []), ...packs.flatMap((p) => p.tools ?? [])],
    auditors: [...(rest.auditors ?? []), ...packs.flatMap((p) => p.auditors ?? [])],
  };
}

/**
 * Cost routing: send each phase to the cheapest model that does it well, e.g. a small model for
 * research and delivery, a strong one for consider and decision. Phases not listed use the pipeline model.
 */
export function modelRoutingPack(routes: Readonly<Record<string, ModelAdapter>>): DomainPack {
  return {
    name: 'model-routing',
    phases: Object.fromEntries(Object.entries(routes).map(([phase, model]) => [phase, { model }])),
  };
}
