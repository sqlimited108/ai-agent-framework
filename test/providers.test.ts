import type Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import {
  NonRetryableError,
  createModel,
  openAICompatibleModel,
  parseFinalText,
  registerProvider,
  registeredProviders,
  runAgent,
  toolJsonSchema,
  type Turn,
} from '../src/index.js';
import { anthropicModel, toAnthropicMessages } from '../src/providers/anthropic.js';
import { addTool } from './helpers.js';

const history: Turn[] = [
  { role: 'user', content: { task: 'add' } },
  { role: 'assistant', step: { type: 'tool_call', callId: 'c1', tool: 'add', input: { a: 1, b: 2 } } },
  { role: 'tool', callId: 'c1', tool: 'add', ok: true, output: 3 },
  { role: 'auditor', auditor: 'x', reason: 'cite sources' },
];

describe('provider helpers', () => {
  it('parses JSON finals, including fenced ones', () => {
    expect(parseFinalText('{"a":1}')).toEqual({ a: 1 });
    expect(parseFinalText('```json\n[1,2]\n```')).toEqual([1, 2]);
    expect(parseFinalText('plain text')).toBe('plain text');
    expect(parseFinalText('{broken')).toBe('{broken');
  });

  it('turns zod tool schemas into JSON Schema', () => {
    expect(toolJsonSchema({ name: 'add', description: '', input: z.object({ a: z.number() }) })).toMatchObject({
      type: 'object',
      properties: { a: { type: 'number' } },
      required: ['a'],
    });
  });
});

describe('openAICompatibleModel', () => {
  const respond = (body: unknown, status = 200) => () =>
    Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));

  it('maps history, tools and usage on the wire', async () => {
    let sent: { url: string; body: Record<string, unknown>; headers: Record<string, string> } | undefined;
    const fetchFn: typeof fetch = (url, init) => {
      sent = { url: url as string, body: JSON.parse(init!.body as string) as Record<string, unknown>, headers: init!.headers as Record<string, string> };
      return respond({
        model: 'gpt-x',
        usage: { prompt_tokens: 120, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 20 } },
        choices: [{ message: { tool_calls: [{ id: 't9', function: { name: 'add', arguments: '{"a":2,"b":2}' } }] } }],
      })();
    };
    const model = openAICompatibleModel({ baseURL: 'http://localhost:11434/v1/', model: 'llama', apiKey: 'k', fetch: fetchFn });
    const step = await model.next({ runId: 'r', step: 1, history, tools: [addTool], signal: new AbortController().signal, instructions: 'sys' });
    expect(step).toEqual({
      type: 'tool_call',
      callId: 't9',
      tool: 'add',
      input: { a: 2, b: 2 },
      usage: { inputTokens: 100, outputTokens: 30, cacheReadTokens: 20, model: 'gpt-x' },
    });
    expect(sent!.url).toBe('http://localhost:11434/v1/chat/completions');
    expect(sent!.headers.authorization).toBe('Bearer k');
    const messages = sent!.body.messages as { role: string }[];
    expect(messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool', 'user']);
    expect(sent!.body.parallel_tool_calls).toBe(false);
  });

  it('classifies HTTP errors as retryable or not', async () => {
    const ctx = { runId: 'r', step: 1, history, tools: [], signal: new AbortController().signal };
    const m429 = openAICompatibleModel({ baseURL: 'http://x', model: 'm', fetch: respond({}, 429) });
    const m400 = openAICompatibleModel({ baseURL: 'http://x', model: 'm', fetch: respond({}, 400) });
    await expect(m429.next(ctx)).rejects.not.toBeInstanceOf(NonRetryableError);
    await expect(m400.next(ctx)).rejects.toBeInstanceOf(NonRetryableError);
  });

  it('drives a full loop', async () => {
    const replies = [
      { choices: [{ message: { tool_calls: [{ id: 'a', function: { name: 'add', arguments: '{"a":1,"b":2}' } }] } }] },
      { choices: [{ message: { content: '{"answer":3}' } }] },
    ];
    const model = openAICompatibleModel({ baseURL: 'http://x', model: 'm', fetch: () => respond(replies.shift())() });
    const r = await runAgent({ model, input: 'add', tools: [addTool] });
    expect(r.output).toEqual({ answer: 3 });
  });
});

describe('anthropicModel', () => {
  it('maps history to Messages API params', () => {
    expect(toAnthropicMessages(history)).toEqual([
      { role: 'user', content: '{\n  "task": "add"\n}' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'add', input: { a: 1, b: 2 } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: '3', is_error: false }] },
      { role: 'user', content: '[auditor x] cite sources' },
    ]);
  });

  it('calls the SDK and returns tool calls with usage', async () => {
    let params: Record<string, unknown> | undefined;
    const client = {
      messages: {
        create: (p: Record<string, unknown>) => {
          params = p;
          return Promise.resolve({
            model: 'claude-opus-5-5',
            stop_reason: 'tool_use',
            usage: { input_tokens: 50, output_tokens: 5, cache_read_input_tokens: 10, cache_creation_input_tokens: 0 },
            content: [{ type: 'tool_use', id: 'tu1', name: 'add', input: { a: 1, b: 1 } }],
          });
        },
      },
    } as unknown as Anthropic;
    const model = anthropicModel({ client, effort: 'low' });
    const step = await model.next({ runId: 'r', step: 1, history: history.slice(0, 1), tools: [addTool], signal: new AbortController().signal, instructions: 'sys' });
    expect(step).toMatchObject({ type: 'tool_call', callId: 'tu1', usage: { inputTokens: 50, cacheReadTokens: 10, model: 'claude-opus-5-5' } });
    expect(params).toMatchObject({
      model: 'claude-opus-5-5',
      system: 'sys',
      tool_choice: { type: 'auto', disable_parallel_tool_use: true },
      output_config: { effort: 'low' },
    });
  });

  it('does not retry a refusal', async () => {
    const client = {
      messages: { create: () => Promise.resolve({ stop_reason: 'refusal', content: [], usage: { input_tokens: 1, output_tokens: 0 }, model: 'm' }) },
    } as unknown as Anthropic;
    await expect(
      anthropicModel({ client }).next({ runId: 'r', step: 1, history, tools: [], signal: new AbortController().signal }),
    ).rejects.toBeInstanceOf(NonRetryableError);
  });
});

describe('provider registry', () => {
  it('creates models from plain config and accepts new vendors', async () => {
    expect(registeredProviders()).toEqual(expect.arrayContaining(['scripted', 'openai-compatible', 'anthropic']));
    const scripted = await createModel({ provider: 'scripted', script: [{ type: 'final', output: 'hi' }] });
    expect((await runAgent({ model: scripted, input: '' })).output).toBe('hi');

    registerProvider('echo', () => ({ next: (ctx) => Promise.resolve({ type: 'final', output: ctx.history[0] }) }));
    const echo = await createModel({ provider: 'echo' });
    expect((await runAgent({ model: echo, input: 'x' })).output).toEqual({ role: 'user', content: 'x' });
  });

  it('fails clearly on unknown providers and missing keys', async () => {
    await expect(createModel({ provider: 'nope' })).rejects.toThrow(/unknown provider "nope"/);
    await expect(
      createModel({ provider: 'openai-compatible', baseURL: 'http://x', model: 'm', apiKeyEnv: 'DEFINITELY_UNSET_KEY_123' }),
    ).rejects.toThrow(/DEFINITELY_UNSET_KEY_123/);
  });
});
