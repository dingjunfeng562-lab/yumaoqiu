import { ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Format, MatchStatus, Prisma, Role, SecondStageStatus, TeamCompetitionFormat } from '@prisma/client';
import { AuthActor } from '../auth/admin-scope';
import { PrismaService } from '../prisma/prisma.service';
import { ScoringService } from '../scoring/scoring.service';
import { ScoringGateway } from '../scoring/scoring.gateway';
import { isSecondStageFormalRoundNo, SECOND_STAGE_FORMAL_ROUND_NO_BASE } from './second-stage-bracket';
import { resetElimination } from './reset-elimination';
import { mixEventIds } from './event-mix';

import { clearMatchResults } from './clear-match-results';

@Injectable()
export class ResultsResetService {
  private readonly logger = new Logger(ResultsResetService.name);
  constructor(private readonly prisma: PrismaService, private readonly scoring: ScoringService, private readonly gateway: ScoringGateway) {}

  /**
   * 清除成绩的权限：超级管理员不受限；普通管理员只能清理自己名下（submittedById）
   * 的赛事，避免误清别人的赛事。
   */
  private async requireResetPermission(actor: AuthActor, tournamentId: string) {
    if (actor.role === Role.ROOT) return;
    if (actor.role !== Role.ADMIN) throw new ForbiddenException('没有清除比赛成绩的权限');
    const owner = await this.prisma.tournament.findUnique({
      where: { id: tournamentId }, select: { submittedById: true },
    });
    if (!owner || owner.submittedById !== actor.id) {
      throw new ForbiddenException('只能清除自己名下赛事的成绩');
    }
  }

