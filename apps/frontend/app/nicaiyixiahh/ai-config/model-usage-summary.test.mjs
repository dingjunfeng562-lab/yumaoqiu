import assert from 'node:assert/strict';
import { test } from 'node:test';
import { filterModelCalls, summarizeModelCalls } from './model-usage-summary.ts';

const call = (phase, totalTokens, modelId = 'model-a', feature = 'CHAT') => ({ phase, totalTokens, request: { modelId, feature } });

test('separates generation from audit and excludes unknown counts from the total', () => {
  assert.deepEqual(summarizeModelCalls([
    call('AUDIT', null), call('GENERATE', 40), call('GENERATE', null), call('GENERATE', 2),
  ]), [
    { phase: 'GENERATE', calls: 3, known: 2, unknown: 1, total: 42 },
    { phase: 'AUDIT', calls: 1, known: 0, unknown: 1, total: null },
  ]);
});

test('preserves a provider-reported zero and handles empty data', () => {
  assert.deepEqual(summarizeModelCalls([]), []);
  assert.deepEqual(summarizeModelCalls([call('AUDIT', 0)]), [{ phase: 'AUDIT', calls: 1, known: 1, unknown: 0, total: 0 }]);
});

test('combines model, feature and phase filters', () => {
  const expected = call('AUDIT', 10, 'model-b', 'REPORT');
  const calls = [expected, call('AUDIT', 11, 'model-a', 'REPORT'), call('AUDIT', 12, 'model-b'), call('GENERATE', 13, 'model-b', 'REPORT')];
  const filtered = filterModelCalls(calls, { model: 'model-b', feature: 'REPORT', phase: 'AUDIT' });
  assert.deepEqual(filtered, [expected]);
  assert.equal(summarizeModelCalls(filtered)[0].total, 10);
});
