import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { MatchStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { TeamCompetitionsService } from '../team-competitions/team-competitions.service';

export type ChaseConfig = { target: number; breakpoints: number[]; deuce: boolean; gamesToWin: number };
const DEFAULT_CONFIG: ChaseConfig = { target: 55, breakpoints: [11, 22, 33, 44], deuce: false, gamesToWin: 2 };
type Side = 1 | 2;

/** 追分赛：累计分制团体赛，局内先到目标分者赢一局，到节点双方换人。 */
@Injectable()
export class TeamChaseService {
  constructor(private prisma: PrismaService, private teamCompetitions: TeamCompetitionsService) {}

  private config(competition: { chaseConfig: unknown }): ChaseConfig {
    const raw = (competition.chaseConfig ?? {}) as { target?: number; breakpoints?: number[]; deuce?: boolean; gamesToWin?: number };
    const target = Number(raw.target) > 0 ? Number(raw.target) : DEFAULT_CONFIG.target;
    const breakpoints = Array.isArray(raw.breakpoints)
      ? raw.breakpoints.map((n) => Number(n)).filter((n) => Number.isFinite(n) && n > 0 && n < target).sort((a, b) => a - b)
      : DEFAULT_CONFIG.breakpoints.filter((n) => n < target);
    return { target, breakpoints, deuce: raw.deuce === true, gamesToWin: Number(raw.gamesToWin) > 0 ? Number(raw.gamesToWin) : DEFAULT_CONFIG.gamesToWin };
  }

  private async load(competitionId: string, matchId: string) {
    const match = await this.prisma.teamMatch.findUnique({
      where: { id: matchId },
      include: {
        team1: true,
        team2: true,
        teamCompetition: { include: { items: { orderBy: { sortOrder: 'asc' } }, tournament: { select: { approvalStatus: true } } } },
        chaseGames: { include: { segments: { orderBy: { idx: 'asc' } } }, orderBy: { gameNo: 'asc' } },
        lineups: { include: { player1: true, player2: true } },
      },
    });
    if (!match || match.teamCompetitionId !== competitionId) throw new NotFoundException('团体赛对阵不存在');
    if (match.teamCompetition.format !== 'CHASE') throw new BadRequestException('该团体赛不是追分赛');
    return match;
  }

  private lineupFor(match: any, itemId: string | null, teamId: string | null) {
    if (!itemId || !teamId) return null;
    return (match.lineups ?? []).find((lineup: any) => lineup.teamCompetitionItemId === itemId && lineup.teamId === teamId) ?? null;
  }

  private view(match: any) {
    const config = this.config(match.teamCompetition);
    return {
      match: {
        id: match.id,
        status: match.status,
        team1: match.team1 ? { id: match.team1.id, name: match.team1.name, affiliation: match.team1.affiliation } : null,
        team2: match.team2 ? { id: match.team2.id, name: match.team2.name, affiliation: match.team2.affiliation } : null,
        team1Wins: match.team1Wins,
        team2Wins: match.team2Wins,
        winnerTeamId: match.winnerTeamId,
        round: match.round,
      },
      config,
      items: match.teamCompetition.items.map((item: any) => ({ id: item.id, eventType: item.eventType, sortOrder: item.sortOrder })),
      lineups: (match.lineups ?? []).map((lineup: any) => ({
        itemId: lineup.teamCompetitionItemId,
        teamId: lineup.teamId,
        player1Id: lineup.player1Id,
        player2Id: lineup.player2Id,
        player1Name: lineup.player1 ? lineup.player1.name : null,
        player2Name: lineup.player2 ? lineup.player2.name : null,
      })),
      games: match.chaseGames.map((game: any) => ({
        id: game.id, gameNo: game.gameNo, status: game.status, target: game.target,
        breakpoints: (game.breakpoints as number[] | null) ?? config.breakpoints,
        side1Score: game.side1Score, side2Score: game.side2Score,
        segmentIndex: game.segmentIndex, servingSide: game.servingSide, winnerTeamId: game.winnerTeamId,
        segments: game.segments.map((segment: any) => ({
          idx: segment.idx, itemId: segment.itemId, side1Score: segment.side1Score, side2Score: segment.side2Score,
          side1Player1Id: segment.side1Player1Id, side1Player2Id: segment.side1Player2Id,
          side2Player1Id: segment.side2Player1Id, side2Player2Id: segment.side2Player2Id,
          finished: Boolean(segment.finishedAt),
        })),
      })),
    };
  }

  async state(competitionId: string, matchId: string) {
    return this.view(await this.load(competitionId, matchId));
  }

  private async competitionIdOf(matchId: string) {
    const match = await this.prisma.teamMatch.findUnique({ where: { id: matchId }, select: { teamCompetitionId: true } });
    if (!match) throw new NotFoundException('团体赛对阵不存在');
    return match.teamCompetitionId;
  }

  async stateByMatch(matchId: string) {
    return this.state(await this.competitionIdOf(matchId), matchId);
  }

  async startByMatch(matchId: string, servingSide?: Side) {
    return this.start(await this.competitionIdOf(matchId), matchId, servingSide);
  }

  async pointByMatch(matchId: string, side: Side) {
    return this.addPoint(await this.competitionIdOf(matchId), matchId, side);
  }

  async undoByMatch(matchId: string, side?: Side) {
    return this.undoPoint(await this.competitionIdOf(matchId), matchId, side);
  }

  async lineupByMatch(matchId: string, dto: { gameNo: number; idx: number; teamId: string; player1Id?: string | null; player2Id?: string | null }) {
    return this.setLineup(await this.competitionIdOf(matchId), matchId, dto);
  }

  /** 某个赛事下所有追分赛对阵（裁判端列表用）。 */
  async listByTournament(tournamentId: string) {
    const competitions = await this.prisma.teamCompetition.findMany({
      where: { tournamentId, format: 'CHASE' },
      select: { id: true, name: true, chaseConfig: true },
    });
    if (!competitions.length) return [];
    const matches = await this.prisma.teamMatch.findMany({
      where: { teamCompetitionId: { in: competitions.map((item) => item.id) } },
      include: { team1: true, team2: true, chaseGames: { orderBy: { gameNo: 'asc' } } },
      orderBy: [{ roundNo: 'asc' }, { matchNo: 'asc' }],
    });
    return matches.map((match) => {
      const competition = competitions.find((item) => item.id === match.teamCompetitionId);
      const last = match.chaseGames[match.chaseGames.length - 1];
      return {
        id: match.id,
        competitionId: match.teamCompetitionId,
        competitionName: competition ? competition.name : '',
        round: match.round,
        matchNo: match.matchNo,
        stage: match.stage,
        status: match.status,
        team1: match.team1 ? { id: match.team1.id, name: match.team1.name } : null,
        team2: match.team2 ? { id: match.team2.id, name: match.team2.name } : null,
        team1Wins: match.team1Wins,
        team2Wins: match.team2Wins,
        current: last
          ? { gameNo: last.gameNo, status: last.status, side1Score: last.side1Score, side2Score: last.side2Score }
          : null,
      };
    });
  }

  /** 未通过超级管理员审核的赛事不能记分。 */
  private async assertApproved(match: any) {
    const status = match?.teamCompetition?.tournament?.approvalStatus;
    if (status && status !== 'APPROVED') {
      throw new ForbiddenException('赛事尚未通过超级管理员审核，暂不能记分');
    }
  }

  async start(competitionId: string, matchId: string, servingSide?: Side) {
    const match = await this.load(competitionId, matchId);
    await this.assertApproved(match);
    const config = this.config(match.teamCompetition);
    if (match.status === MatchStatus.COMPLETED) throw new BadRequestException('本场已结束');
    if (match.chaseGames.some((game: any) => game.status === 'PLAYING')) return this.view(match);
    // 五棒都要有双方名单，缺哪棒先补，否则后面换棒会没人可上。
    const missing = match.teamCompetition.items
      .map((item: any, idx: number) => ({ item, idx }))
      .filter(({ item }) => !this.lineupFor(match, item.id, match.team1Id) || !this.lineupFor(match, item.id, match.team2Id))
      .map(({ idx }) => `第 ${idx + 1} 棒`);
    if (missing.length) throw new BadRequestException(`请先填齐并锁定名单：${missing.join('、')}`);
    const last = match.chaseGames[match.chaseGames.length - 1];
    const winnerSide: Side = last && last.winnerTeamId
      ? (last.winnerTeamId === match.team1Id ? 1 : 2)
      : (servingSide ?? 1);
    const gameNo = (last ? last.gameNo : 0) + 1;
    const firstItem = match.teamCompetition.items[0];
    await this.prisma.$transaction(async (tx) => {
      const created = await tx.teamChaseGame.create({
        data: { teamMatchId: match.id, gameNo, target: config.target, breakpoints: config.breakpoints as unknown as object, status: 'PLAYING', servingSide: winnerSide, startedAt: new Date() },
      });
      const first1 = this.lineupFor(match, firstItem ? firstItem.id : null, match.team1Id);
      const first2 = this.lineupFor(match, firstItem ? firstItem.id : null, match.team2Id);
      await tx.teamChaseSegment.create({
        data: {
          gameId: created.id,
          idx: 0,
          itemId: firstItem ? firstItem.id : null,
          side1Player1Id: first1 ? first1.player1Id : null,
          side1Player2Id: first1 ? first1.player2Id : null,
          side2Player1Id: first2 ? first2.player1Id : null,
          side2Player2Id: first2 ? first2.player2Id : null,
          startedAt: new Date(),
        },
      });
      if (match.status !== MatchStatus.LIVE) {
        await tx.teamMatch.update({ where: { id: match.id }, data: { status: MatchStatus.LIVE } });
      }
    });
    return this.state(competitionId, matchId);
  }

  async addPoint(competitionId: string, matchId: string, side: Side) {
    if (side !== 1 && side !== 2) throw new BadRequestException('side 只能是 1 或 2');
    const match = await this.load(competitionId, matchId);
    await this.assertApproved(match);
    const config = this.config(match.teamCompetition);
    const game = match.chaseGames[match.chaseGames.length - 1];
    if (!game || game.status !== 'PLAYING') throw new BadRequestException('本局还没开始，请先开始');
    const side1Score = game.side1Score + (side === 1 ? 1 : 0);
    const side2Score = game.side2Score + (side === 2 ? 1 : 0);
    const maxScore = Math.max(side1Score, side2Score);
    const breakpoints = ((game.breakpoints as number[] | null) ?? config.breakpoints) as number[];
    const target = game.target || config.target;
    const winSide: Side | null = !config.deuce
      ? (side1Score >= target ? 1 : side2Score >= target ? 2 : null)
      : (Math.abs(side1Score - side2Score) >= 2 && maxScore >= target ? (side1Score > side2Score ? 1 : 2) : null);
    const segmentIndex = game.segmentIndex;
    const segmentEnd = !winSide && segmentIndex < breakpoints.length && maxScore >= breakpoints[segmentIndex];
    const prev = game.segments.filter((segment: any) => segment.idx < segmentIndex);
    const prev1 = prev.reduce((sum: number, segment: any) => sum + segment.side1Score, 0);
    const prev2 = prev.reduce((sum: number, segment: any) => sum + segment.side2Score, 0);
    const snapshot = {
      side,
      game: {
        side1Score: game.side1Score,
        side2Score: game.side2Score,
        segmentIndex: game.segmentIndex,
        servingSide: game.servingSide,
        status: game.status,
        winnerTeamId: game.winnerTeamId,
        finishedAt: game.finishedAt ? game.finishedAt.toISOString() : null,
      },
      segments: game.segments.map((segment: any) => ({
        id: segment.id,
        idx: segment.idx,
        side1Score: segment.side1Score,
        side2Score: segment.side2Score,
        finishedAt: segment.finishedAt ? segment.finishedAt.toISOString() : null,
      })),
      match: {
        status: match.status,
        team1Wins: match.team1Wins,
        team2Wins: match.team2Wins,
        winnerTeamId: match.winnerTeamId,
      },
      segmentItemId: game.segments.find((segment: any) => segment.idx === segmentIndex)?.itemId ?? null,
    };
    await this.prisma.$transaction(async (tx) => {
      await tx.teamChaseUndo.create({ data: { gameId: game.id, side, snapshot } });
      const currentSegment = game.segments.find((segment: any) => segment.idx === segmentIndex);
      if (currentSegment) {
        await tx.teamChaseSegment.update({
          where: { id: currentSegment.id },
          data: { side1Score: side1Score - prev1, side2Score: side2Score - prev2, finishedAt: segmentEnd || winSide ? new Date() : undefined },
        });
      }
      await tx.teamChaseGame.update({
        where: { id: game.id },
        data: {
          side1Score, side2Score, servingSide: segmentEnd ? (side1Score > side2Score ? 1 : side2Score > side1Score ? 2 : side) : side,
          segmentIndex: segmentEnd ? segmentIndex + 1 : segmentIndex,
          status: winSide ? 'FINISHED' : 'PLAYING',
          winnerTeamId: winSide ? (winSide === 1 ? match.team1Id : match.team2Id) : null,
          finishedAt: winSide ? new Date() : null,
        },
      });
      if (segmentEnd || winSide) {
        const seg1 = side1Score - prev1;
        const seg2 = side2Score - prev2;
        if (currentSegment?.itemId && seg1 !== seg2) {
          await this.writeSegmentResult(tx, match.id, currentSegment.itemId, seg1, seg2, seg1 > seg2 ? 1 : 2);
        }
      }
      if (segmentEnd) {
        const nextItem = match.teamCompetition.items[segmentIndex + 1];
        const next1 = this.lineupFor(match, nextItem ? nextItem.id : null, match.team1Id);
        const next2 = this.lineupFor(match, nextItem ? nextItem.id : null, match.team2Id);
        await tx.teamChaseSegment.create({
          data: {
            gameId: game.id,
            idx: segmentIndex + 1,
            itemId: nextItem ? nextItem.id : null,
            side1Player1Id: next1 ? next1.player1Id : null,
            side1Player2Id: next1 ? next1.player2Id : null,
            side2Player1Id: next2 ? next2.player1Id : null,
            side2Player2Id: next2 ? next2.player2Id : null,
            startedAt: new Date(),
          },
        });
      }
    });
    if (winSide) await this.finishGame(match, winSide, config);
    return this.state(competitionId, matchId);
  }

  /**
   * 把一棒的比分写回对应子项场次（Match/Game），
   * 后台「团体赛管理」和大屏据此显示 11:8、22:19 这样的每棒结果。
   * 追分赛不使用逐球记分页，这里只保留一条汇总局分。
   */
  private async writeSegmentResult(
    tx: any,
    teamMatchId: string,
    itemId: string,
    side1Score: number,
    side2Score: number,
    winnerSide: Side,
  ) {
    const target = await tx.match.findFirst({
      where: { teamMatchId, teamCompetitionItemId: itemId },
      select: { id: true, startedAt: true },
    });
    if (!target) return;
    await tx.game.deleteMany({ where: { matchId: target.id, gameNo: { gt: 0 } } });
    await tx.game.create({
      data: {
        matchId: target.id,
        gameNo: 1,
        side1Score,
        side2Score,
        winnerSide,
        completedAt: new Date(),
      },
    });
    await tx.match.update({
      where: { id: target.id },
      data: {
        status: MatchStatus.COMPLETED,
        winnerSide,
        startedAt: target.startedAt ?? new Date(),
        finishedAt: new Date(),
      },
    });
  }

  /** 撤销最后一分：恢复加分前的比分、棒次和子项结果。 */
  async undoPoint(competitionId: string, matchId: string, side?: Side) {
    const match = await this.load(competitionId, matchId);
    await this.assertApproved(match);
    const game = match.chaseGames[match.chaseGames.length - 1];
    if (!game || game.status !== 'PLAYING') throw new BadRequestException('本局已结束，不能减分');
    const row = await this.prisma.teamChaseUndo.findFirst({
      where: { gameId: game.id },
      orderBy: { createdAt: 'desc' },
    });
    if (!row) throw new BadRequestException('没有可撤销的得分');
    if (side && row.side !== side) throw new BadRequestException('最后一分不是该方得分，不能减分');
    const snap = row.snapshot as any;
    const currentSegment = game.segments.find((segment: any) => segment.idx === snap.game.segmentIndex);
    const segmentWasCompleted = Boolean(currentSegment?.finishedAt) || game.segmentIndex > snap.game.segmentIndex;

    await this.prisma.$transaction(async (tx) => {
      await tx.teamChaseSegment.deleteMany({
        where: { gameId: game.id, idx: { gt: snap.game.segmentIndex } },
      });
      for (const segment of snap.segments ?? []) {
        await tx.teamChaseSegment.update({
          where: { id: segment.id },
          data: {
            side1Score: segment.side1Score,
            side2Score: segment.side2Score,
            finishedAt: segment.finishedAt ? new Date(segment.finishedAt) : null,
          },
        });
      }
      await tx.teamChaseGame.update({
        where: { id: game.id },
        data: {
          side1Score: snap.game.side1Score,
          side2Score: snap.game.side2Score,
          segmentIndex: snap.game.segmentIndex,
          servingSide: snap.game.servingSide,
          status: snap.game.status,
          winnerTeamId: snap.game.winnerTeamId,
          finishedAt: snap.game.finishedAt ? new Date(snap.game.finishedAt) : null,
        },
      });
      await tx.teamMatch.update({
        where: { id: match.id },
        data: {
          status: snap.match.status as any,
          team1Wins: snap.match.team1Wins,
          team2Wins: snap.match.team2Wins,
          winnerTeamId: snap.match.winnerTeamId,
        },
      });
      if (segmentWasCompleted && snap.segmentItemId) {
        const child = await tx.match.findFirst({
          where: { teamMatchId: match.id, teamCompetitionItemId: snap.segmentItemId },
          select: { id: true },
        });
        if (child) {
          await tx.game.deleteMany({ where: { matchId: child.id } });
          await tx.match.update({
            where: { id: child.id },
            data: { status: MatchStatus.PENDING, winnerSide: null, finishedAt: null },
          });
        }
      }
      await tx.teamChaseUndo.delete({ where: { id: row.id } });
    });
    return this.state(competitionId, matchId);
  }

  private async finishGame(match: any, winSide: Side, config: ChaseConfig) {
    const team1Wins = match.team1Wins + (winSide === 1 ? 1 : 0);
    const team2Wins = match.team2Wins + (winSide === 2 ? 1 : 0);
    const winnerTeamId = winSide === 1 ? match.team1Id : match.team2Id;
    if (team1Wins >= config.gamesToWin || team2Wins >= config.gamesToWin) {
      await this.prisma.teamMatch.update({
        where: { id: match.id },
        data: { team1Wins, team2Wins, status: MatchStatus.COMPLETED, winnerTeamId },
      });
      if (winnerTeamId) await this.teamCompetitions.advanceChaseWinner(match.id, winnerTeamId);
      return;
    }
    await this.prisma.teamMatch.update({ where: { id: match.id }, data: { team1Wins, team2Wins } });
  }

  /** 赛前阵容：队伍名单 + 项目 + 已设置的阵容。 */
  async rosters(matchId: string) {
    const match = await this.prisma.teamMatch.findUnique({
      where: { id: matchId },
      include: {
        team1: { include: { members: { include: { player: true } } } },
        team2: { include: { members: { include: { player: true } } } },
        teamCompetition: { include: { items: { orderBy: { sortOrder: 'asc' } } } },
        lineups: true,
      },
    });
    if (!match) throw new NotFoundException('团体赛对阵不存在');
    const teamView = (team: any) =>
      team
        ? {
            id: team.id,
            name: team.name,
            members: team.members.map((member: any) => ({
              id: member.player.id,
              name: member.player.name,
              gender: member.player.gender,
              affiliation: member.player.affiliation,
            })),
          }
        : null;
    return {
      matchId: match.id,
      competitionId: match.teamCompetitionId,
      items: match.teamCompetition.items.map((item: any) => ({ id: item.id, eventType: item.eventType, sortOrder: item.sortOrder })),
      team1: teamView(match.team1),
      team2: teamView(match.team2),
      lineups: match.lineups.map((lineup: any) => ({
        itemId: lineup.teamCompetitionItemId,
        teamId: lineup.teamId,
        player1Id: lineup.player1Id,
        player2Id: lineup.player2Id,
      })),
    };
  }

  /** 赛前保存阵容：每个项目每队一条。 */
  async saveLineups(
    matchId: string,
    list: Array<{ itemId: string; teamId: string; player1Id?: string | null; player2Id?: string | null }>,
  ) {
    const match = await this.prisma.teamMatch.findUnique({
      where: { id: matchId },
      include: {
        team1: { include: { members: true } },
        team2: { include: { members: true } },
        teamCompetition: { include: { items: true } },
      },
    });
    if (!match) throw new NotFoundException('团体赛对阵不存在');
    if (!Array.isArray(list)) throw new BadRequestException('阵容格式不正确');
    const items = new Map(match.teamCompetition.items.map((item) => [item.id, item]));
    const squads = new Map<string, Set<string>>([
      [match.team1Id ?? '', new Set((match.team1?.members ?? []).map((member) => member.playerId))],
      [match.team2Id ?? '', new Set((match.team2?.members ?? []).map((member) => member.playerId))],
    ]);
    await this.prisma.$transaction(async (tx) => {
      for (const row of list) {
        if (!items.has(row.itemId)) throw new BadRequestException('项目不属于本场比赛');
        const squad = squads.get(row.teamId);
        if (!squad) throw new BadRequestException('队伍不在本场对阵中');
        const picks = [row.player1Id, row.player2Id].filter((value): value is string => Boolean(value));
        for (const pick of picks) {
          if (!squad.has(pick)) throw new BadRequestException('队员不在该队名单中');
        }
        const item = items.get(row.itemId)!;
        const isDouble = item.eventType === 'MENS_DOUBLES' || item.eventType === 'WOMENS_DOUBLES' || item.eventType === 'MIXED_DOUBLES';
        if (!row.player1Id) throw new BadRequestException('请选择上场队员');
        if (isDouble && !row.player2Id) throw new BadRequestException('双打项目需要选择两名队员');
        const player2Id = isDouble ? row.player2Id ?? null : null;
        await tx.teamLineup.upsert({
          where: {
            teamMatchId_teamCompetitionItemId_teamId: {
              teamMatchId: matchId,
              teamCompetitionItemId: row.itemId,
              teamId: row.teamId,
            },
          },
          create: { teamMatchId: matchId, teamCompetitionItemId: row.itemId, teamId: row.teamId, player1Id: row.player1Id, player2Id },
          update: { player1Id: row.player1Id, player2Id },
        });
      }
    });
    return this.rosters(matchId);
  }
  async setLineup(competitionId: string, matchId: string, dto: { gameNo: number; idx: number; teamId: string; player1Id?: string | null; player2Id?: string | null }) {
    const match = await this.load(competitionId, matchId);
    const game = match.chaseGames.find((item: any) => item.gameNo === dto.gameNo);
    if (!game) throw new NotFoundException('该局不存在');
    if (dto.teamId !== match.team1Id && dto.teamId !== match.team2Id) throw new BadRequestException('该队不在本场对阵中');
    const segment = game.segments.find((item: any) => item.idx === dto.idx);
    if (!segment) throw new BadRequestException('该项目还没开始');
    const isTeam1 = dto.teamId === match.team1Id;
    await this.prisma.teamChaseSegment.update({
      where: { id: segment.id },
      data: isTeam1
        ? { side1Player1Id: dto.player1Id ?? null, side1Player2Id: dto.player2Id ?? null }
        : { side2Player1Id: dto.player1Id ?? null, side2Player2Id: dto.player2Id ?? null },
    });
    return this.state(competitionId, matchId);
  }
}
