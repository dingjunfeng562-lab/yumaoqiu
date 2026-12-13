import { estimateModelCost } from './ai-model-cost';

const rate = { inputRate: '2', cachedRate: '0.5', outputRate: '4' };
const usage = { inputTokens: 80, cachedTokens: 32, outputTokens: 20 };

it('calculates cached and uncached input without floating-point rounding', () => {
  expect(estimateModelCost(rate, usage)).toBe('0.000192000000');
  expect(estimateModelCost({ inputRate: '0.000001', cachedRate: null, outputRate: '0' }, { inputTokens: 1, cachedTokens: null, outputTokens: 0 }))
    .toBe('0.000000000001');
});

it('does not infer missing usage or apply an unconfigured fee', () => {
  expect(estimateModelCost(null, usage)).toBeNull();
  expect(estimateModelCost(rate, { ...usage, outputTokens: null })).toBeNull();
  expect(estimateModelCost(rate, { ...usage, cachedTokens: null })).toBeNull();
  expect(estimateModelCost(rate, { ...usage, cachedTokens: 81 })).toBeNull();
  expect(estimateModelCost({ ...rate, inputRate: '1e3' }, usage)).toBeNull();
});

it('uses the input rate when no separate cached rate applies', () => {
  expect(estimateModelCost({ ...rate, cachedRate: null }, { ...usage, cachedTokens: null })).toBe('0.000240000000');
  expect(estimateModelCost(rate, { inputTokens: 0, cachedTokens: null, outputTokens: 0 })).toBe('0.000000000000');
});
