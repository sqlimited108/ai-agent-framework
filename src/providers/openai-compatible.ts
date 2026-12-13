import { ModelOutputError, NonRetryableError } from '../errors.js';
import type { ModelAdapter, ModelContext, ModelStep, Turn } from '../types.js';
import { asText, parseFinalText, toolJsonSchema } from './common.js';

export interface OpenAICompatibleOptions {
  /** e.g. https://api.openai.com/v1, http://localhost:11434/v1 (Ollama), a vLLM or gateway URL. */
  baseURL: string;
  model: string;
  apiKey?: string;
  /** Extra body fields (temperature, max_tokens, vendor flags). */
  extraBody?: Record<string, unknown>;
  headers?: Record<string, string>;
  /** Injectable for tests. Defaults to global fetch. */
  fetch?: typeof fetch;
}

type ChatMessage =
  | { role: 'system' | 'user'; content: string }
  | {
      role: 'assistant';
      content: string | null;
      tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[];
    }
  | { role: 'tool'; tool_call_id: string; content: string };

interface ChatResponse {
  model?: string;
  usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
  choices?: {
    finish_reason?: string;
    message?: {
      content?: string | null;
      tool_calls?: { id: string; function: { name: string; arguments: string } }[];
    };
  }[];
}

export function toChatMessages(history: readonly Turn[], instructions?: string): ChatMessage[] {
  const out: ChatMessage[] = instructions ? [{ role: 'system', content: instructions }] : [];
  for (const turn of history) {
    switch (turn.role) {
      case 'user':
        out.push({ role: 'user', content: asText(turn.content) });
        break;
      case 'assistant':
        out.push(
          turn.step.type === 'tool_call'
            ? {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: turn.step.callId,
                    type: 'function',
                    function: { name: turn.step.tool, arguments: JSON.stringify(turn.step.input ?? {}) },
                  },
                ],
              }
            : { role: 'assistant', content: asText(turn.step.output) },
        );
        break;
      case 'tool':
        out.push({
          role: 'tool',
          tool_call_id: turn.callId,
          content: turn.ok ? asText(turn.output) : `ERROR: ${turn.error}`,
        });
        break;
      case 'auditor':
        out.push({ role: 'user', content: `[auditor ${turn.auditor}] ${turn.reason}` });
        break;
    }
  }
  return out;
}

/**
 * Any server that speaks the Chat Completions wire format: OpenAI, Azure OpenAI, Ollama,
 * vLLM, LM Studio, OpenRouter, Groq, Together, DeepSeek, and most gateways. No SDK needed.
 */
export function openAICompatibleModel(opts: OpenAICompatibleOptions): ModelAdapter {
  const doFetch = opts.fetch ?? fetch;
  const url = `${opts.baseURL.replace(/\/+$/, '')}/chat/completions`;
  return {
    async next(ctx: ModelContext): Promise<ModelStep> {
      const tools = ctx.tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: toolJsonSchema(t) },
      }));
      const res = await doFetch(url, {
        method: 'POST',
        signal: ctx.signal,
        headers: {
          'content-type': 'application/json',
          ...(opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {}),
          ...opts.headers,
        },
        body: JSON.stringify({
          model: opts.model,
          messages: toChatMessages(ctx.history, ctx.instructions),
          ...(tools.length ? { tools, parallel_tool_calls: false } : {}),
          ...opts.extraBody,
        }),
      });
      if (!res.ok) {
        const body = (await res.text()).slice(0, 500);
        const msg = `HTTP ${res.status} from ${url}: ${body}`;
        // 408, 409, 429 and 5xx are transient; other 4xx will fail the same way again.
        const transient = res.status === 408 || res.status === 409 || res.status === 429 || res.status >= 500;
        throw transient ? new Error(msg) : new NonRetryableError(msg);
      }
      const data = (await res.json()) as ChatResponse;
      const choice = data.choices?.[0];
      if (!choice?.message) throw new ModelOutputError('response has no choices');
      const cachedIn = data.usage?.prompt_tokens_details?.cached_tokens ?? 0;
      const usage = data.usage
        ? {
            inputTokens: (data.usage.prompt_tokens ?? 0) - cachedIn,
            outputTokens: data.usage.completion_tokens ?? 0,
            cacheReadTokens: cachedIn,
            model: data.model ?? opts.model,
          }
        : undefined;
      const call = choice.message.tool_calls?.[0];
      if (call) {
        let input: unknown;
        try {
          input = JSON.parse(call.function.arguments || '{}');
        } catch {
          throw new ModelOutputError(`tool arguments are not valid JSON: ${call.function.arguments}`);
        }
        return { type: 'tool_call', callId: call.id, tool: call.function.name, input, ...(usage ? { usage } : {}) };
      }
      if (choice.finish_reason === 'length') throw new ModelOutputError('response truncated (finish_reason: length)');
      return { type: 'final', output: parseFinalText(choice.message.content ?? ''), ...(usage ? { usage } : {}) };
    },
  };
}
