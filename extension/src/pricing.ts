/**
 * pricing.ts — Model pricing for token cost estimation.
 * Prices per 1M tokens (USD). Updated 2026-03.
 */

import { TokenUsage } from './types';

interface ModelPricing {
  input: number;
  output: number;
  cacheRead: number;
  cacheCreation: number;
}

const PRICING: Record<string, ModelPricing> = {
  'claude-opus-4-6':              { input: 15,  output: 75, cacheRead: 1.5,  cacheCreation: 18.75 },
  'claude-sonnet-4-6':            { input: 3,   output: 15, cacheRead: 0.3,  cacheCreation: 3.75 },
  'claude-haiku-4-5-20251001':    { input: 0.8, output: 4,  cacheRead: 0.08, cacheCreation: 1 },
  'claude-sonnet-4-5-20250514':   { input: 3,   output: 15, cacheRead: 0.3,  cacheCreation: 3.75 },
};

// Fallback: use Sonnet pricing for unknown models
const DEFAULT_PRICING: ModelPricing = PRICING['claude-sonnet-4-6'];

export function computeCost(usage: TokenUsage, model?: string): number {
  const p = (model && PRICING[model]) || DEFAULT_PRICING;
  const M = 1_000_000;
  return (
    (usage.inputTokens * p.input / M) +
    (usage.outputTokens * p.output / M) +
    (usage.cacheReadTokens * p.cacheRead / M) +
    (usage.cacheCreationTokens * p.cacheCreation / M)
  );
}
