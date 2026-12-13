import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { MatchStatus } from '@prisma/client';
import type { AuthActor } from '../auth/admin-scope';
import { tournamentScope } from '../auth/admin-scope';
import { hasPermission } from '../auth/permissions';
import { PrismaService } from '../prisma/prisma.service';
import { CheckInService } from '../check-in/check-in.service';

@Injectable()
export class AiEventContextService {
  constructor(private readonly prisma: PrismaService, private readonly checkIn: CheckInService) {}

  async getOverview(tournamentId: string, actor: AuthActor) {
    if (!hasPermission(actor, 'DASHBOARD', 'TOURNAMENTS', 'PLAYERS', 'DATA_EXPORT', 'EVENTS', 'SCHEDULING', 'SCORING')) {
      throw new ForbiddenException('当前账号没有赛事数据查询权限');
    }

    const tournament = await this.prisma.tournament.findFirst({
      where: { id: tournamentId, ...tournamentScope(actor) },
      select: { id: true, name: true, startDate: true, endDate: true, status: true, approvalStatus: true, isPublished: true, isArchived: true },
    });
    if (!tournament) throw new NotFoundException('赛事不存在或无权访问');

    const [events, teams, matches, pendingRegistrations] = await Promise.all([
      this.prisma.event.findMany({ where: { tournamentId }, select: { id: true, type: true, groupLabel: true, _count: { select: { registrations: true, matches: true } } } }),
      this.prisma.teamCompetition.findMany({ where: { tournamentId }, select: { id: true, name: true, _count: { select: { teams: true, teamMatches: true } } } }),
      this.prisma.match.findMany({
        where: { OR: [{ event: { tournamentId } }, { teamMatch: { teamCompetition: { tournamentId } } }] },
        select: { id: true, status: true, scheduledAt: true, startedAt: true, finishedAt: true, eventId: true, teamMatchId: true, venueId: true },
      }),
      this.prisma.competitionRegistration.count({ where: { competitionId: tournamentId, status: 'PENDING' } }),
    ]);

    const countedMatches = new Set(matches.map((match) => match.id));
    const totalMatches = countedMatches.size;
    const effectiveMatches = matches.filter((match) => match.status !== MatchStatus.CANCELLED).length;
    const byStatus = {
      pending: matches.filter((match) => match.status === MatchStatus.PENDING).length,
      live: matches.filter((match) => match.status === MatchStatus.LIVE).length,
      completed: matches.filter((match) => match.status === MatchStatus.COMPLETED).length,
      cancelled: matches.filter((match) => match.status === MatchStatus.CANCELLED).length,
    };
    const checkInBoard = await this.checkIn.board(tournamentId, actor);
    const checkInsByMatch = new Map(checkInBoard.matches.map((match) => [match.id, Number(match.side1.checkedAt !== null) + Number(match.side2.checkedAt !== null)]));
    const pendingMatches = matches.filter((match) => match.status === MatchStatus.PENDING && checkInBoard.matches.some((item) => item.id === match.id));
    const signedBoth = pendingMatches.filter((match) => (checkInsByMatch.get(match.id) ?? 0) >= 2).length;
    const signedNeither = pendingMatches.filter((match) => (checkInsByMatch.get(match.id) ?? 0) === 0).length;
    const signedOne = pendingMatches.filter((match) => checkInsByMatch.get(match.id) === 1).length;

    return {
      tournament,
      generatedAt: new Date().toISOString(),
      registration: {
        pendingReview: pendingRegistrations,
        events: events.map((event) => ({ id: event.id, type: event.type, group: event.groupLabel, registrationEntries: event._count.registrations, generatedMatches: event._count.matches })),
      },
      teamCompetitions: teams.map((team) => ({ id: team.id, name: team.name, teamCount: team._count.teams, generatedMatches: team._count.teamMatches })),
      matches: { total: totalMatches, ...byStatus, completionRate: effectiveMatches ? Math.round(byStatus.completed / effectiveMatches * 1000) / 10 : null, effectiveMatches },
      checkIn: { pendingMatches: pendingMatches.length, bothSigned: signedBoth, oneSigned: signedOne, neitherSigned: signedNeither },
      notes: ['比赛状态采用赛事后台状态字段。', '签到汇总按待开赛比赛的双方签到记录统计。', '取消场次不计入已完成场次。'],
    };
  }
  async resolveForQuestion(question: string, actor: AuthActor) {
    if (!hasPermission(actor, 'DASHBOARD', 'TOURNAMENTS', 'PLAYERS', 'DATA_EXPORT', 'EVENTS', 'SCHEDULING', 'SCORING')) {
      throw new ForbiddenException('当前账号没有赛事数据查询权限');
    }
    const tournaments = await this.prisma.tournament.findMany({
      where: tournamentScope(actor),
      select: { id: true, name: true, edition: true, startDate: true, endDate: true, isArchived: true },
      orderBy: [{ startDate: 'desc' }, { id: 'asc' }],
    });
    const accessible = tournaments.filter((item) => !item.isArchived);
    if (!accessible.length) throw new NotFoundException('当前账号没有可查询的赛事');
    const normalizedQuestion = question.toLocaleLowerCase();
    const exactMatches = accessible.filter((item) => item.name.trim() && normalizedQuestion.includes(item.name.toLocaleLowerCase()));
    const longestName = Math.max(0, ...exactMatches.map((item) => item.name.length));
    const bestMatches = exactMatches.filter((item) => item.name.length === longestName);
    if (bestMatches.length === 1) return { overview: await this.getOverview(bestMatches[0].id, actor), requiresClarification: false as const };
    if (accessible.length === 1) return { overview: await this.getOverview(accessible[0].id, actor), requiresClarification: false as const };
    return {
      overview: null,
      requiresClarification: true as const,
      tournaments: accessible.map(({ name, edition, startDate, endDate }) => ({ name, edition, startDate, endDate })),
    };
  }

}
