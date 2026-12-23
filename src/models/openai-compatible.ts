import OpenAI from 'openai';
import type { ModelAdapter } from '../contract.ts';
import type { Pricing } from './cost.ts';
import { openAIModel } from './openai.ts';

/** Chat-completions providers share the OpenAI protocol and explicit pricing. */
export function openAICompatibleModel(options: {
  baseURL: string;
  apiKey: string;
  model: string;
  pricing: Pricing;
  maxOutputTokens?: number;
}): ModelAdapter {
  const client = new OpenAI({ baseURL: options.baseURL, apiKey: options.apiKey, maxRetries: 0 });
  return { ...openAIModel({ ...options, client }), id: `compat:${options.model}` };
}
