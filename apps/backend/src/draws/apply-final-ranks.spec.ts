import { MatchStatus } from '@prisma/client';
import { DrawsService } from './draws.service';

type Row = {
  round: string;
  roundNo: number;
  matchNo?: number;
  status: MatchStatus;
  side1Id: string | null;
  side2Id: string | null;
  winnerSide: number | null;
};

const match = (round: string, roundNo: number, side1Id: string | null, side2Id: string | null, winnerSide: number | null, matchNo = 1): Row => ({
  round, roundNo, matchNo,
  status: winnerSide == null ? MatchStatus.PENDING : MatchStatus.COMPLETED,
  side1Id, side2Id, winnerSide,
});

const fourPlayers: Row[] = [
  match('SF', 1, 'a', 'b', 1),
  match('SF', 1, 'c', 'd', 1),
  match('F', 2, 'a', 'c', 1),
];

const bronzePending = match('BRONZE', 2, 'b', 'd', null, 2);

/** 八人单淘汰：四分之一决赛、半决赛、决赛、季军赛，外加 5-8 名次赛。 */
function eightPlayers(lowerDone: boolean): Row[] {
  return [
    match('QF', 1, 'a', 'b', 1), match('QF', 1, 'c', 'd', 1, 2),
    match('QF', 1, 'e', 'f', 1, 3), match('QF', 1, 'g', 'h', 1, 4),
    match('SF', 2, 'a', 'c', 1), match('SF', 2, 'e', 'g', 1, 2),
    match('F', 3, 'a', 'e', 1),
    match('BRONZE', 3, 'c', 'g', 1, 2),
    match('P5-8名半决赛', 90, 'b', 'd', 1, 1), match('P5-8名半决赛', 90, 'f', 'h', 1, 2),
    match('P5-6名决赛', 91, 'b', 'f', lowerDone ? 1 : null, 1),
    match('P7-8名决赛', 91, 'd', 'h', lowerDone ? 1 : null, 2),
  ];
}

function fixture(matches: Row[]) {
  const prisma: any = {
    event: {
      findUnique: jest.fn(async () => ({ id: 'e1', format: 'SINGLE_ELIMINATION', rankingLimit: null, mixHostId: null })),
      findMany: jest.fn(async () => []),
      update: jest.fn(async () => ({})),
    },
    secondStage: { findUnique: jest.fn(async () => null) },
    match: { findMany: jest.fn(async () => matches) },
    registration: {
      updateMany: jest.fn(async () => ({ count: 1 })),
      findMany: jest.fn(async () => ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((id) => ({ id, name: id.toUpperCase(), player1: null, player2: null }))),
    },
    $transaction: jest.fn(async (run: (tx: unknown) => unknown) => run(prisma)),
  };
  const service = new DrawsService(prisma, {} as never, {} as never, {} as never);
  return { prisma, service };
}

describe('DrawsService.applyEventFinalRanks', () => {
  it('决赛打完、季军赛没打：直接排出一二名和并列第三，默认前四', async () => {
    const { service, prisma } = fixture([...fourPlayers, bronzePending]);
    const result = await service.applyEventFinalRanks('e1');
    expect(result.limit).toBe(4);
    expect(result.rows.map((row) => [row.rank, row.name])).toEqual([[1, 'A'], [2, 'C'], [3, 'B'], [3, 'D']]);
    expect(prisma.event.update).toHaveBeenCalledWith({ where: { id: 'e1' }, data: { rankingLimit: 4 } });
    const written = prisma.registration.updateMany.mock.calls
      .filter(([args]: any[]) => args.data.finalRank != null)
      .map(([args]: any[]) => [args.where.id, args.data.finalRank]);
    expect(written).toEqual([['a', 1], ['c', 2], ['b', 3], ['d', 3]]);
  });

  it('季军赛打完后把第三、第四名分开', async () => {
    const { service } = fixture([
      ...fourPlayers,
      { ...bronzePending, status: MatchStatus.COMPLETED, winnerSide: 1 },
    ]);
    const result = await service.applyEventFinalRanks('e1', 4);
    expect(result.rows.map((row) => [row.rank, row.name])).toEqual([[1, 'A'], [2, 'C'], [3, 'B'], [4, 'D']]);
  });

  it('取前四时，5-8 名次赛没打也不影响排定', async () => {
    const { service } = fixture(eightPlayers(false));
    const result = await service.applyEventFinalRanks('e1', 4);
    expect(result.rows.map((row) => [row.rank, row.name])).toEqual([[1, 'A'], [2, 'E'], [3, 'C'], [4, 'G']]);
  });

  it('取前八时合并 5-8 名次赛结果，排出完整的 1-8 名', async () => {
    const { service } = fixture(eightPlayers(true));
    const result = await service.applyEventFinalRanks('e1', 8);
    expect(result.limit).toBe(8);
    expect(result.rows.map((row) => [row.rank, row.name])).toEqual([
      [1, 'A'], [2, 'E'], [3, 'C'], [4, 'G'], [5, 'B'], [6, 'F'], [7, 'D'], [8, 'H'],
    ]);
  });

  it('取前八但 5-8 名次赛没打：明确提示第 5 名尚未决出，不写半成品', async () => {
    const { service, prisma } = fixture(eightPlayers(false));
    await expect(service.applyEventFinalRanks('e1', 8)).rejects.toThrow('第 5 名及以后尚未决出');
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('自定义取到第 6 名时只写前 6 个名次', async () => {
    const { service, prisma } = fixture(eightPlayers(true));
    const result = await service.applyEventFinalRanks('e1', 6);
    expect(result.rows.map((row) => row.rank)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(prisma.event.update).toHaveBeenCalledWith({ where: { id: 'e1' }, data: { rankingLimit: 6 } });
  });

  it('决赛没打完不许排定，也不写任何名次', async () => {
    const { service, prisma } = fixture([
      fourPlayers[0], fourPlayers[1],
      { ...fourPlayers[2], status: MatchStatus.PENDING, winnerSide: null },
      bronzePending,
    ]);
    await expect(service.applyEventFinalRanks('e1')).rejects.toThrow('决赛尚未打完');
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('只取前两名时不写入第三名', async () => {
    const { service } = fixture([...fourPlayers, bronzePending]);
    const result = await service.applyEventFinalRanks('e1', 2);
    expect(result.limit).toBe(2);
    expect(result.rows.map((row) => row.rank)).toEqual([1, 2]);
  });
});
