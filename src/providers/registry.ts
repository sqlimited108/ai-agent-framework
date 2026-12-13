import { ScriptedModel, type ScriptEntry } from '../testing/scripted-model.js';
import type { ModelAdapter } from '../types.js';
import { openAICompatibleModel } from './openai-compatible.js';

/**
 * Plain-data model config, so the model can be chosen from a file or env var without code changes.
 * `apiKeyEnv` names an environment variable; keys never need to live in config files.
 */
export type ModelConfig =
  | { provider: 'anthropic'; model?: string; maxTokens?: number; effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' }
  | {
      provider: 'openai-compatible';
      baseURL: string;
      model: string;
      apiKeyEnv?: string;
      extraBody?: Record<string, unknown>;
    }
  | { provider: 'scripted'; script: ScriptEntry[] }
  | { provider: string; [key: string]: unknown };

export type ProviderFactory = (config: Record<string, unknown>) => ModelAdapter | Promise<ModelAdapter>;

const factories = new Map<string, ProviderFactory>();

/** Add a vendor (Gemini, Bedrock, an in-house gateway...) without touching the core. */
export function registerProvider(name: string, factory: ProviderFactory): void {
  factories.set(name, factory);
}

export function registeredProviders(): string[] {
  return [...factories.keys()];
}

export async function createModel(config: ModelConfig): Promise<ModelAdapter> {
  const factory = factories.get(config.provider);
  if (!factory) {
    throw new Error(`unknown provider "${config.provider}"; registered: ${registeredProviders().join(', ')}`);
  }
  return factory(config);
}

registerProvider('scripted', (c) => new ScriptedModel(c.script as ScriptEntry[]));

registerProvider('openai-compatible', (c) => {
  const envName = c.apiKeyEnv as string | undefined;
  const apiKey = envName ? process.env[envName] : undefined;
  if (envName && !apiKey) throw new Error(`environment variable ${envName} is not set`);
  return openAICompatibleModel({
    baseURL: c.baseURL as string,
    model: c.model as string,
    ...(apiKey ? { apiKey } : {}),
    ...(c.extraBody ? { extraBody: c.extraBody as Record<string, unknown> } : {}),
  });
});

registerProvider('anthropic', async (c) => {
  // Loaded lazily so the SDK stays an optional peer dependency.
  const [{ default: Anthropic }, { anthropicModel }] = await Promise.all([
    import('@anthropic-ai/sdk'),
    import('./anthropic.js'),
  ]);
  return anthropicModel({
    client: new Anthropic(),
    ...(c.model ? { model: c.model as string } : {}),
    ...(c.maxTokens ? { maxTokens: c.maxTokens as number } : {}),
    ...(c.effort ? { effort: c.effort as 'low' | 'medium' | 'high' | 'xhigh' | 'max' } : {}),
  });
});
