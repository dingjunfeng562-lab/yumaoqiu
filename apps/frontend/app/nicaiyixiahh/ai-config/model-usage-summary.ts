export type ModelCall = {
  id: string;
  createdAt: string;
  phase: string;
  outcome: string;
  durationMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedTokens: number | null;
  totalTokens: number | null;
  estimatedCostCny: string | null;
  request: { id: string; userId: string; tournamentId: string | null; modelId: string; feature: string; points: number; status: string };
};

export function filterModelCalls(calls: readonly ModelCall[], filters: { model?: string; feature?: string; phase?: string }) {
  return calls.filter(call => (!filters.model || call.request.modelId === filters.model)
    && (!filters.feature || call.request.feature === filters.feature)
    && (!filters.phase || call.phase === filters.phase));
}

export function summarizeModelCalls(calls: readonly ModelCall[]) {
  const phases = new Map<string, { phase: string; calls: number; known: number; unknown: number; total: number | null }>();
  for (const call of calls) {
    const row = phases.get(call.phase) ?? { phase: call.phase, calls: 0, known: 0, unknown: 0, total: null };
    row.calls++;
    if (call.totalTokens === null) row.unknown++;
    else {
      row.known++;
      row.total = (row.total ?? 0) + call.totalTokens;
    }
    phases.set(call.phase, row);
  }
  return [...phases.values()].sort((a, b) => (a.phase === 'GENERATE' ? 0 : a.phase === 'AUDIT' ? 1 : 2) - (b.phase === 'GENERATE' ? 0 : b.phase === 'AUDIT' ? 1 : 2));
}
