export interface Pricing {
  input_per_million: number;
  output_per_million: number;
}

/** Rates are explicit run configuration, never silently inferred from a model alias. */
export function tokenCost(pricing: Pricing, input: number, output: number): number {
  for (const value of [pricing.input_per_million, pricing.output_per_million, input, output]) {
    if (!Number.isFinite(value) || value < 0) throw new Error('Invalid pricing or usage');
  }
  return (input * pricing.input_per_million + output * pricing.output_per_million) / 1_000_000;
}
