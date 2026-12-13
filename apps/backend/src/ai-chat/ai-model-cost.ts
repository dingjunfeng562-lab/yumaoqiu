import type { ModelCall } from './ai-model-usage';

export const MODEL_RATE_PATTERN = /^\d{1,6}(?:\.\d{1,6})?$/;
export type ModelRates = { inputRate: string; cachedRate: string | null; outputRate: string };

function rateMicros(rate: string) {
  const [whole, fraction = ''] = rate.split('.');
  return BigInt(whole + fraction.padEnd(6, '0'));
}

export function estimateModelCost(snapshot: unknown, usage: Pick<ModelCall, 'inputTokens' | 'cachedTokens' | 'outputTokens'>) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return null;
  const { inputRate, cachedRate, outputRate } = snapshot as Partial<ModelRates>;
  if (typeof inputRate !== 'string' || !MODEL_RATE_PATTERN.test(inputRate)
    || typeof outputRate !== 'string' || !MODEL_RATE_PATTERN.test(outputRate)
    || (cachedRate !== null && (typeof cachedRate !== 'string' || !MODEL_RATE_PATTERN.test(cachedRate)))) return null;
  const { inputTokens, cachedTokens, outputTokens } = usage;
  if (inputTokens === null || outputTokens === null) return null;
  const input = rateMicros(inputRate);
  const cached = cachedRate === null ? input : rateMicros(cachedRate);
  if (inputTokens > 0 && cachedTokens === null && cached !== input) return null;
  const hits = cachedTokens ?? 0;
  if (hits > inputTokens) return null;
  // Rates are CNY per million tokens with six decimal places. The product has 12 decimal places.
  const cost = (BigInt(inputTokens - hits) * input + BigInt(hits) * cached + BigInt(outputTokens) * rateMicros(outputRate)).toString().padStart(13, '0');
  return `${cost.slice(0, -12)}.${cost.slice(-12)}`;
}
