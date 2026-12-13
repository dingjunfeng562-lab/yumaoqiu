import { eventResultsReady, teamResultsReady } from './tournament-results-ready';

const match = (round: string, overrides: Record<string, unknown> = {}) => ({
  status: 'COMPLETED',
  round,
  roundNo: 1,
  side1Id: 'a',
  side2Id: 'b',
  winnerSide: 1,
  ...overrides,
});

const event = (format: string, matches: ReturnType<typeof match>[], extra: Record<string, unknown> = {}) => ({
  format,
  registrations: [{ id: 'a' }],
  matches,
  ...extra,
});

describe('eventResultsReady：决赛打完即可公布名次', () => {
  it('单淘汰决赛已分胜负，季军赛和 5-8 名次赛还没打也放行', () => {
    expect(eventResultsReady(event('SINGLE_ELIMINATION', [
      match('SF'),
      match('SF', { side1Id: 'c', side2Id: 'd' }),
      match('F', { side1Id: 'a', side2Id: 'c', roundNo: 2 }),
      match('BRONZE', { status: 'PENDING', winnerSide: null, side1Id: 'b', side2Id: 'd', roundNo: 2 }),
      match('P5-8名半决赛', { status: 'PENDING', winnerSide: null, roundNo: 90 }),
    ]))).toBe(true);
  });

  it('小组+淘汰同样只看决赛；决赛没打不放行', () => {
    expect(eventResultsReady(event('GROUP_PLUS_KNOCKOUT_STD', [
      match('F', { status: 'PENDING', winnerSide: null }),
    ]))).toBe(false);
    expect(eventResultsReady(event('GROUP_PLUS_KNOCKOUT_STD', [match('F')]))).toBe(true);
  });

  it('只有小组赛、没有决赛时不公布淘汰名次', () => {
    expect(eventResultsReady(event('GROUP_PLUS_KNOCKOUT_STD', [
      match('A', { roundNo: 0, side1Id: 'a', side2Id: 'b' }),
    ]))).toBe(false);
  });

  it('小组赛的 F 组打完不算决赛，必须等淘汰赛决赛', () => {
    expect(eventResultsReady(event('GROUP_PLUS_KNOCKOUT_STD', [
      match('F', { roundNo: 0, side1Id: 'a', side2Id: 'b' }),
      match('SF', { status: 'PENDING', winnerSide: null, side1Id: 'c', side2Id: 'd', roundNo: 1 }),
    ]))).toBe(false);
  });

  it('A-H 第二阶段只要冠亚军产生就放行，未打的季军赛不阻挡', () => {
    const secondStage = {
      matches: [{ status: 'PENDING' }],
      rankings: [{ rank: 1, entrantId: 'a' }, { rank: 2, entrantId: 'b' }],
    };
    expect(eventResultsReady(event('SINGLE_ELIMINATION_PLUS_GROUP_RANKING', [match('F')], { secondStage }))).toBe(true);
    expect(eventResultsReady(event('SINGLE_ELIMINATION_PLUS_GROUP_RANKING', [match('F')], {
      secondStage: { matches: [], rankings: [] },
    }))).toBe(false);
  });

  it('小组循环仍要全部场次结束', () => {
    expect(eventResultsReady(event('ROUND_ROBIN', [
      match('A', { status: 'PENDING', winnerSide: null }),
      match('B'),
    ]))).toBe(false);
    expect(eventResultsReady(event('ROUND_ROBIN', [match('A'), match('B')]))).toBe(true);
  });

  it('已结束但没有胜方的场次视为数据异常，不公布', () => {
    expect(eventResultsReady(event('SINGLE_ELIMINATION', [
      match('F', { winnerSide: null }),
    ]))).toBe(false);
  });
});

describe('teamResultsReady', () => {
  it('团体淘汰赛决赛分出胜负即可公布，季军赛未打不阻挡', () => {
    expect(teamResultsReady({
      format: 'SINGLE_ELIMINATION',
      teams: [{ id: 'a' }],
      teamMatches: [
        { status: 'COMPLETED', round: 'F', winnerTeamId: 'a' },
        { status: 'PENDING', round: 'BRONZE', winnerTeamId: null },
      ],
    })).toBe(true);
  });

  it('团体循环赛仍要求全部对阵结束并分出胜负', () => {
    expect(teamResultsReady({
      format: 'ROUND_ROBIN',
      teams: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
      teamMatches: [
        { status: 'COMPLETED', round: 'R', winnerTeamId: 'a' },
        { status: 'PENDING', round: 'R', winnerTeamId: null },
      ],
    })).toBe(false);
  });
});
