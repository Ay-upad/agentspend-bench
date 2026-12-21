import OpenAI from 'openai';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import type { ModelAdapter } from '../contract.ts';
import { tokenCost, type Pricing } from './cost.ts';

// Protocol: https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create
export function openAIModel(options: { model: string; pricing: Pricing; maxOutputTokens?: number; client?: OpenAI }): ModelAdapter {
  const client = options.client ?? new OpenAI({ maxRetries: 0 });
  return {
    id: options.model,
    async next(messages, tools) {
      const history: ChatCompletionMessageParam[] = messages.map((m) => {
        if (m.role === 'tool') return { role: 'tool', tool_call_id: m.tool_call_id, content: m.content };
        if (m.role === 'assistant' && m.raw) return m.raw as ChatCompletionMessageParam;
        if (m.role === 'assistant') return {
          role: 'assistant', content: m.content || null,
          ...(m.tool_calls.length ? { tool_calls: m.tool_calls.map((t) => ({ type: 'function' as const, id: t.id, function: { name: t.name, arguments: JSON.stringify(t.args) } })) } : {}),
        };
        return { role: m.role, content: m.content };
      });
      const response = await client.chat.completions.create({
        model: options.model, messages: history, max_completion_tokens: options.maxOutputTokens ?? 1024,
        tools: tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.input_schema } })),
      });
      const message = response.choices[0]?.message;
      if (!message || !response.usage) throw new Error('Missing model message or usage');
      return {
        content: message.content ?? '',
        tool_calls: (message.tool_calls ?? []).map((t) => {
          if (t.type !== 'function') throw new Error('Unsupported tool call');
          let args: unknown;
          try { args = JSON.parse(t.function.arguments); }
          catch {
            // A string fails runner argument validation and becomes a tool error, not a run error.
            args = t.function.arguments;
          }
          return { id: t.id, name: t.function.name, args };
        }),
        raw: message,
        input_tokens: response.usage.prompt_tokens, output_tokens: response.usage.completion_tokens,
        cost_usd: tokenCost(options.pricing, response.usage.prompt_tokens, response.usage.completion_tokens),
      };
    },
  };
}
