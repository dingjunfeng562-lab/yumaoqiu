import { readModelUsage, trackModelCall } from './ai-model-usage';

it('keeps unknown usage distinct from a reported zero', () => {
  expect(readModelUsage({})).toEqual({ inputTokens: null, outputTokens: null, cachedTokens: null, totalTokens: null });
  expect(readModelUsage({ usage: { prompt_tokens: 0, completion_tokens: 0, prompt_tokens_details: { cached_tokens: 0 } } }))
    .toEqual({ inputTokens: 0, outputTokens: 0, cachedTokens: 0, totalTokens: 0 });
});

it('reads provider counts without coercing invalid values', () => {
  expect(readModelUsage({ usage: { prompt_tokens: 128, completion_tokens: 12, prompt_cache_hit_tokens: 64 } }))
    .toEqual({ inputTokens: 128, outputTokens: 12, cachedTokens: 64, totalTokens: 140 });
  expect(readModelUsage({ usage: { prompt_tokens: 10, completion_tokens: '20', prompt_cache_hit_tokens: 11, total_tokens: -1 } }))
    .toEqual({ inputTokens: 10, outputTokens: null, cachedTokens: null, totalTokens: null });
});

it('retains reported usage when a response cannot be used', async () => {
  const record = jest.fn(async () => {});
  await expect(trackModelCall('AUDIT', new AbortController().signal, record, async observe => {
    observe({ usage: { total_tokens: 17 } });
    throw new Error('invalid result');
  })).rejects.toThrow('invalid result');
  expect(record).toHaveBeenCalledTimes(1);
  expect(record).toHaveBeenCalledWith(expect.objectContaining({ phase: 'AUDIT', outcome: 'FAILED', totalTokens: 17, durationMs: expect.any(Number) }));
});

it('does not count a call aborted before dispatch and records interruption after dispatch', async () => {
  const record = jest.fn(async () => {});
  const controller = new AbortController();
  await expect(trackModelCall('GENERATE', controller.signal, record, async () => {
    controller.abort();
    controller.signal.throwIfAborted();
  })).rejects.toHaveProperty('name', 'AbortError');
  expect(record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'CANCELLED', totalTokens: null }));
  const run = jest.fn(async () => 'unused');
  await expect(trackModelCall('GENERATE', controller.signal, record, run)).rejects.toHaveProperty('name', 'AbortError');
  expect(run).not.toHaveBeenCalled();
  expect(record).toHaveBeenCalledTimes(1);
});
