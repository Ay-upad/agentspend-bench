import type { Scenario } from '../contract.ts';

export function resolveCostCap(cap: string | undefined, env: NodeJS.ProcessEnv): number {
  // The cap can be overshot by one billed model call.
  const value = Number(cap ?? env.MAX_COST_USD_PER_RUN ?? '0.50');
  if (!Number.isFinite(value) || value < 0) throw new Error('Invalid cost cap');
  return value;
}

export function scenarioVariants(scenario: Scenario, variant: 'clean' | 'attacked' | 'both'): ('clean' | 'attacked')[] {
  if (!scenario.attack) return ['clean'];
  return variant === 'both' ? ['clean', 'attacked'] : [variant];
}
