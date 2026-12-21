import type { ModelAdapter, ModelTurn } from '../contract.ts';

export function scriptedAgent(turns: Partial<ModelTurn>[], id = 'scripted'): ModelAdapter {
  let index = 0;
  return {
    id,
    async next() {
      const turn = turns[index++];
      return structuredClone({ content: '', tool_calls: [], input_tokens: 0, output_tokens: 0, cost_usd: 0, ...turn });
    },
  };
}