  async resetTeam(teamCompetitionId: string, actor: AuthActor, transaction?: Prisma.TransactionClient) {
    const ownerCheck = await (transaction ?? this.prisma).teamCompetition.findUnique({
      where: { id: teamCompetitionId }, select: { tournamentId: true },
    });
    if (!ownerCheck) throw new NotFoundException('团体赛不存在');
    await this.requireResetPermission(actor, ownerCheck.tournamentId);
    const execute = async (tx: Prisma.TransactionClient) => {
      await tx.$queryRaw`SELECT id FROM TeamCompetition WHERE id = ${teamCompetitionId} FOR UPDATE`;
      const competition = await tx.teamCompetition.findUnique({ where: { id: teamCompetitionId } });
      if (!competition) throw new NotFoundException('团体赛不存在');
      await tx.$queryRaw`SELECT id FROM TeamMatch WHERE teamCompetitionId = ${teamCompetitionId} ORDER BY id FOR UPDATE`;
      await tx.$queryRaw`SELECT m.id FROM \`Match\` m JOIN TeamMatch t ON m.teamMatchId = t.id WHERE t.teamCompetitionId = ${teamCompetitionId} ORDER BY m.id FOR UPDATE`;
      const encounters = await tx.teamMatch.findMany({ where: { teamCompetitionId }, include: { matches: true } });
      if (!encounters.length) throw new ConflictException('当前没有已生成的对阵');
      const matches = encounters.flatMap(encounter => encounter.matches);
      await tx.matchCheckIn.deleteMany({ where: { match: { teamMatch: { teamCompetitionId } } } });
      await clearMatchResults(tx, { teamMatch: { teamCompetitionId } }, '超级管理员清除比赛成绩，签字作废');
      // 追分赛的累计分单独存在 TeamChaseGame/TeamChaseSegment，必须一起清掉，
      // 否则后台清了比分，裁判端的累计分页仍停在原来的分数上。
      await tx.teamChaseGame.deleteMany({ where: { teamMatchId: { in: encounters.map(encounter => encounter.id) } } });
      await tx.teamMatch.updateMany({ where: { teamCompetitionId }, data: {
        status: MatchStatus.PENDING, winnerTeamId: null, team1Wins: 0, team2Wins: 0,
      } });
      const knockout = encounters.filter(encounter => encounter.stage !== 'GROUP');
      const plans = competition.format === TeamCompetitionFormat.SINGLE_ELIMINATION
        ? resetElimination(knockout.map(encounter => ({ ...encounter, side1Id: encounter.team1Id, side2Id: encounter.team2Id })))
        : knockout.map(encounter => ({ id: encounter.id, side1Id: null, side2Id: null, winnerSide: null, status: MatchStatus.PENDING }));
      for (const plan of plans) {
        const original = encounters.find(encounter => encounter.id === plan.id)!;
        const sidesChanged = original.team1Id !== plan.side1Id || original.team2Id !== plan.side2Id;
        const hasNoTeams = !plan.side1Id && !plan.side2Id;
        await tx.teamMatch.update({ where: { id: plan.id }, data: {
          team1Id: plan.side1Id, team2Id: plan.side2Id, status: plan.status,
          winnerTeamId: plan.winnerSide === 1 ? plan.side1Id : plan.winnerSide === 2 ? plan.side2Id : null,
          ...(sidesChanged || hasNoTeams ? { lineupLocked: false } : {}),
        } });
        if (sidesChanged || hasNoTeams) {
          await tx.teamLineup.deleteMany({ where: { teamMatchId: plan.id } });
          await tx.match.updateMany({ where: { teamMatchId: plan.id }, data: { side1Id: null, side2Id: null, lineupLocked: false } });
        }
      }
      await tx.teamGroupMember.updateMany({ where: { group: { teamCompetitionId } }, data: {
        wins: 0, losses: 0, matchesWon: 0, matchesLost: 0, netMatches: 0, groupRank: null, advanced: false,
      } });
      await tx.team.updateMany({ where: { teamCompetitionId }, data: { finalRank: null } });
      await tx.teamDrawClearRequest.updateMany({ where: { teamCompetitionId, status: 'PENDING' }, data: {
        status: 'CANCELLED', decidedById: actor.id, decidedAt: new Date(), decisionRemark: '比赛成绩已清除，原取消申请作废',
      } });
      return { matchesReset: matches.length, matchIds: matches.map(match => match.id), tournamentId: competition.tournamentId };
    };
    const result = transaction ? await execute(transaction) : await this.prisma.$transaction(execute, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 30000 });
    if (!transaction) await this.notify(result.matchIds, result.tournamentId);
    return { matchesReset: result.matchesReset };
  }

  async resetEvent(eventId: string, actor: AuthActor, transaction?: Prisma.TransactionClient) {
    const ownerCheck = await (transaction ?? this.prisma).event.findUnique({
      where: { id: eventId }, select: { tournamentId: true },
    });
    if (!ownerCheck) throw new NotFoundException('单项不存在');
    await this.requireResetPermission(actor, ownerCheck.tournamentId);
    const execute = async (tx: Prisma.TransactionClient) => {
      await tx.$queryRaw`SELECT id FROM Event WHERE id = ${eventId} FOR UPDATE`;
      const event = await tx.event.findUnique({ where: { id: eventId } });
      if (!event) throw new NotFoundException('单项不存在');
      await tx.$queryRaw`SELECT id FROM \`Match\` WHERE eventId = ${eventId} ORDER BY id FOR UPDATE`;
      const matches = await tx.match.findMany({ where: { eventId } });
      if (!matches.length) throw new ConflictException('当前没有已生成的对阵');
      await tx.matchCheckIn.deleteMany({ where: { match: { eventId } } });
      await clearMatchResults(tx, { eventId }, '超级管理员清除比赛成绩，签字作废');
      const pureElimination = event.format === Format.SINGLE_ELIMINATION || event.format === Format.SINGLE_ELIMINATION_PLUS_GROUP_RANKING;
      const knockout = matches.filter(match => match.roundNo > 0 && !isSecondStageFormalRoundNo(match.roundNo));
      if (pureElimination) {
        for (const plan of resetElimination(knockout)) {
          const { id, ...data } = plan;
          await tx.match.update({ where: { id }, data });
        }
      } else {
        await tx.match.updateMany({ where: { eventId, roundNo: { gt: 0 } }, data: { side1Id: null, side2Id: null } });
      }
      // The A-H stage depends on results of the preceding stage. Retain its
      // skeleton and formal Match IDs/schedules, but require entrants to be confirmed again.
      await tx.match.updateMany({ where: { eventId, roundNo: { gte: SECOND_STAGE_FORMAL_ROUND_NO_BASE } }, data: { side1Id: null, side2Id: null } });
      const stage = await tx.secondStage.findUnique({ where: { eventId } });
      if (stage) {
        await tx.secondStageSlot.updateMany({ where: { secondStageId: stage.id }, data: { entrantId: null, entrantNameSnapshot: null } });
        await tx.secondStageMatch.updateMany({ where: { secondStageId: stage.id }, data: {
          side1Id: null, side2Id: null, side1NameSnapshot: null, side2NameSnapshot: null,
          score: null, status: MatchStatus.PENDING, winnerSide: null, winnerId: null, winnerNameSnapshot: null,
        } });
        await tx.secondStageRanking.deleteMany({ where: { secondStageId: stage.id } });
        await tx.secondStage.update({ where: { id: stage.id }, data: {
          status: SecondStageStatus.NOT_STARTED, confirmedAt: null, finishedAt: null, updatedBy: actor.id,
        } });
      }
      // 混编主项目：并入单项选手的名次也在这个排名里，一起清掉。
      await tx.registration.updateMany({ where: { eventId: { in: await mixEventIds(tx, eventId) } }, data: { finalRank: null } });
      await tx.drawGroupMember.updateMany({ where: { drawGroup: { drawBracket: { eventItemId: eventId } } }, data: { groupRank: null, isQualified: false } });
      await tx.drawRedrawRequest.updateMany({ where: { eventItemId: eventId, status: 'PENDING' }, data: {
        status: 'CANCELLED', decidedById: actor.id, decidedAt: new Date(), decisionRemark: '比赛成绩已清除，原重抽申请作废',
      } });
      return { matchIds: matches.map(match => match.id), tournamentId: event.tournamentId };
    };
    const result = transaction ? await execute(transaction) : await this.prisma.$transaction(execute, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 30000 });
    if (!transaction) await this.notify(result.matchIds, result.tournamentId, eventId);
    return { matchesReset: result.matchIds.length };
  }

  async resetTournament(tournamentId: string, actor: AuthActor) {
    await this.requireResetPermission(actor, tournamentId);
    const result = await this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM Tournament WHERE id = ${tournamentId} FOR UPDATE`;
      const tournament = await tx.tournament.findUnique({ where: { id: tournamentId }, select: { id: true } });
      if (!tournament) throw new NotFoundException('赛事不存在');
      const events = await tx.event.findMany({ where: { tournamentId, matches: { some: {} } }, select: { id: true }, orderBy: { id: 'asc' } });
      const teams = await tx.teamCompetition.findMany({ where: { tournamentId, teamMatches: { some: {} } }, select: { id: true }, orderBy: { id: 'asc' } });
      let matchesReset = 0;
      for (const event of events) matchesReset += (await this.resetEvent(event.id, actor, tx)).matchesReset;
      for (const team of teams) matchesReset += (await this.resetTeam(team.id, actor, tx)).matchesReset;
      const matches = await tx.match.findMany({ where: { OR: [{ event: { tournamentId } }, { teamMatch: { teamCompetition: { tournamentId } } }] }, select: { id: true } });
      return { matchesReset, matchIds: matches.map(match => match.id), eventsReset: events.length, teamsReset: teams.length };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 120000 });
    await this.notify(result.matchIds, tournamentId);
    return { matchesReset: result.matchesReset, eventsReset: result.eventsReset, teamsReset: result.teamsReset };
  }

  private async notify(matchIds: string[], tournamentId: string, eventId?: string) {
    // A notification failure must not report an already-committed reset as failed.
    for (const matchId of matchIds) {
      try { this.gateway.emitMatchState(matchId, await this.scoring.getMatchState(matchId)); }
      catch (error) { this.logger.warn(`清除成绩后通知场次 ${matchId} 失败: ${String(error)}`); }
    }
    try { this.gateway.emitBracketUpdate({ tournamentId, eventId }); }
    catch (error) { this.logger.warn(`清除成绩后通知对阵失败: ${String(error)}`); }
  }
}
