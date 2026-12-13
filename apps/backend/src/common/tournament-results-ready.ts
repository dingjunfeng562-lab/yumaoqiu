type MatchResult = {
  status: string; round: string; roundNo: number;
  side1Id: string | null; side2Id: string | null; winnerSide: number | null;
};
type EventResults = {
  format: string;
  /** 并入混编的单项：选手在主项目里比赛，自己没有场次，不参与判断。 */
  mixHostId?: string | null;
  registrations: Array<{ id: string }>;
  matches: MatchResult[];
  secondStage?: {
    matches: Array<{ status: string }>;
    rankings: Array<{ rank: number; entrantId: string | null }>;
  } | null;
};

/** 决赛分出胜负即可公布名次的赛制；季军赛、5-8 名次赛未打完不再阻挡公布。 */
const KNOCKOUT_FORMATS = new Set(['SINGLE_ELIMINATION', 'GROUP_PLUS_KNOCKOUT', 'GROUP_PLUS_KNOCKOUT_STD']);
type TeamResults = {
  format?: string | null;
  teams: Array<{ id: string }>;
  teamMatches: Array<{ status: string; round: string; winnerTeamId: string | null }>;
};

const terminal = (match: { status: string }) => match.status === 'COMPLETED' || match.status === 'CANCELLED';
const hasWinner = (match: MatchResult) => match.status === 'COMPLETED'
  && Boolean(match.winnerSide === 1 ? match.side1Id : match.winnerSide === 2 ? match.side2Id : null);

export function eventResultsReady(event: EventResults): boolean {
  if (!event.matches.length) return false;
  if (event.matches.some((match) => match.status === 'COMPLETED' && (match.side1Id || match.side2Id) && !hasWinner(match))) return false;
  if (event.secondStage) {
    // 冠亚军一经产生即可公布；未打的季军赛、5-8 名次赛不再锁住整个名次表。
    return event.secondStage.rankings.some((ranking) => ranking.rank === 1 && ranking.entrantId);
  }
  if (event.format === 'SINGLE_ELIMINATION_PLUS_GROUP_RANKING') return false;
  if (event.format === 'ROUND_ROBIN') {
    return event.matches.every(terminal) && event.matches.some(hasWinner);
  }
  if (event.format === 'GROUP_PLUS_PLAYOFF') {
    return event.matches.some((match) => match.round === 'P1' && hasWinner(match));
  }
  // 小组赛的「F 组」也叫 F，决赛必须看淘汰赛轮次（roundNo ≥ 1），不能把小组赛当决赛。
  const finalDone = event.matches.some(
    (match) => match.round === 'F' && match.roundNo >= 1 && hasWinner(match),
  );
  if (KNOCKOUT_FORMATS.has(event.format)) {
    // 单淘汰/小组+淘汰：决赛打完就有冠军、亚军和并列季军，先公布，季军赛打完再细分 3、4 名。
    return finalDone;
  }
  // Group stages alone do not establish final knockout results.
  return event.matches.every(terminal) && finalDone;
}

export function tournamentResultsReady(tournament: {
  status: string; events: EventResults[]; teamCompetitions: TeamResults[];
}): boolean {
  const events = tournament.events.filter((event) => !event.mixHostId && (event.registrations.length || event.matches.length));
  const teams = tournament.teamCompetitions.filter((competition) => competition.teams.length || competition.teamMatches.length);
  const hasMatches = events.some((event) => event.matches.length) || teams.some((competition) => competition.teamMatches.length);
  // Keep explicitly finalized, manually entered historical results available.
  if (!hasMatches) return tournament.status === 'FINISHED';
  return events.every(eventResultsReady) && teams.every(teamResultsReady);
}

export function teamResultsReady(competition: TeamResults): boolean {
  if (competition.format === 'ROUND_ROBIN') {
    const count = competition.teams.length;
    return count >= 2 && competition.teamMatches.length === count * (count - 1) / 2
      && competition.teamMatches.every(match => match.status === 'COMPLETED' && Boolean(match.winnerTeamId));
  }
  // 小组赛（单组或多组循环）没有决赛：全部小组对阵结束并分出胜负即可确定名次。
  if (competition.format === 'GROUP_ROUND_ROBIN') {
    return competition.teamMatches.length > 0
      && competition.teamMatches.every(match => match.status === 'COMPLETED' && Boolean(match.winnerTeamId));
  }
  // 淘汰赛：决赛分出胜负即公布冠亚军；季军赛未打完不阻挡，打完后再细分 3、4 名。
  const final = competition.teamMatches.find((match) => match.round === 'F');
  return competition.teamMatches.length > 0
    && Boolean(final && final.status === 'COMPLETED' && final.winnerTeamId);
}
