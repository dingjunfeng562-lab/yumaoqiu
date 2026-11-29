import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { RolesGuard } from './roles.guard';
import { TeamCompetitionsController } from '../team-competitions/team-competitions.controller';
import { DrawsController } from '../draws/draws.controller';
import { ResultsResetController } from '../common/results-reset.controller';

describe('ROOT action boundaries', () => {
  const prisma = {
    teamCompetition: { findUnique: jest.fn().mockResolvedValue({ tournamentId: 'owned' }) },
    tournament: { findFirst: jest.fn().mockResolvedValue({ id: 'owned' }) },
  };
  const guard = new RolesGuard(new Reflector(), prisma as never);
  function context(controller: any, action: string, role = 'ADMIN', permissions = ['TEAMS', 'DRAWS']) {
    return { getClass: () => controller, getHandler: () => controller.prototype[action],
      switchToHttp: () => ({ getRequest: () => ({ user: { id: 'admin', role, permissions }, params: { id: 'owned-team' } }) }),
    } as ExecutionContext;
  }
  it.each([
    [TeamCompetitionsController, 'approveClearDrawRequest'], [TeamCompetitionsController, 'rejectClearDrawRequest'],
    [DrawsController, 'approveRedrawRequest'], [DrawsController, 'rejectRedrawRequest'], [DrawsController, 'clearAllDraws'],
    [ResultsResetController, 'resetTeam'], [ResultsResetController, 'resetEvent'],
  ])('rejects feature-authorized admins for %p.%s', async (controller, action) => {
    expect(await guard.canActivate(context(controller, action))).toBe(false);
    expect(await guard.canActivate(context(controller, action, 'ROOT'))).toBe(true);
  });
  it('retains normal team access for the owner', async () => {
    expect(await guard.canActivate(context(TeamCompetitionsController, 'clearDraw'))).toBe(true);
  });
});

describe('lineup payload player references', () => {
  // 回归：出场名单里的选手可能由后台导入/SQL 初始化，ownerId 为空。
  // 守卫只能校验“选手存在”，归属由 service 校验“属于该队”，否则整份名单提交 404。
  const prisma = {
    teamMatch: { findUnique: jest.fn().mockResolvedValue({ teamCompetition: { tournamentId: 'owned' } }) },
    team: { findUnique: jest.fn().mockResolvedValue({ teamCompetition: { tournamentId: 'owned' } }) },
    tournament: { findFirst: jest.fn().mockResolvedValue({ id: 'owned' }) },
    player: {
      findFirst: jest.fn().mockResolvedValue(null),
      findUnique: jest.fn().mockResolvedValue({ id: 'p1' }),
    },
  };
  const guard = new RolesGuard(new Reflector(), prisma as never);
  const request = () => ({
    user: { id: 'admin', role: 'ADMIN', permissions: ['TEAMS'] },
    params: { teamMatchId: 'tm1' },
    query: {},
    body: { selections: [{ teamId: 'tb1', teamCompetitionItemId: 'i1', player1Id: 'p1', player2Id: 'p2' }], lock: true },
    route: { path: '/team-competitions/team-matches/:teamMatchId/lineups' },
  });
  const context = () => ({
    getClass: () => TeamCompetitionsController,
    getHandler: () => TeamCompetitionsController.prototype.setTeamLineups,
    switchToHttp: () => ({ getRequest: request }),
  }) as unknown as ExecutionContext;

  beforeEach(() => {
    prisma.player.findUnique.mockResolvedValue({ id: 'p1' });
    prisma.player.findFirst.mockResolvedValue(null);
  });

  it('accepts existing players that are not owned by the caller', async () => {
    await expect(guard.canActivate(context())).resolves.toBe(true);
    expect(prisma.player.findFirst).not.toHaveBeenCalled();
  });

  it('rejects unknown player ids', async () => {
    prisma.player.findUnique.mockResolvedValueOnce(null);
    await expect(guard.canActivate(context())).rejects.toThrow('选手不存在');
  });
});
