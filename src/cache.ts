import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ModelAdapter, ModelContext, ModelStep } from './types.js';
import { stableStringify } from './util.js';

export interface CacheStore {
  get(key: string): Promise<ModelStep | undefined>;
  set(key: string, value: ModelStep): Promise<void>;
}

export class MemoryCacheStore implements CacheStore {
  private readonly map = new Map<string, ModelStep>();
  get(key: string) {
    return Promise.resolve(this.map.get(key));
  }
  set(key: string, value: ModelStep) {
    this.map.set(key, value);
    return Promise.resolve();
  }
}

/** One JSON file per entry. Survives restarts, so reruns of the same project skip paid calls. */
export class FileCacheStore implements CacheStore {
  constructor(private readonly dir: string) {}
  async get(key: string) {
    try {
      return JSON.parse(await readFile(join(this.dir, `${key}.json`), 'utf8')) as ModelStep;
    } catch {
      return undefined;
    }
  }
  async set(key: string, value: ModelStep) {
    await mkdir(this.dir, { recursive: true });
    await writeFile(join(this.dir, `${key}.json`), JSON.stringify(value));
  }
}

export interface CachedModelOptions {
  store?: CacheStore;
  /** Separate caches per model or prompt version. Change it to invalidate. */
  namespace?: string;
  /** Override what makes two requests "the same". Default: instructions, history and tool names. */
  key?: (ctx: ModelContext) => unknown;
}

/**
 * Wraps any model with a response cache. Identical requests (same instructions, history and
 * tools) return the stored step with zero billed tokens. Use it for reruns, evals and
 * deterministic sub-tasks; leave it off where fresh sampling matters.
 */
export function cachedModel(inner: ModelAdapter, opts: CachedModelOptions = {}): ModelAdapter & {
  stats: { hits: number; misses: number };
} {
  const store = opts.store ?? new MemoryCacheStore();
  const stats = { hits: 0, misses: 0 };
  const keyOf = (ctx: ModelContext) =>
    createHash('sha256')
      .update(
        stableStringify({
          ns: opts.namespace ?? '',
          k: opts.key
            ? opts.key(ctx)
            : { i: ctx.instructions ?? '', h: ctx.history, t: ctx.tools.map((t) => [t.name, t.description]) },
        }),
      )
      .digest('hex');
  return {
    stats,
    async next(ctx) {
      const key = keyOf(ctx);
      const hit = await store.get(key);
      if (hit) {
        stats.hits++;
        return {
          ...hit,
          usage: {
            inputTokens: 0,
            outputTokens: 0,
            cached: true,
            ...(hit.usage?.model ? { model: hit.usage.model } : {}),
          },
        };
      }
      stats.misses++;
      const step = await inner.next(ctx);
      await store.set(key, step);
      return step;
    },
  };
}
