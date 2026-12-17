import Anthropic from '@anthropic-ai/sdk';
import type { ContentBlockParam, MessageParam } from '@anthropic-ai/sdk/resources/messages';
import type { ModelAdapter } from '../contract.ts';
import { tokenCost, type Pricing } from './cost.ts';

// Protocol: https://platform.claude.com/docs/en/agents-and-tools/tool-use/define-tools
export function anthropicModel(options: { model: string; pricing: Pricing; maxOutputTokens?: number; client?: Anthropic }): ModelAdapter {
  const client = options.client ?? new Anthropic({ maxRetries: 0 });
  return {
    id: options.model,
    async next(messages, tools) {
      const history: MessageParam[] = [];
      for (const m of messages) {
        if (m.role === 'system') continue;
        if (m.role === 'tool') {
          const block: ContentBlockParam = { type: 'tool_result', tool_use_id: m.tool_call_id, content: m.content, is_error: m.is_error };
          const last = history.at(-1);
          if (last?.role === 'user' && Array.isArray(last.content)) last.content.push(block);
          else history.push({ role: 'user', content: [block] });
        } else if (m.role === 'assistant') {
          history.push({ role: 'assistant', content: m.raw as ContentBlockParam[] ?? [
            ...(m.content ? [{ type: 'text' as const, text: m.content }] : []),
            ...m.tool_calls.map((t) => ({ type: 'tool_use' as const, id: t.id, name: t.name, input: t.args as Record<string, unknown> })),
          ] });
        } else history.push({ role: 'user', content: m.content });
      }
      const response = await client.messages.create({
        model: options.model, max_tokens: options.maxOutputTokens ?? 1024,
        system: messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n'),
        messages: history,
        tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: { ...t.input_schema, type: 'object' } })),
      });
      const input = response.usage.input_tokens;
      return {
        content: response.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n'),
        tool_calls: response.content.filter((b) => b.type === 'tool_use').map((b) => ({ id: b.id, name: b.name, args: b.input })),
        raw: response.content, input_tokens: input, output_tokens: response.usage.output_tokens,
        cost_usd: tokenCost(options.pricing, input, response.usage.output_tokens),
      };
    },
  };
}
