export const SECOND_STAGE_MAX_RANK = 8;

export function compactGroupRankLabel(label: string) {
  return label.replace(/^([A-Z]+)组第([1-9]\d*)名$/, '$1$2');
}

/** 签位显示：保留「A组第1名」这类可读说明，A1/C2 只在空间极窄处使用。 */
export function groupRankLabel(label: string) {
  return /^[A-Z]+组第[1-9]\d*名$/.test(label) || /^\d+组第[1-9]\d*名$/.test(label) ? label : compactGroupRankLabel(label);
}

export function secondStageRankingLimit(data?: { rankingLimit?: number | null; rankingMode?: string | null }) {
  return data?.rankingLimit ?? (data?.rankingMode === 'TOP_6' ? 6 : SECOND_STAGE_MAX_RANK);
}

export function includesSecondStageMatch(matchNo: number, rankLimit: number) {
  if (matchNo === 8) return rankLimit >= 3;
  if (matchNo >= 9 && matchNo <= 11) return rankLimit >= 5;
  if (matchNo === 12) return rankLimit >= 7;
  return true;
}
