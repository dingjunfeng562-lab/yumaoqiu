export type ModelCallPhase = 'GENERATE' | 'AUDIT';

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function tokenCount(value: unknown) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 2_147_483_647 ? value : null;
}

export function readModelUsage(payload: unknown) {
  const usage = object(object(payload).usage);
  const inputTokens = tokenCount(usage.prompt_tokens ?? usage.input_tokens);
  const outputTokens = tokenCount(usage.completion_tokens ?? usage.output_tokens);
  const cached = tokenCount(object(usage.prompt_tokens_details).cached_tokens
    ?? object(usage.input_tokens_details).cached_tokens ?? usage.prompt_cache_hit_tokens);
  return {
    inputTokens, outputTokens,
    cachedTokens: cached !== null && (inputTokens === null || cached <= inputTokens) ? cached : null,
    totalTokens: tokenCount(usage.total_tokens) ?? (inputTokens !== null && outputTokens !== null ? tokenCount(inputTokens + outputTokens) : null),
  };
}

export type ModelCall = ReturnType<typeof readModelUsage> & {
  phase: ModelCallPhase;
  outcome: 'COMPLETE' | 'FAILED' | 'CANCELLED';
  durationMs: number;
};

export async function trackModelCall<T>(
  phase: ModelCallPhase, signal: AbortSignal, record: (call: ModelCall) => Promise<unknown>,
  run: (observe: (payload: unknown) => void) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  const start = performance.now();
  let usage = readModelUsage(null);
  let outcome: ModelCall['outcome'] = 'FAILED';
  try {
    const result = await run(payload => { usage = readModelUsage(payload); });
    outcome = 'COMPLETE';
    return result;
  } catch (error) {
    if (signal.aborted) outcome = 'CANCELLED';
    throw error;
  } finally {
    try { await record({ phase, outcome, durationMs: Math.round(performance.now() - start), ...usage }); }
    catch { console.error('AI model usage record failed'); }
  }
}
