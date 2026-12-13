import type Anthropic from '@anthropic-ai/sdk';
import { ModelOutputError, NonRetryableError } from '../errors.js';
import type { ModelAdapter, ModelContext, ModelStep, Turn } from '../types.js';
import { asText, parseFinalText, toolJsonSchema } from './common.js';

export interface AnthropicModelOptions {
  /** An `Anthropic` client from `@anthropic-ai/sdk` (optional peer dependency). */
  client: Anthropic;
  /** Default `claude-opus-5-5`. */
  model?: string;
  maxTokens?: number;
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
}

/** Converts the provider-neutral history to Messages API params. */
export function toAnthropicMessages(history: readonly Turn[]): Anthropic.MessageParam[] {
  return history.map((turn): Anthropic.MessageParam => {
    switch (turn.role) {
      case 'user':
        return { role: 'user', content: asText(turn.content) };
      case 'assistant':
        return turn.step.type === 'tool_call'
          ? {
              role: 'assistant',
              content: [
                {
                  type: 'tool_use',
                  id: turn.step.callId,
                  name: turn.step.tool,
                  input: (turn.step.input ?? {}),
                },
              ],
            }
          : { role: 'assistant', content: asText(turn.step.output) };
      case 'tool':
        return {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: turn.callId,
              content: turn.ok ? asText(turn.output) : turn.error,
              is_error: !turn.ok,
            },
          ],
        };
      case 'auditor':
        return { role: 'user', content: `[auditor ${turn.auditor}] ${turn.reason}` };
    }
  });
}

/** Claude through the official SDK. One tool call per step (parallel tool use is disabled). */
export function anthropicModel(opts: AnthropicModelOptions): ModelAdapter {
  const model = opts.model ?? 'claude-opus-5-5';
  return {
    async next(ctx: ModelContext): Promise<ModelStep> {
      const tools: Anthropic.Tool[] = ctx.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: toolJsonSchema(t) as Anthropic.Tool.InputSchema,
      }));
      const response = await opts.client.messages.create(
        {
          model,
          max_tokens: opts.maxTokens ?? 16_000,
          ...(ctx.instructions ? { system: ctx.instructions } : {}),
          messages: toAnthropicMessages(ctx.history),
          ...(tools.length
            ? { tools, tool_choice: { type: 'auto', disable_parallel_tool_use: true } }
            : {}),
          ...(opts.effort ? { output_config: { effort: opts.effort } } : {}),
        },
        { signal: ctx.signal },
      );

      if (response.stop_reason === 'refusal') {
        throw new NonRetryableError('model declined the request (stop_reason: refusal)');
      }
      const toolUse = response.content.find((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use');
      const usage = {
        inputTokens: response.usage.input_tokens,
        outputTokens: response.usage.output_tokens,
        cacheReadTokens: response.usage.cache_read_input_tokens ?? 0,
        cacheWriteTokens: response.usage.cache_creation_input_tokens ?? 0,
        model: response.model,
      };
      if (toolUse) {
        return { type: 'tool_call', callId: toolUse.id, tool: toolUse.name, input: toolUse.input, usage };
      }
      if (response.stop_reason === 'max_tokens') {
        throw new ModelOutputError('response truncated at max_tokens');
      }
      const text = response.content
        .filter((b): b is Anthropic.TextBlock => b.type === 'text')
        .map((b) => b.text)
        .join('');
      return { type: 'final', output: parseFinalText(text), usage };
    },
  };
}
