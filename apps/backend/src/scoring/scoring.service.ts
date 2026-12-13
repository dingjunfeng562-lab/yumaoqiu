import { AuthActor } from '../auth/admin-scope';
import { hasPermission } from '../auth/permissions';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  Format,
  Gender,
  MatchEventType,
  MatchStatus,
  Prisma,
  Role,
  ScoreSheetStatus,
  ScoringMode,
  ScoringRule,
  SecondStageStatus,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { TeamCompetitionsService } from '../team-competitions/team-competitions.service';
import { TeamChaseService } from '../team-chase/team-chase.service';
import { ScoringGateway } from './scoring.gateway';
import { isSecondStageFormalRoundNo, secondStageRankingLimit } from '../common/second-stage-bracket';
import { placeGroupQualifiers } from '../common/knockout-skeleton';
import { SecondStageProgressService } from '../common/second-stage-progress.service';
import { randomBytes } from 'node:crypto';
import { MatchScoreSheetService } from './match-score-sheet.service';
import type {
  MatchSignatureInput,
  ScoreSheetEndType,
  ScoreSheetRequestMeta,
  ScoreSheetSide,
  ScoreSheetSigning,
  ScoreSheetSnapshot,
} from './score-sheet.types';
import { groupCodeSortValue } from '../common/group-code';

type AuthUser = AuthActor;
type RefereeEvent = Omit<Prisma.MatchEventUncheckedCreateInput, 'matchId'>;

type PlayerIndex = 1 | 2;
/**
 * 发球区。始终以「该名选手面向球网时的左右手边」为准：
 * 'right' = 本方右发球区，'left' = 本方左发球区。
 * 因此发球方与接发方各自看到的左右是镜像的：发球方从右发球区发球时，
 * 接发球员站的是他自己那一侧的右发球区（两个「右」互为对角）。
 */
type CourtSide = 'left' | 'right';
/**
 * 发球信息的来源。新一局开始时系统会按规则自动带出一个默认值，
 * 裁判核对或手动改过之后才算正式确认。
 */
type ServeSource = 'system' | 'referee';

type ServingState = {
  gameNo: number;
  servingSide: 1 | 2 | null;
  serverPlayerIndex: PlayerIndex | null;
  serverCourtSide: CourtSide | null;
  receivingSide: 1 | 2 | null;
  receiverPlayerIndex: PlayerIndex | null;
  receiverCourtSide: CourtSide | null;
  side1Positions: Record<CourtSide, PlayerIndex | null>;
  side2Positions: Record<CourtSide, PlayerIndex | null>;
  source?: ServeSource;
};

type CourtDisplayState = {
  side1CourtSide: CourtSide;
  side2CourtSide: CourtSide;
  swapCount: number;
};

type StartMatchOptions = {
  servingSide: 1 | 2;
  serverPlayerIndex: PlayerIndex;
  receiverPlayerIndex: PlayerIndex;
  /** A 方开赛时站哪半场；不传按左半场。 */
  side1CourtSide?: 'left' | 'right';
};

type SetGameServeOptions = {
  gameNo: number;
  serverPlayerIndex: PlayerIndex;
  receiverPlayerIndex: PlayerIndex;
};

type MatchPauseState = {
  paused: boolean;
  pausedAt: Date | null;
  pauseStartedAt: Date | null;
  pausedDurationMs: number;
  pauseKind: 'manual' | null;
  pauseReason: string | null;
};

type WarmupState = {
  startedAt: Date;
  seconds: number;
};

type SecondStageEntrant = {
  id: string | null;
  name: string | null;
};

/**
 * 场次一方的展示信息。裁判员对局管理需要一次性把整届赛事的对阵双方都解析出来，
 * 复用记分模块对报名/团体出场位（lineup:）的解析逻辑，避免两套实现漂移。
 */
export type MatchSideView = {
  id: string;
  name: string;
  teamName: string | null;
  affiliation: string | null;
  players: Array<{
    id: string;
    index: number;
    name: string;
    affiliation: string | null;
    gender: Gender | null;
  }>;
};

export type MatchScoringInput = {
  round?: string | null;
  roundNo?: number | null;
  matchNo?: number | null;
  event?: {
    scoringRule: ScoringRule;
    scoringMode: ScoringMode;
    customGamePoint: number | null;
    customGameCap: number | null;
    customGamesToWin: number | null;
    stageScoringRules?: Prisma.JsonValue | null;
  } | null;
  teamMatch?: { teamCompetition: {
    scoringRule: ScoringRule; scoringMode: ScoringMode;
    customGamePoint: number | null; customGameCap: number | null; customGamesToWin: number | null;
  } } | null;
};

export type MatchScoringConfig = {
  scoringRule: ScoringRule;
  scoringMode: ScoringMode;
  customGamePoint: number | null;
  customGameCap: number | null;
  customGamesToWin: number | null;
  appliedStage: string | null;
};

const PLAYABLE_MATCH_INCLUDE = {
  event: true,
  teamCompetitionItem: true,
  teamMatch: { include: { teamCompetition: true } },
} as const satisfies Prisma.MatchInclude;

type PlayableMatch = Prisma.MatchGetPayload<{ include: typeof PLAYABLE_MATCH_INCLUDE }>;

const EVENT_TYPE_LABELS: Record<string, string> = {
  MENS_SINGLES: '男子单打',
  WOMENS_SINGLES: '女子单打',
  MENS_DOUBLES: '男子双打',
  WOMENS_DOUBLES: '女子双打',
  MIXED_DOUBLES: '混合双打',
};

const SIDE_REQUIRED_EVENT_TYPES = new Set<MatchEventType>([
  MatchEventType.TIMEOUT,
  MatchEventType.MEDICAL_TIMEOUT,
  MatchEventType.WARNING,
  MatchEventType.YELLOW_CARD,
]);

const MATCH_PAUSE_NOTE_PREFIX = 'MATCH_PAUSE:';
// 赛前练球记在 TIMEOUT 事件上（WARMUP:START:<秒> / WARMUP:END），暂停计算不认这个前缀，不影响比赛计时。
const WARMUP_NOTE_PREFIX = 'WARMUP:';
const FAULT_NOTE_PREFIX = 'BADMINTON_FAULT:';
const CARD_NOTE_PREFIX = 'BADMINTON_CARD:';
const COURT_SWAP_NOTE_PREFIX = 'COURT_SWAP:';
// 自定义分数的比赛每局结束不自动换边，新一局开始前由裁判选择：选「换边」记一条 COURT_SWAP，
// 选「不换边」记这一条。两种都记在新一局上，撤销回上一局时随该局的系统事件一起删掉。
const COURT_KEEP_NOTE_PREFIX = 'COURT_KEEP:';
const RETIRE_NOTE_PREFIX = 'RETIRE:';
const BLACK_CARD_NOTE_PREFIX = 'BLACK_CARD:';
const SERVING_STATE_NOTE_PREFIX = 'RS:';
const REFEREE_CLAIM_DURATION_MS = 3 * 60 * 60 * 1000;

@Injectable()
export class ScoringService {
  constructor(
    private prisma: PrismaService,
    private teamCompetitionsService: TeamCompetitionsService,
    private gateway: ScoringGateway,
    private secondStageProgress: SecondStageProgressService,
    // 比赛结束签字（电子比分单）。可选注入，只为让直接 new 本服务的单测不用改。
    @Optional() private scoreSheets?: MatchScoreSheetService,
    @Optional() private teamChase?: TeamChaseService,
  ) {}

  async listRefereeMatches(user: AuthUser) {
    this.requireReferee(user);
    const authorized = { isArchived: false, refereeGrants: { some: { userId: user.id } } };
    return this.listMatchSummaries({
      refereeId: user.id,
      AND: [this.refereeLineupFilter()],
      OR: [
        { event: { tournament: authorized } },
        { teamMatch: { teamCompetition: { tournament: authorized } } },
      ],
    });
  }

  async getRefereeAccessCode(tournamentId: string) {
    const tournament = await this.prisma.tournament.findFirst({
      where: { id: tournamentId, isArchived: false }, select: { id: true },
    });
    if (!tournament) throw new NotFoundException('赛事不存在或已归档');
    await this.prisma.refereeTournamentAccessCode.createMany({
      data: [{ tournamentId, token: randomBytes(32).toString('hex') }], skipDuplicates: true,
    });
    const code = await this.prisma.refereeTournamentAccessCode.findUniqueOrThrow({ where: { tournamentId } });
    return { path: `/referee/authorize/${code.token}` };
  }

  async authorizeTournament(accessCode: string, user: AuthUser) {
    this.requireReferee(user);
    const code = await this.prisma.refereeTournamentAccessCode.findUnique({
      where: { token: accessCode },
      include: { tournament: { select: { id: true, name: true, isArchived: true } } },
    });
    if (!code || code.tournament.isArchived) throw new NotFoundException('赛事二维码无效或赛事已归档，请重新扫码');
    await this.prisma.refereeTournamentGrant.createMany({
      data: [{ tournamentId: code.tournamentId, userId: user.id }], skipDuplicates: true,
    });
    return { tournamentId: code.tournamentId, name: code.tournament.name };
  }

  async listAuthorizedTournaments(user: AuthUser) {
    this.requireReferee(user);
    const grants = await this.prisma.refereeTournamentGrant.findMany({
      where: { userId: user.id, tournament: { isArchived: false } },
      orderBy: { grantedAt: 'desc' },
      select: {
        grantedAt: true,
        tournament: { select: { id: true, name: true, _count: { select: { venues: { where: { isActive: true } } } } } },
      },
    });
    return grants.map(({ tournament, grantedAt }) => ({ id: tournament.id, name: tournament.name, courtCount: tournament._count.venues, grantedAt }));
  }

  private async requireTournamentAuthorization(tournamentId: string, user: AuthUser) {
    this.requireReferee(user);
    const grant = await this.prisma.refereeTournamentGrant.findUnique({
      where: { tournamentId_userId: { tournamentId, userId: user.id } },
      select: { tournament: { select: { isArchived: true } } },
    });
    if (!grant) throw new ForbiddenException('尚未获得该赛事授权，请先扫描该赛事二维码');
    if (grant.tournament.isArchived) throw new NotFoundException('赛事已归档');
  }

  async listAssignableReferees(actor?: AuthActor) {
    const users = await this.prisma.user.findMany({
      where: { role: Role.REFEREE, status: 'ACTIVE', ...(actor && actor.role !== Role.ROOT ? { managerId: actor.id } : {}) },
      select: { id: true, username: true, role: true, _count: { select: { matches: true } } },
      orderBy: { username: 'asc' },
    });
    return users.map(({ _count, ...user }) => ({ ...user, refereedMatchesCount: _count.matches }));
  }

  private requireReferee(user: AuthUser) {
    // 通用角色守卫也放行超级管理员，但扫码执裁只允许裁判账号。
    if (!hasPermission(user, 'REFEREE')) {
      throw new ForbiddenException('请使用裁判账号扫码进入赛事');
    }
  }

  private tournamentMatchFilter(tournamentId: string): Prisma.MatchWhereInput {
    return {
      AND: [this.refereeLineupFilter()],
      OR: [
        { event: { tournamentId, tournament: { isArchived: false } } },
        { teamMatch: { teamCompetition: { tournamentId, tournament: { isArchived: false } } } },
      ],
    };
  }

  private refereeLineupFilter(): Prisma.MatchWhereInput {
    // 团体赛只要排出场地就应出现在裁判端：名单未填/未锁定时以「待填报」呈现，
    // 真正开赛（进入记分）时再由 ensureMatchAccess 校验名单是否齐备。
    return { OR: [
      { teamMatchId: null },
      { teamMatchId: { not: null }, status: { not: MatchStatus.CANCELLED } },
    ] };
  }

  /**
   * 裁判场地范围：管理员不受限。
   * 赛事里一条分配都没有时视为“未启用”，仍然放行（避免老赛事被锁死）。
   */
  private async refereeVenueScope(tournamentId: string, user: AuthUser): Promise<Set<string> | null> {
    if (hasPermission(user, 'SCORING')) return null;
    // 赛事开关：开启时扫码授权即可执裁全部场地；关闭时只能看分配给他的场地（没分配=什么都看不到）。
    const tournament = await this.prisma.tournament.findUnique({
      where: { id: tournamentId },
      select: { refereeScanAllCourts: true },
    });
    if (!tournament) return null;
    if (tournament.refereeScanAllCourts) return null;
    const mine = await this.prisma.refereeCourtAssignment.findMany({
      where: { userId: user.id, venue: { tournamentId } },
      select: { venueId: true },
    });
    return new Set(mine.map((row) => row.venueId));
  }

  /** 管理端：某赛事下各裁判被分配的场地。 */
  async getRefereeCourtAssignments(tournamentId: string, actor?: AuthActor) {
    const [venues, grants, rows] = await Promise.all([
      this.prisma.venue.findMany({
        where: { tournamentId, isActive: true },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
        select: { id: true, name: true },
      }),
      // 只列「已扫码授权本赛事」的裁判账号
      this.prisma.refereeTournamentGrant.findMany({
        where: { tournamentId },
        select: { userId: true, user: { select: { id: true, username: true, role: true } } },
      }),
      this.prisma.refereeCourtAssignment.findMany({ where: { venue: { tournamentId } }, select: { venueId: true, userId: true } }),
    ]);
    // 只要该赛事给这个账号发过裁判授权，就列出来（有的是用管理员账号扫码执裁）。
    const granted = grants
      .filter((grant) => Boolean(grant.user))
      .map((grant) => ({ id: grant.user!.id, username: grant.user!.username }));
    // 该管理员自己名下的裁判员账号也列出来，方便提前分场地
    const managed = actor?.id
      ? await this.prisma.user.findMany({
          where: { role: 'REFEREE', managerId: actor.id },
          select: { id: true, username: true },
        })
      : [];
    // 已经分配过但后来被取消授权的裁判也要留着，方便管理员清空。
    const seen = new Set([...granted, ...managed].map((referee) => referee.id));
    const assignedIds = [...new Set(rows.map((row) => row.userId))].filter((id) => !seen.has(id));
    const extras = assignedIds.length
      ? await this.prisma.user.findMany({ where: { id: { in: assignedIds } }, select: { id: true, username: true } })
      : [];
    const referees = [...granted, ...managed, ...extras]
      .filter((referee, index, list) => list.findIndex((item) => item.id === referee.id) === index)
      .sort((a, b) => (a.username ?? '').localeCompare(b.username ?? '', 'zh-CN'));
    const setting = await this.prisma.tournament.findUnique({ where: { id: tournamentId }, select: { refereeScanAllCourts: true } });
    return {
      scanAllCourts: setting?.refereeScanAllCourts ?? true,
      venues,
      referees: referees.map((referee) => ({
        ...referee,
        venueIds: rows.filter((row) => row.userId === referee.id).map((row) => row.venueId),
      })),
    };
  }

  /** 管理端：切换「扫码授权即可执裁全部场地」。 */
  async setRefereeScanAllCourts(tournamentId: string, value: boolean, actor: AuthActor) {
    await this.prisma.tournament.update({ where: { id: tournamentId }, data: { refereeScanAllCourts: Boolean(value) } });
    return this.getRefereeCourtAssignments(tournamentId, actor);
  }

  /** 管理端：解除某裁判对本赛事的授权（同时清掉他的场地分配）。 */
  async revokeRefereeGrant(tournamentId: string, userId: string, actor: AuthActor) {
    await this.prisma.$transaction(async (tx) => {
      await tx.refereeCourtAssignment.deleteMany({ where: { userId, venue: { tournamentId } } });
      await tx.refereeTournamentGrant.deleteMany({ where: { tournamentId, userId } });
    });
    return this.getRefereeCourtAssignments(tournamentId, actor);
  }

  /** 管理端：保存某裁判的场地范围（覆盖式）。 */
  async setRefereeCourtAssignments(tournamentId: string, userId: string, venueIds: string[], actor?: AuthActor) {
    const venue = await this.prisma.venue.findMany({
      where: { tournamentId, id: { in: venueIds } },
      select: { id: true },
    });
    await this.prisma.$transaction(async (tx) => {
      await tx.refereeCourtAssignment.deleteMany({ where: { userId, venue: { tournamentId } } });
      if (venue.length) {
        await tx.refereeCourtAssignment.createMany({
          data: venue.map((row) => ({ venueId: row.id, userId })),
          skipDuplicates: true,
        });
      }
    });
    return this.getRefereeCourtAssignments(tournamentId);
  }

  async listTournamentCourts(tournamentId: string, user: AuthUser) {
    await this.requireTournamentAuthorization(tournamentId, user);
    const tournament = await this.prisma.tournament.findFirst({
      where: { id: tournamentId, isArchived: false },
      select: { id: true, name: true, edition: true },
    });
    if (!tournament) throw new NotFoundException('赛事不存在或已归档');
    const scope = await this.refereeVenueScope(tournamentId, user);
    const courts = await this.prisma.venue.findMany({
      where: { tournamentId, isActive: true, ...(scope ? { id: { in: [...scope] } } : {}) },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      select: {
        id: true,
        name: true,
        sortOrder: true,
        _count: { select: { matches: { where: this.tournamentMatchFilter(tournamentId) } } },
      },
    });
    const unscheduledCount = await this.prisma.match.count({
      where: { ...this.tournamentMatchFilter(tournamentId), venueId: null },
    });
    // 团体赛在锁定出场名单前会被 tournamentMatchFilter 过滤掉，看不到“为什么是 0 场”。
    // 单独统计待锁定名单的场次数，让裁判端能提示真正的原因。
    const lineupPendingCount = await this.prisma.match.count({
      where: {
        AND: [
          { teamMatchId: { not: null } },
          { status: { not: MatchStatus.CANCELLED } },
          { lineupLocked: false },
          { teamMatch: { teamCompetition: { tournamentId, tournament: { isArchived: false } } } },
        ],
      },
    });
    return {
      tournament,
      restricted: Boolean(scope),
      courts: courts.sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name, 'zh-CN', { numeric: true }))
        .map((court, index) => ({ id: court.id, name: court.name, courtNumber: index + 1, matchCount: court._count.matches })),
      unscheduledCount,
      lineupPendingCount,
    };
  }

  private async requireTournamentCourt(tournamentId: string, venueId: string, user: AuthUser) {
    await this.requireTournamentAuthorization(tournamentId, user);
    const scope = await this.refereeVenueScope(tournamentId, user);
    if (scope && !scope.has(venueId)) {
      throw new ForbiddenException('该场地未分配给你，请联系管理员调整裁判场地分配');
    }
    const court = await this.prisma.venue.findFirst({
      where: { id: venueId, tournamentId, isActive: true, tournament: { isArchived: false } },
      select: { id: true, name: true },
    });
    if (!court) throw new NotFoundException('场地不存在、已停用或不属于该赛事');
    return court;
  }

  async listCourtMatches(tournamentId: string, venueId: string, user: AuthUser) {
    const court = await this.requireTournamentCourt(tournamentId, venueId, user);
    const where = { ...this.tournamentMatchFilter(tournamentId), venueId };
    // 团体赛按“对阵”聚合成一张卡：裁判先看到团体名称，点进去再看所有子项。
    const [matches, teamRows] = await Promise.all([
      this.listMatchSummaries({ ...where, teamMatchId: null }),
      this.prisma.match.findMany({
        where: { ...where, teamMatchId: { not: null } },
        include: {
          teamCompetitionItem: { select: { id: true, eventType: true, sortOrder: true } },
          referee: { select: { id: true, username: true } },
          games: { select: { side1Score: true, side2Score: true, winnerSide: true } },
          teamMatch: {
            include: {
              team1: { select: { id: true, name: true } },
              team2: { select: { id: true, name: true } },
              teamCompetition: { select: { format: true } },
            },
          },
        },
        orderBy: [{ scheduledAt: 'asc' }, { matchNo: 'asc' }],
      }),
    ]);
    return { court, matches, encounters: this.buildEncounterCards(teamRows) };
  }

  /** 把同一对阵的子项场次聚合成裁判端的一张小卡。 */
  private buildEncounterCards(rows: any[]) {
    const groups = new Map<string, any[]>();
    for (const row of rows) {
      if (!row.teamMatchId) continue;
      const list = groups.get(row.teamMatchId) ?? [];
      list.push(row);
      groups.set(row.teamMatchId, list);
    }
    return [...groups.entries()].map(([teamMatchId, list]) => {
      const first = list[0];
      const items = list
        .slice()
        .sort((a, b) => (a.teamCompetitionItem?.sortOrder ?? 0) - (b.teamCompetitionItem?.sortOrder ?? 0))
        .map((row) => {
          const played = row.games.find((game: any) => game.winnerSide);
          return {
            matchId: row.id,
            eventType: row.teamCompetitionItem?.eventType ?? null,
            eventTypeLabel: row.teamCompetitionItem ? EVENT_TYPE_LABELS[row.teamCompetitionItem.eventType] ?? '团体项目' : '团体项目',
            sortOrder: row.teamCompetitionItem?.sortOrder ?? 0,
            status: row.status,
            lineupLocked: row.lineupLocked,
            lineupPending: !row.lineupLocked,
            scheduledAt: row.scheduledAt,
            referee: row.referee,
            score: played ? `${played.side1Score} : ${played.side2Score}` : row.status === 'LIVE' && row.games.length
              ? `${row.games[row.games.length - 1].side1Score} : ${row.games[row.games.length - 1].side2Score}`
              : null,
          };
        });
      const statusRank = { LIVE: 0, PENDING: 1, COMPLETED: 2, CANCELLED: 3 } as Record<string, number>;
      const status = items.map((item) => item.status).sort((a, b) => (statusRank[a] ?? 9) - (statusRank[b] ?? 9))[0] ?? 'PENDING';
      return {
        teamMatchId,
        round: first.round,
        roundNo: first.roundNo,
        matchNo: first.matchNo,
        team1: first.teamMatch?.team1 ?? null,
        team2: first.teamMatch?.team2 ?? null,
        chase: first.teamMatch?.teamCompetition?.format === 'CHASE',
        status,
        lineupPending: items.some((item) => item.lineupPending),
        scheduledAt: items.map((item) => item.scheduledAt).filter(Boolean).sort()[0] ?? null,
        referee: items.map((item) => item.referee).find(Boolean) ?? null,
        items,
      };
    });
  }

  /** 裁判端单个团体对阵详情：所有子项 + 双方队伍。 */
  async getRefereeEncounter(teamMatchId: string, user: AuthUser) {
    const encounter = await this.prisma.teamMatch.findUnique({
      where: { id: teamMatchId },
      include: {
        team1: { select: { id: true, name: true } },
        team2: { select: { id: true, name: true } },
        teamCompetition: { select: { format: true, tournamentId: true } },
        matches: {
          include: {
            teamCompetitionItem: { select: { id: true, eventType: true, sortOrder: true } },
            referee: { select: { id: true, username: true } },
            games: { select: { side1Score: true, side2Score: true, winnerSide: true } },
          },
          orderBy: { matchNo: 'asc' },
        },
      },
    });
    if (!encounter) throw new NotFoundException('团体对阵不存在');
    await this.requireTournamentAuthorization(encounter.teamCompetition.tournamentId, user);
    const items = encounter.matches.map((row, index) => {
      const played = row.games.find((game) => game.winnerSide);
      return {
        matchId: row.id,
        eventType: row.teamCompetitionItem?.eventType ?? null,
        eventTypeLabel: row.teamCompetitionItem ? EVENT_TYPE_LABELS[row.teamCompetitionItem.eventType] ?? '团体项目' : '团体项目',
        sortOrder: index + 1,
        status: row.status,
        lineupLocked: row.lineupLocked,
        lineupPending: !row.lineupLocked,
        scheduledAt: row.scheduledAt,
        referee: row.referee,
        score: played ? `${played.side1Score} : ${played.side2Score}` : null,
      };
    });
    return {
      teamMatchId: encounter.id,
      tournamentId: encounter.teamCompetition.tournamentId,
      venueId: encounter.matches.find((row) => row.venueId)?.venueId ?? null,
      round: encounter.round,
      roundNo: encounter.roundNo,
      matchNo: encounter.matchNo,
      team1: encounter.team1,
      team2: encounter.team2,
      chase: encounter.teamCompetition.format === 'CHASE',
      status: encounter.status,
      lineupPending: items.some((item) => item.lineupPending),
      items,
    };
  }

  async claimCourtMatch(tournamentId: string, venueId: string, matchId: string, user: AuthUser) {
    await this.requireTournamentCourt(tournamentId, venueId, user);
    const scope: Prisma.MatchWhereInput = {
      ...this.tournamentMatchFilter(tournamentId),
      id: matchId,
      venueId,
      venue: { isActive: true, tournamentId },
    };
    const match = await this.prisma.match.findFirst({ where: scope });
    if (!match) throw new NotFoundException('该场地没有此比赛，请刷新场次');
    if (match.teamMatchId && !match.lineupLocked) {
      throw new ConflictException('双方出场名单尚未填齐并锁定，暂不能执裁');
    }
    const now = new Date();
    const unfinishedStatuses: MatchStatus[] = [MatchStatus.PENDING, MatchStatus.LIVE];
    const unfinished = unfinishedStatuses.includes(match.status);
    if (match.refereeId && unfinished && match.refereeClaimExpiresAt && match.refereeClaimExpiresAt <= now) {
      throw new ConflictException('本场执裁已超时，请刷新场次后重新接手');
    }
    const expiresAt = new Date(now.getTime() + REFEREE_CLAIM_DURATION_MS);
    if (match.refereeId === user.id) {
      if (unfinished && !match.refereeClaimExpiresAt) {
        // 裁判实际进入场次时才启动预指派场次的计时。
        const result = await this.prisma.match.updateMany({
          where: { ...scope, refereeId: user.id, refereeClaimExpiresAt: null, status: { in: unfinishedStatuses } },
          data: { refereeClaimExpiresAt: expiresAt },
        });
        if (result.count !== 1) throw new ConflictException('比赛安排已变化或已被接手，请刷新场次');
      }
      return { id: match.id };
    }
    if (match.refereeId) throw new ConflictException('该比赛已由其他裁判执裁，请选择其他比赛');
    if (match.status !== MatchStatus.PENDING) throw new ConflictException('只能接手尚未开始的比赛');
    if (!match.side1Id || !match.side2Id) throw new BadRequestException('对阵尚未确定，暂不能执裁');

    // 用带条件的更新，避免两名裁判同时扫码抢到同一场比赛。
    const result = await this.prisma.match.updateMany({
      where: {
        ...scope,
        refereeId: null,
        status: MatchStatus.PENDING,
        side1Id: { not: null },
        side2Id: { not: null },
      },
      data: { refereeId: user.id, refereeClaimExpiresAt: expiresAt },
    });
    if (result.count !== 1) throw new ConflictException('比赛安排已变化或已被接手，请刷新场次');
    return { id: matchId };
  }

  private async listMatchSummaries(where: Prisma.MatchWhereInput) {
    const matches = await this.prisma.match.findMany({
      where,
      include: {
        referee: { select: { id: true, username: true } },
        event: { include: { tournament: true } },
        teamCompetitionItem: true,
        teamMatch: {
          include: {
            teamCompetition: { include: { tournament: true } },
            team1: { select: { id: true, name: true } },
            team2: { select: { id: true, name: true } },
          },
        },
        venue: true,
        games: { orderBy: { gameNo: 'asc' } },
      },
      orderBy: [{ scheduledAt: 'asc' }, { roundNo: 'asc' }, { matchNo: 'asc' }],
    });

    const orderedMatches = matches.sort((a, b) => this.compareRefereeMatchOrder(a, b));
    return Promise.all(orderedMatches.map(async (match) => ({
      ...await this.hydrateMatchSummary(match),
      referee: match.referee,
    })));
  }

  async getMatchState(matchId: string, user?: AuthUser) {
    if (user) await this.ensureMatchAccess(matchId, user);
    const match = await this.prisma.match.findUnique({
      where: { id: matchId },
      include: {
        event: { include: { tournament: true } },
        teamCompetitionItem: true,
        teamMatch: {
          include: {
            teamCompetition: { include: { tournament: true } },
          },
        },
        venue: true,
        referee: { select: { id: true, username: true, role: true } },
        games: { orderBy: { gameNo: 'asc' } },
        events: { orderBy: { createdAt: 'desc' }, take: 14 },
      },
    });
    if (!match) throw new NotFoundException('场次不存在');

    const sideMap = await this.resolveSideMap([match.side1Id, match.side2Id]);
    const side1 = match.side1Id ? sideMap.get(match.side1Id) ?? null : null;
    const side2 = match.side2Id ? sideMap.get(match.side2Id) ?? null : null;
    const side1View = side1 ? this.registrationView(side1) : null;
    const side2View = side2 ? this.registrationView(side2) : null;
    const side1Games = match.games.filter((game) => game.winnerSide === 1).length;
    const side2Games = match.games.filter((game) => game.winnerSide === 2).length;
    const eventType = match.event?.type ?? match.teamCompetitionItem?.eventType ?? 'TEAM_COMPETITION';
    // 按比赛阶段解析实际生效规则，裁判端与大屏直接显示该场规则
    const effectiveScoring = this.resolveMatchScoring(match);
    const scoringRule = effectiveScoring.scoringRule;
    const scoringMode = effectiveScoring.scoringMode;
    const customGamePoint = effectiveScoring.customGamePoint;
    const customGameCap = effectiveScoring.customGameCap;
    const customGamesToWin = effectiveScoring.customGamesToWin;
    const tournament = match.event?.tournament ?? match.teamMatch?.teamCompetition.tournament;
    const servingEvents = await this.prisma.matchEvent.findMany({
      where: {
        matchId,
        type: { in: [MatchEventType.SERVE_CHANGE, MatchEventType.POINT] },
      },
      orderBy: { createdAt: 'asc' },
    });
    const courtEvents = await this.prisma.matchEvent.findMany({
      where: {
        matchId,
        type: MatchEventType.SERVE_CHANGE,
        OR: [
          { note: { startsWith: COURT_SWAP_NOTE_PREFIX } },
          { note: { startsWith: COURT_KEEP_NOTE_PREFIX } },
        ],
      },
      orderBy: { createdAt: 'asc' },
    });
    const pauseEvents = await this.prisma.matchEvent.findMany({
      where: { matchId, type: MatchEventType.TIMEOUT },
      orderBy: { createdAt: 'asc' },
    });
    const pauseState = this.computePauseState(pauseEvents, match.finishedAt);
    const currentGame = match.games.find((game) => !game.winnerSide) ?? match.games.at(-1) ?? null;
    const customScoring = this.isCustomScoring(effectiveScoring);
    const courtDisplayState = this.computeCourtDisplayState(courtEvents, currentGame?.gameNo ?? 1, !customScoring);
    // 自定义分数：上一局刚结束、新一局还没开打，且裁判还没选过换不换边，就请裁判选择。
    // 最后一局结束时比赛已决出胜方（winnerSide 有值），不会再问。
    const courtSwapPrompt = customScoring
      && match.status === MatchStatus.LIVE
      && match.winnerSide === null
      && currentGame
      && currentGame.gameNo > 1
      && !currentGame.winnerSide
      && currentGame.side1Score === 0
      && currentGame.side2Score === 0
      && !courtEvents.some((event) =>
        this.decodeCourtSwapNote(event.note) === currentGame.gameNo
        || this.decodeCourtKeepNote(event.note) === currentGame.gameNo)
      ? { gameNo: currentGame.gameNo }
      : null;
    const servingState = this.buildServingState(
      match.games,
      servingEvents,
      currentGame?.gameNo ?? 1,
      this.sidePlayerCount(side1View),
      this.sidePlayerCount(side2View),
    );
    // 裁判端某一方的「-1」只能撤掉这一方刚得的那一分，所以要告诉前端最近一分是谁得的。
    const lastPoint = [...servingEvents].reverse().find(
      (event) => event.type === MatchEventType.POINT && !event.undoneAt,
    );
    const warmup = match.status === MatchStatus.PENDING
      ? this.computeWarmupState(pauseEvents, match.startedAt)
      : null;
    // 练球已经练过（不论自然结束还是裁判手动结束），之后就不该再被要求重新练球。
    const warmupDone = match.status === MatchStatus.PENDING
      && !warmup
      && pauseEvents.some((event) => event.note?.startsWith(`${WARMUP_NOTE_PREFIX}START`));

    const baseState: any = {
      id: match.id,
      status: match.status,
      winnerSide: match.winnerSide,
      pendingFinish: match.status === MatchStatus.LIVE && match.winnerSide !== null,
      forfeitedSide: match.forfeitedSide,
      forfeitReason: match.forfeitReason,
      round: match.round,
      roundNo: match.roundNo,
      matchNo: match.matchNo,
      event: {
        id: match.event?.id ?? match.teamCompetitionItem?.id ?? match.id,
        type: eventType,
        typeLabel: EVENT_TYPE_LABELS[eventType] ?? '团体赛',
        scoringRule,
        scoringMode,
        customGamePoint,
        customGameCap,
        customGamesToWin,
        appliedStage: effectiveScoring.appliedStage,
        tournament: tournament
          ? {
              id: tournament.id,
              name: tournament.name,
              edition: tournament.edition,
            }
          : null,
      },
      referee: match.referee,
      refereeClaimExpiresAt: match.refereeClaimExpiresAt,
      /** 赛事审核状态：未通过超级管理员审核时前端提示并禁止记分。 */
      tournamentApprovalStatus: tournament
        ? (await this.prisma.tournament.findUnique({ where: { id: tournament.id }, select: { approvalStatus: true } }))?.approvalStatus ?? null
        : null,
      // 追分赛：局是 11 分一段，累计到 55；裁判端顶部要显示累计分。
      teamCompetitionFormat: match.teamMatch?.teamCompetition.format ?? null,
      teamMatchId: match.teamMatchId ?? null,
      chaseTarget: this.chaseTargetOf(match.teamMatch?.teamCompetition),
      // 团体赛的「累计分」是这个对阵里所有棒分数的总和；单项赛就是本场。
      cumulative: match.teamMatchId
        ? await this.cumulativeForEncounter(match.teamMatchId)
        : {
            side1: match.games.reduce((sum, game) => sum + (game.side1Score ?? 0), 0),
            side2: match.games.reduce((sum, game) => sum + (game.side2Score ?? 0), 0),
          },
      venue: match.venue ? { id: match.venue.id, name: match.venue.name } : null,
      scheduledAt: match.scheduledAt,
      durationMinutes: match.durationMinutes,
      startedAt: match.startedAt,
      finishedAt: match.finishedAt,
      matchPaused: pauseState.paused,
      pausedAt: pauseState.pausedAt,
      pauseKind: pauseState.pauseKind,
      pauseReason: pauseState.pauseReason,
      actualDurationSeconds: this.computeActualDurationSeconds(match.startedAt, match.finishedAt, match.status, pauseState),
      side1: side1View,
      side2: side2View,
      courtDisplayState,
      /** false 时每局结束不自动换边（自定义分数）。 */
      autoCourtChange: !customScoring,
      courtSwapPrompt,
      side1Games,
      side2Games,
      games: match.games,
      currentGame,
      servingState,
      lastPointSide: this.validSide(lastPoint?.side),
      warmup,
      warmupDone,
      events: match.events,
      /** 赛事开启了「比赛结束需签字」：裁判端结束比赛前先让胜方、裁判签字。 */
      signatureRequired: Boolean(tournament?.requireMatchSignature),
      /** 本场有效电子比分单的签字时间；没签过为 null。只给时间，不给签名图片。 */
      scoreSheetSignedAt: await this.latestScoreSheetSignedAt(match.id, match.status),
      updatedAt: match.updatedAt,
      // 裁判端用它校准手机时钟，暂停和练球倒计时都按服务器时间算。
      serverNow: new Date(),
    };
    return this.withChaseView(baseState, matchId);
  }

  /**
   * 追分赛团体：复用单项赛记分页，把比分/大比分换成「五棒累计到 55、三局两胜」。
   */
  private async withChaseView(state: any, matchId: string) {
    const carrier = await this.prisma.match.findUnique({ where: { id: matchId }, select: { teamMatchId: true } });
    const teamMatchId = carrier?.teamMatchId;
    if (!teamMatchId) return state;
    const tm = await this.prisma.teamMatch.findUnique({
      where: { id: teamMatchId },
      include: {
        team1: true,
        team2: true,
        teamCompetition: { select: { format: true, chaseConfig: true, items: { orderBy: { sortOrder: 'asc' } } } },
        chaseGames: { include: { segments: { orderBy: { idx: 'asc' } } }, orderBy: { gameNo: 'asc' } },
        lineups: { include: { player1: true, player2: true } },
      },
    });
    if (!tm || tm.teamCompetition.format !== 'CHASE') return state;
    const games = tm.chaseGames.map((game: any) => ({
      id: game.id,
      gameNo: game.gameNo,
      side1Score: game.side1Score,
      side2Score: game.side2Score,
      winnerSide: game.winnerTeamId ? (game.winnerTeamId === tm.team1Id ? 1 : 2) : null,
      completedAt: game.finishedAt ?? null,
    }));
    const last: any = tm.chaseGames[tm.chaseGames.length - 1];
    const segmentIndex = last ? last.segmentIndex : 0;
    const itemId = tm.teamCompetition.items[segmentIndex]?.id ?? null;
    const sideViewOf = (teamId: string | null) => {
      if (!teamId) return null;
      const team = teamId === tm.team1Id ? tm.team1 : tm.team2;
      const row = tm.lineups.find((lineup: any) => lineup.teamId === teamId && lineup.teamCompetitionItemId === itemId);
      const players = [row?.player1, row?.player2]
        .filter(Boolean)
        .map((player: any) => ({ id: player.id, name: player.name, affiliation: player.affiliation, gender: player.gender }));
      return {
        name: players.map((player: any) => player.name).join(' / ') || (team as any)?.name || '待定',
        affiliation: (team as any)?.affiliation ?? '',
        teamName: (team as any)?.name ?? null,
        players,
      };
    };
    const servingSide = last?.servingSide ?? null;
    return {
      ...state,
      status: tm.status,
      winnerSide: tm.winnerTeamId ? (tm.winnerTeamId === tm.team1Id ? 1 : 2) : null,
      side1Games: tm.team1Wins,
      side2Games: tm.team2Wins,
      games,
      currentGame: last ?? null,
      side1: sideViewOf(tm.team1Id),
      side2: sideViewOf(tm.team2Id),
      servingState: last
        ? {
            gameNo: last.gameNo,
            servingSide: servingSide ?? 1,
            serverPlayerIndex: 0,
            serverCourtSide: 'right',
            receivingSide: servingSide === 2 ? 1 : 2,
            receiverPlayerIndex: 0,
            // 追分赛的发球方由累计分领先方决定，不需要裁判再核对系统默认值。
            source: 'referee',
          }
        : null,
      teamCompetitionFormat: 'CHASE',
      teamMatchId,
      chaseTarget: this.chaseTargetOf(tm.teamCompetition as any),
      cumulative: {
        side1: tm.chaseGames.reduce((sum: number, g: any) => sum + g.side1Score, 0),
        side2: tm.chaseGames.reduce((sum: number, g: any) => sum + g.side2Score, 0),
      },
      startedAt: (tm.chaseGames[0] as any)?.startedAt ?? state.startedAt,
    };
  }

  /**
   * 批量解析场次双方（报名选手或团体出场位）。供赛事级对局总览复用。
   */
  async resolveSideViews(ids: Array<string | null>): Promise<Map<string, MatchSideView>> {
    const sideMap = await this.resolveSideMap(ids);
    return new Map(
      [...sideMap.entries()].map(([id, registration]) => [
        id,
        this.registrationView(registration),
      ]),
    );
  }

  /** 裁判接手一个场次（不依赖场地参数，供对阵页直接进入记分）。 */
  async claimMatchForReferee(matchId: string, user: AuthUser) {
    await this.assertMatchTournamentApproved(matchId);
    const match = await this.prisma.match.findUnique({
      where: { id: matchId },
      select: {
        id: true,
        refereeId: true,
        event: { select: { tournamentId: true } },
        teamMatch: { select: { teamCompetition: { select: { tournamentId: true } } } },
      },
    });
    if (!match) throw new NotFoundException('场次不存在');
    const tournamentId = match.event?.tournamentId ?? match.teamMatch?.teamCompetition.tournamentId;
    if (!tournamentId) throw new ForbiddenException('该场次未关联赛事');
    await this.requireTournamentAuthorization(tournamentId, user);
    if (match.refereeId && match.refereeId !== user.id) {
      throw new ConflictException('本场已有裁判执裁');
    }
    await this.prisma.match.update({
      where: { id: matchId },
      data: { refereeId: user.id, refereeClaimExpiresAt: new Date(Date.now() + 3 * 60 * 60 * 1000) },
    });
    return this.getMatchState(matchId, user);
  }

  /** 裁判端：某个对阵的可填报信息（两队成员 + 各项目现有名单）。 */
  async getRefereeRoster(teamMatchId: string, user: AuthUser) {
    const tm = await this.prisma.teamMatch.findUnique({
      where: { id: teamMatchId },
      include: {
        team1: { include: { members: { include: { player: true } } } },
        team2: { include: { members: { include: { player: true } } } },
        teamCompetition: {
          select: {
            tournamentId: true,
            format: true,
            maxPlayerAppearances: true,
            items: { orderBy: { sortOrder: 'asc' } },
          },
        },
        matches: {
          include: { teamCompetitionItem: { select: { id: true, eventType: true, sortOrder: true } } },
          orderBy: { matchNo: 'asc' },
        },
        lineups: { include: { player1: true, player2: true } },
      },
    });
    if (!tm) throw new NotFoundException('团体对阵不存在');
    await this.requireTournamentAuthorization(tm.teamCompetition.tournamentId, user);
    const teamView = (team: any) => team && {
      id: team.id,
      name: team.name,
      members: team.members
        .map((member: any) => ({
          id: member.player.id,
          name: member.player.name,
          gender: member.player.gender,
          affiliation: member.player.affiliation,
        }))
        .sort((a: any, b: any) => a.name.localeCompare(b.name, 'zh-CN')),
    };
    return {
      teamMatchId: tm.id,
      tournamentId: tm.teamCompetition.tournamentId,
      format: tm.teamCompetition.format,
      maxPlayerAppearances: tm.teamCompetition.maxPlayerAppearances,
      status: tm.status,
      team1: teamView(tm.team1),
      team2: teamView(tm.team2),
      items: tm.matches.map((row, index) => {
        const side = (teamId: string | null) => {
          if (!teamId) return null;
          const lineup = tm.lineups.find((item) => item.teamId === teamId && item.teamCompetitionItemId === row.teamCompetitionItemId);
          if (!lineup) return null;
          return {
            player1Id: lineup.player1Id,
            player2Id: lineup.player2Id,
            player1Name: lineup.player1?.name ?? null,
            player2Name: lineup.player2?.name ?? null,
          };
        };
        return {
          itemId: row.teamCompetitionItemId,
          matchId: row.id,
          sortOrder: index + 1,
          eventType: row.teamCompetitionItem?.eventType ?? null,
          eventTypeLabel: row.teamCompetitionItem ? EVENT_TYPE_LABELS[row.teamCompetitionItem.eventType] ?? '团体项目' : '团体项目',
          status: row.status,
          lineupLocked: row.lineupLocked,
          startedAt: row.startedAt,
          team1: side(tm.team1Id),
          team2: side(tm.team2Id),
        };
      }),
    };
  }

  /** 裁判端填报某一项名单；只能选该队成员，保存即锁定。 */
  async saveRefereeLineup(
    teamMatchId: string,
    itemId: string,
    dto: { team1Player1Id: string; team1Player2Id?: string | null; team2Player1Id: string; team2Player2Id?: string | null },
    user: AuthUser,
  ) {
    const tm = await this.prisma.teamMatch.findUnique({
      where: { id: teamMatchId },
      select: { teamCompetition: { select: { tournamentId: true } } },
    });
    if (!tm) throw new NotFoundException('团体对阵不存在');
    await this.requireTournamentAuthorization(tm.teamCompetition.tournamentId, user);
    await this.teamCompetitionsService.saveRefereeItemLineup(teamMatchId, itemId, dto, (user as any).username ?? null);
    return this.getRefereeRoster(teamMatchId, user);
  }

  /** 赛事未通过超级管理员审核时，禁止记分（配置、编排、名单不受影响）。 */
  private async assertTournamentApproved(tournamentId?: string | null) {
    if (!tournamentId) throw new ForbiddenException('该场次未关联赛事');
    const tournament = await this.prisma.tournament.findUnique({
      where: { id: tournamentId },
      select: { approvalStatus: true },
    });
    if (!tournament) throw new NotFoundException('赛事不存在');
    if (tournament.approvalStatus !== 'APPROVED') {
      throw new ForbiddenException('赛事尚未通过超级管理员审核，暂不能记分');
    }
  }

  /** 按场次反查所属赛事并校验审核状态。 */
  private async assertMatchTournamentApproved(matchId: string) {
    const row = await this.prisma.match.findUnique({
      where: { id: matchId },
      select: { event: { select: { tournamentId: true } }, teamMatch: { select: { teamCompetition: { select: { tournamentId: true } } } } },
    });
    await this.assertTournamentApproved(row?.event?.tournamentId ?? row?.teamMatch?.teamCompetition?.tournamentId);
  }

  /** 追分赛团体：把载体的子项场次映射回 TeamMatch。 */
  private async chaseRefOf(matchId: string) {
    const row = await this.prisma.match.findUnique({
      where: { id: matchId },
      select: { teamMatchId: true, teamMatch: { select: { teamCompetition: { select: { format: true } } } } },
    });
    if (!row?.teamMatchId || row.teamMatch?.teamCompetition.format !== 'CHASE') return null;
    return { teamMatchId: row.teamMatchId };
  }

  async startMatch(matchId: string, user: AuthUser, options: StartMatchOptions) {
    await this.assertMatchTournamentApproved(matchId);
    await this.ensureMatchAccess(matchId, user);
    const chaseRef = await this.chaseRefOf(matchId);
    if (chaseRef) {
      await this.teamChase!.startByMatch(chaseRef.teamMatchId, 1);
      return this.getMatchState(matchId, user);
    }
    const match = await this.ensurePlayableMatch(matchId);
    if (match.status === MatchStatus.COMPLETED || match.status === MatchStatus.CANCELLED) {
      throw new BadRequestException('已结束的场次不能重新开始');
    }
    if (match.status !== MatchStatus.PENDING) {
      throw new BadRequestException('比赛已开始');
    }
    if (
      ![1, 2].includes(options.servingSide) ||
      ![1, 2].includes(options.serverPlayerIndex) ||
      ![1, 2].includes(options.receiverPlayerIndex)
    ) {
      throw new BadRequestException('请选择首发方、首位发球员和接发球员');
    }

    // 0:0 开局的站位完全由「谁发球、谁接发」决定：发球员站本方右发球区，
    // 接发球员站自己那一侧的右发球区（两人互为对角），搭档各站另一侧。
    // 因此不再单独接收左右站位参数，避免出现「0:0 从左区发球」这类非法初始态。
    const playerCounts = await this.sidePlayerCounts(match);
    const servingState = this.sanitizeServingState(
      {
        ...this.initialServingState(
          1,
          options.servingSide,
          options.serverPlayerIndex,
          null,
          {
            receiverPlayerIndex: options.receiverPlayerIndex,
            forceServerRight: true,
          },
        ),
        source: 'referee',
      },
      playerCounts.side1,
      playerCounts.side2,
    );

    await this.prisma.$transaction(async (tx) => {
      await this.prepareRefereeMutation(tx, matchId, user, { starting: true, expectedUpdatedAt: match.updatedAt });
      await tx.game.upsert({
        where: { matchId_gameNo: { matchId, gameNo: 1 } },
        update: { server: options.servingSide },
        create: { matchId, gameNo: 1, server: options.servingSide },
      });
      await tx.matchEvent.create({
        data: {
          matchId,
          type: MatchEventType.SERVE_CHANGE,
          side: options.servingSide,
          gameNo: 1,
          note: this.encodeServingState(servingState),
        },
      });
      // 开赛时裁判选了 A 方站右半场：用一条换边事件把展示朝向翻过去。
      // 之后每局结束的隐性换边、以及裁判手动「交换场地」都在这个基础上叠加。
      if (options.side1CourtSide === 'right') {
        await tx.matchEvent.create({
          data: {
            matchId,
            type: MatchEventType.SERVE_CHANGE,
            side: options.servingSide,
            gameNo: 1,
            note: this.encodeCourtSwapNote(1),
          },
        });
      }
      await tx.match.update({
        where: { id: matchId },
        data: {
          status: MatchStatus.LIVE,
          startedAt: match.startedAt ?? new Date(),
          finishedAt: null,
        },
      });
      await this.teamCompetitionsService.updateTeamMatchAggregate(tx, matchId);
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });

    return this.getMatchState(matchId, user);
  }

  /**
   * 裁判核对/修改「当前这一局」的发球与接发。
   *
   * 新一局开始时系统会按规则先带一个默认值（source='system'），裁判可以随时点开改；
   * 改完写一条 source='referee' 的发球状态事件，之后每一分都基于它继续轮转。
   * 发球方由上一局胜方决定、不可改，所以裁判只需要选发球员和接发球员，
   * 两人的左右站位随之推导：发球员站本方发球区（该方比分偶数=右区、奇数=左区），
   * 接发球员站他自己那一侧的同名发球区。
   */
  async setGameServe(matchId: string, user: AuthUser, options: SetGameServeOptions) {
    await this.ensureMatchAccess(matchId, user);
    const match = await this.ensurePlayableMatch(matchId);
    if (match.status === MatchStatus.COMPLETED || match.status === MatchStatus.CANCELLED) {
      throw new BadRequestException('场次已结束，不能修改发球设置');
    }
    if (match.status !== MatchStatus.LIVE) {
      throw new BadRequestException('比赛尚未开始，请先确认开始比赛');
    }
    if (match.winnerSide !== null && match.winnerSide !== undefined) {
      throw new BadRequestException('本场已决出胜方，请先确认结束比赛或撤销上一分');
    }

    await this.prisma.$transaction(async (tx) => {
      await this.prepareRefereeMutation(tx, matchId, user, { expectedUpdatedAt: match.updatedAt });
      const games = await tx.game.findMany({ where: { matchId }, orderBy: { gameNo: 'asc' } });
      const currentGame = games.find((game) => !game.winnerSide) ?? games.at(-1);
      if (!currentGame || currentGame.gameNo !== options.gameNo) {
        throw new BadRequestException('只能修改当前这一局的发球设置，请刷新后重试');
      }
      const servingEvents = await tx.matchEvent.findMany({
        where: { matchId, type: { in: [MatchEventType.SERVE_CHANGE, MatchEventType.POINT] } },
        orderBy: { createdAt: 'asc' },
      });
      const playerCounts = await this.sidePlayerCounts(match);
      const side1Count = playerCounts.side1;
      const side2Count = playerCounts.side2;
      const state = this.buildServingState(
        games,
        servingEvents,
        currentGame.gameNo,
        side1Count,
        side2Count,
      );
      const servingSide = state.servingSide;
      if (servingSide !== 1 && servingSide !== 2) {
        throw new BadRequestException('当前局发球方尚未确定，请刷新后重试');
      }
      const receivingSide: 1 | 2 = servingSide === 1 ? 2 : 1;
      if (options.serverPlayerIndex === 2 && (servingSide === 1 ? side1Count : side2Count) < 2) {
        throw new BadRequestException('该方只有一名选手，发球员不能选 2 号位');
      }
      if (options.receiverPlayerIndex === 2 && (receivingSide === 1 ? side1Count : side2Count) < 2) {
        throw new BadRequestException('该方只有一名选手，接发球员不能选 2 号位');
      }

      const score = servingSide === 1 ? currentGame.side1Score : currentGame.side2Score;
      const serverCourtSide: CourtSide = score % 2 === 0 ? 'right' : 'left';
      const serverPositions = this.pairPositions(options.serverPlayerIndex, serverCourtSide);
      const receiverPositions = this.pairPositions(options.receiverPlayerIndex, serverCourtSide);
      const nextState = this.sanitizeServingState(
        {
          gameNo: currentGame.gameNo,
          servingSide,
          serverPlayerIndex: options.serverPlayerIndex,
          serverCourtSide,
          receivingSide,
          receiverPlayerIndex: options.receiverPlayerIndex,
          receiverCourtSide: serverCourtSide,
          side1Positions: servingSide === 1 ? serverPositions : receiverPositions,
          side2Positions: servingSide === 2 ? serverPositions : receiverPositions,
          source: 'referee',
        },
        side1Count,
        side2Count,
      );

      await tx.game.update({ where: { id: currentGame.id }, data: { server: servingSide } });
      await tx.matchEvent.create({
        data: {
          matchId,
          type: MatchEventType.SERVE_CHANGE,
          side: servingSide,
          gameNo: currentGame.gameNo,
          side1Score: currentGame.side1Score,
          side2Score: currentGame.side2Score,
          note: this.encodeServingState(nextState),
        },
      });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });

    return this.getMatchState(matchId, user);
  }

  /**
   * 开赛后、打第一分之前，裁判发现赛前设置选错了（首发方 / 首位发球员 / 接发球员 / A 方半场），在这里更正。
   *
   * 只允许在第 1 局 0:0、整场没有有效得分时改（打过几分的，撤销回 0:0 后也可以改）。
   * 打过第一分以后发球方由得分方决定，开局选错的首发不再影响后面的比赛，所以不开放。
   * 写法与开赛一致：写一条新的发球状态事件覆盖原来的；A 方半场和当前不同时补一条换边事件。
   */
  async resetOpeningSetup(matchId: string, user: AuthUser, options: StartMatchOptions) {
    await this.ensureMatchAccess(matchId, user);
    const match = await this.ensurePlayableMatch(matchId);
    if (match.status === MatchStatus.COMPLETED || match.status === MatchStatus.CANCELLED) {
      throw new BadRequestException('场次已结束，不能修改赛前设置');
    }
    if (match.status !== MatchStatus.LIVE) {
      throw new BadRequestException('比赛尚未开始，请直接在赛前设置里修改');
    }
    if (
      ![1, 2].includes(options.servingSide) ||
      ![1, 2].includes(options.serverPlayerIndex) ||
      ![1, 2].includes(options.receiverPlayerIndex)
    ) {
      throw new BadRequestException('请选择首发方、首位发球员和接发球员');
    }

    const playerCounts = await this.sidePlayerCounts(match);
    const servingState = this.sanitizeServingState(
      {
        ...this.initialServingState(
          1,
          options.servingSide,
          options.serverPlayerIndex,
          null,
          {
            receiverPlayerIndex: options.receiverPlayerIndex,
            forceServerRight: true,
          },
        ),
        source: 'referee',
      },
      playerCounts.side1,
      playerCounts.side2,
    );

    await this.prisma.$transaction(async (tx) => {
      await this.prepareRefereeMutation(tx, matchId, user, { expectedUpdatedAt: match.updatedAt });
      const activePoints = await tx.matchEvent.count({
        where: { matchId, type: MatchEventType.POINT, undoneAt: null },
      });
      const games = await tx.game.findMany({ where: { matchId }, orderBy: { gameNo: 'asc' } });
      const currentGame = games.find((game) => !game.winnerSide) ?? games.at(-1);
      if (
        activePoints > 0 ||
        !currentGame ||
        currentGame.gameNo !== 1 ||
        currentGame.side1Score !== 0 ||
        currentGame.side2Score !== 0
      ) {
        throw new BadRequestException('已经开始得分，不能再修改赛前设置；如需更改请先撤销到 0:0');
      }

      await tx.game.update({ where: { id: currentGame.id }, data: { server: options.servingSide } });
      await tx.matchEvent.create({
        data: {
          matchId,
          type: MatchEventType.SERVE_CHANGE,
          side: options.servingSide,
          gameNo: 1,
          side1Score: 0,
          side2Score: 0,
          note: this.encodeServingState(servingState),
        },
      });
      if (options.side1CourtSide) {
        const swapEvents = await tx.matchEvent.findMany({
          where: {
            matchId,
            type: MatchEventType.SERVE_CHANGE,
            note: { startsWith: COURT_SWAP_NOTE_PREFIX },
          },
          select: { note: true },
        });
        const currentSide1CourtSide = this.computeCourtDisplayState(swapEvents, 1).side1CourtSide;
        if (currentSide1CourtSide !== options.side1CourtSide) {
          await tx.matchEvent.create({
            data: {
              matchId,
              type: MatchEventType.SERVE_CHANGE,
              side: options.servingSide,
              gameNo: 1,
              side1Score: 0,
              side2Score: 0,
              note: this.encodeCourtSwapNote(1),
            },
          });
        }
      }
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });

    return this.getMatchState(matchId, user);
  }

  /** 指定某人在某个发球区后，该方另一人的站位。 */
  private pairPositions(playerIndex: PlayerIndex, courtSide: CourtSide) {
    const positions: Record<CourtSide, PlayerIndex | null> = { left: null, right: null };
    positions[courtSide] = playerIndex;
    positions[this.oppositeCourtSide(courtSide)] = playerIndex === 1 ? 2 : 1;
    return positions;
  }

  /** 双方各有几名选手（单打=1，双打=2），用于清掉站位里不存在的 2 号位。 */
  private async sidePlayerCounts(match: { side1Id?: string | null; side2Id?: string | null }) {
    const sideMap = await this.resolveSideMap([match.side1Id ?? null, match.side2Id ?? null]);
    return {
      side1: this.sidePlayerCount(
        match.side1Id ? this.registrationView(sideMap.get(match.side1Id)) : null,
      ),
      side2: this.sidePlayerCount(
        match.side2Id ? this.registrationView(sideMap.get(match.side2Id)) : null,
      ),
    };
  }

  async addPoint(matchId: string, side: 1 | 2, user: AuthUser) {
    await this.assertMatchTournamentApproved(matchId);
    await this.ensureMatchAccess(matchId, user);
    const chaseRef = await this.chaseRefOf(matchId);
    if (chaseRef) {
      await this.teamChase!.pointByMatch(chaseRef.teamMatchId, side);
      return this.getMatchState(matchId, user);
    }
    const match = await this.ensurePlayableMatch(matchId);
    if (match.status === MatchStatus.COMPLETED || match.status === MatchStatus.CANCELLED) {
      throw new BadRequestException('场次已结束，不能继续记分');
    }
    if (match.status !== MatchStatus.LIVE) {
      throw new BadRequestException('请先开始比赛再记分');
    }
    if (match.winnerSide !== null && match.winnerSide !== undefined) {
      throw new BadRequestException('比赛已决出胜方，请先在「确认结束比赛」中确认或撤销上一分');
    }
    if (await this.isMatchPaused(matchId)) {
      throw new BadRequestException('比赛暂停中，不能继续记分');
    }

    await this.prisma.$transaction(async (tx) => {
      await this.prepareRefereeMutation(tx, matchId, user, { expectedUpdatedAt: match.updatedAt });
      const currentGame = await this.ensureCurrentGame(tx, matchId);
      const [gamesBeforePoint, servingEventsBeforePoint] = await Promise.all([
        tx.game.findMany({ where: { matchId }, orderBy: { gameNo: 'asc' } }),
        tx.matchEvent.findMany({
          where: {
            matchId,
            type: { in: [MatchEventType.SERVE_CHANGE, MatchEventType.POINT] },
          },
          orderBy: { createdAt: 'asc' },
        }),
      ]);
      const servingStateBeforePoint = this.buildServingState(
        gamesBeforePoint,
        servingEventsBeforePoint,
        currentGame.gameNo,
        2,
        2,
      );
      const updatedGame = await tx.game.update({
        where: { id: currentGame.id },
        data:
          side === 1
            ? { side1Score: { increment: 1 }, server: side }
            : { side2Score: { increment: 1 }, server: side },
      });
      let game = updatedGame;
      const servingStateAfterPoint = this.nextServingState(
        servingStateBeforePoint,
        side,
        game.side1Score,
        game.side2Score,
      );
      const matchScoring = this.resolveMatchScoring(match);
      const gameWinner = this.resolveGameWinner(
        game.side1Score,
        game.side2Score,
        matchScoring.scoringRule,
        matchScoring.scoringMode,
        matchScoring,
      );

      if (gameWinner) {
        game = await tx.game.update({
          where: { id: game.id },
          data: { winnerSide: gameWinner, completedAt: new Date() },
        });
      }

      await tx.matchEvent.create({
        data: {
          matchId,
          type: MatchEventType.POINT,
          side,
          gameNo: game.gameNo,
          side1Score: game.side1Score,
          side2Score: game.side2Score,
          note: this.encodeServingState(servingStateAfterPoint),
        },
      });

      const games = await tx.game.findMany({ where: { matchId }, orderBy: { gameNo: 'asc' } });
      const matchWinner = this.resolveMatchWinner(
        games,
        matchScoring.scoringRule,
        matchScoring,
      );
      if (matchWinner) {
        // 待确认结束：先记下决胜方，让界面提示裁判确认，但保持 status=LIVE、
        // finishedAt=null。只有裁判通过 finishMatch() 明确确认后，比赛才会
        // 变成 COMPLETED，并推进对阵图 / 团体总分。
        await tx.match.update({
          where: { id: matchId },
          data: {
            status: MatchStatus.LIVE,
            winnerSide: matchWinner,
          },
        });
        await this.teamCompetitionsService.updateTeamMatchAggregate(tx, matchId);
        return;
      }

      await tx.match.update({
        where: { id: matchId },
        data: { status: MatchStatus.LIVE, winnerSide: null },
      });
      await this.teamCompetitionsService.updateTeamMatchAggregate(tx, matchId);

      if (gameWinner) {
        const nextGameNo = game.gameNo + 1;
        const nextGameServer = gameWinner;
        const nextServerPlayer =
          servingStateAfterPoint.servingSide === nextGameServer
            ? servingStateAfterPoint.serverPlayerIndex ?? 1
            : this.playerOnCourtSide(servingStateAfterPoint, nextGameServer, 'right') ?? 1;
        // 新一局先按规则带出一个默认发球/接发，裁判可在裁判端随时核对或改选
        // （source='system' 表示还没被裁判确认，会一路带在状态和每一分的备注里）。
        const playerCounts = await this.sidePlayerCounts(match);
        const nextGameServingState = this.sanitizeServingState(
          {
            ...this.initialServingState(
              nextGameNo,
              nextGameServer,
              nextServerPlayer,
              servingStateAfterPoint,
              { forceServerRight: true },
            ),
            source: 'system',
          },
          playerCounts.side1,
          playerCounts.side2,
        );
        // BWF 规则：上一局的胜方在下一局先发球。
        await tx.game.upsert({
          where: { matchId_gameNo: { matchId, gameNo: nextGameNo } },
          update: { server: nextGameServer },
          create: { matchId, gameNo: nextGameNo, server: nextGameServer },
        });
        await tx.matchEvent.create({
          data: {
            matchId,
            type: MatchEventType.SERVE_CHANGE,
            side: nextGameServer,
            gameNo: nextGameNo,
            note: this.encodeServingState(nextGameServingState),
          },
        });
      }
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });

    return this.getMatchState(matchId, user);
  }

  async pauseMatch(matchId: string, user: AuthUser, reason?: string) {
    await this.ensureMatchAccess(matchId, user);
    const match = await this.ensurePlayableMatch(matchId);
    if (match.status !== MatchStatus.LIVE) {
      throw new BadRequestException('只有进行中的比赛可以暂停');
    }
    if (await this.isMatchPaused(matchId)) {
      return this.getMatchState(matchId, user);
    }

    await this.createRefereeEvent(matchId, user, {
      type: MatchEventType.TIMEOUT,
      note: this.encodeMatchPauseNote('START', reason),
    });
    return this.getMatchState(matchId, user);
  }

  async resumeMatch(matchId: string, user: AuthUser) {
    await this.ensureMatchAccess(matchId, user);
    const match = await this.ensurePlayableMatch(matchId);
    if (match.status !== MatchStatus.LIVE) {
      throw new BadRequestException('只有进行中的比赛可以恢复');
    }
    if (!(await this.isMatchPaused(matchId))) {
      return this.getMatchState(matchId, user);
    }

    await this.createRefereeEvent(matchId, user, {
      type: MatchEventType.TIMEOUT,
      note: this.encodeMatchPauseNote('END'),
    });
    return this.getMatchState(matchId, user);
  }

  /** 赛前练球倒计时。再次开始会按新的时长重新计时。 */
  async startWarmup(matchId: string, user: AuthUser, seconds: number) {
    await this.ensureMatchAccess(matchId, user);
    const match = await this.ensurePlayableMatch(matchId);
    if (match.status !== MatchStatus.PENDING) {
      throw new BadRequestException('比赛已开始，不能再开始练球');
    }

    await this.createRefereeEvent(matchId, user, {
      type: MatchEventType.TIMEOUT,
      note: this.encodeWarmupNote('START', seconds),
    });
    return this.getMatchState(matchId, user);
  }

  async endWarmup(matchId: string, user: AuthUser) {
    await this.ensureMatchAccess(matchId, user);
    const match = await this.ensurePlayableMatch(matchId);
    if (match.status !== MatchStatus.PENDING) {
      return this.getMatchState(matchId, user);
    }
    const events = await this.prisma.matchEvent.findMany({
      where: { matchId, type: MatchEventType.TIMEOUT },
      orderBy: { createdAt: 'asc' },
      select: { note: true, createdAt: true },
    });
    if (!this.computeWarmupState(events, match.startedAt)) {
      return this.getMatchState(matchId, user);
    }

    await this.createRefereeEvent(matchId, user, {
      type: MatchEventType.TIMEOUT,
      note: this.encodeWarmupNote('END'),
    });
    return this.getMatchState(matchId, user);
  }

  async swapCourt(matchId: string, user: AuthUser) {
    await this.ensureMatchAccess(matchId, user);
    const match = await this.ensurePlayableMatch(matchId);
    if (match.status === MatchStatus.COMPLETED || match.status === MatchStatus.CANCELLED) {
      throw new BadRequestException('场次已结束，不能交换场地');
    }

    await this.prisma.$transaction(async (tx) => {
      await this.prepareRefereeMutation(tx, matchId, user, { expectedUpdatedAt: match.updatedAt });
      const games = await tx.game.findMany({ where: { matchId }, orderBy: { gameNo: 'asc' } });
      const servingEvents = await tx.matchEvent.findMany({
        where: {
          matchId,
          type: { in: [MatchEventType.SERVE_CHANGE, MatchEventType.POINT] },
        },
        orderBy: { createdAt: 'asc' },
      });
      const currentGame = games.find((game) => !game.winnerSide) ?? games.at(-1);
      if (!currentGame) throw new BadRequestException('暂无可交换场地的比赛局');
      const servingState = this.buildServingState(games, servingEvents, currentGame.gameNo, 2, 2);
      // 换边只改变两队各自占哪半场（由 courtDisplayState 负责展示），
      // 「本方左/右发球区」是相对选手自己面向球网定义的，换边后不变，所以这里不翻转站位。
      await tx.matchEvent.create({
        data: {
          matchId,
          type: MatchEventType.SERVE_CHANGE,
          side: servingState.servingSide,
          gameNo: currentGame.gameNo,
          side1Score: currentGame.side1Score,
          side2Score: currentGame.side2Score,
          note: this.encodeServingState(servingState),
        },
      });
      await tx.matchEvent.create({
        data: {
          matchId,
          type: MatchEventType.SERVE_CHANGE,
          side: servingState.servingSide,
          gameNo: currentGame.gameNo,
          side1Score: currentGame.side1Score,
          side2Score: currentGame.side2Score,
          note: this.encodeCourtSwapNote(currentGame.gameNo),
        },
      });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });

    return this.getMatchState(matchId, user);
  }

  /** 自定义分数的比赛新一局开始前，裁判选「不换边」：只记下选择，左右不变。 */
  async keepCourt(matchId: string, user: AuthUser) {
    await this.ensureMatchAccess(matchId, user);
    const match = await this.ensurePlayableMatch(matchId);
    if (match.status !== MatchStatus.LIVE) {
      throw new BadRequestException('只有进行中的比赛可以选择是否换边');
    }

    await this.prisma.$transaction(async (tx) => {
      await this.prepareRefereeMutation(tx, matchId, user, { expectedUpdatedAt: match.updatedAt });
      const games = await tx.game.findMany({ where: { matchId }, orderBy: { gameNo: 'asc' } });
      const currentGame = games.find((game) => !game.winnerSide) ?? games.at(-1);
      if (!currentGame) throw new BadRequestException('暂无比赛局');
      await tx.matchEvent.create({
        data: {
          matchId,
          type: MatchEventType.SERVE_CHANGE,
          gameNo: currentGame.gameNo,
          side1Score: currentGame.side1Score,
          side2Score: currentGame.side2Score,
          note: `${COURT_KEEP_NOTE_PREFIX}${currentGame.gameNo}`,
        },
      });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });

    return this.getMatchState(matchId, user);
  }

  /**
   * 撤销最近一分。传了 side 表示裁判点的是该方的「-1」：最近一分必须是这一方得的，
   * 否则拒绝，避免界面状态落后时把对方的分减掉。
   */
  async undoLastPoint(matchId: string, user: AuthUser, side?: 1 | 2) {
    await this.assertMatchTournamentApproved(matchId);
    if (await this.chaseRefOf(matchId)) {
      throw new BadRequestException('追分赛按累计分记分，暂不支持撤销');
    }
    await this.ensureMatchAccess(matchId, user);
    const match = await this.ensurePlayableMatch(matchId);
    if (match.status === MatchStatus.COMPLETED || match.status === MatchStatus.CANCELLED) {
      throw new BadRequestException('场次已结束，不能撤销比分');
    }
    if (match.status !== MatchStatus.LIVE) {
      throw new BadRequestException('比赛尚未开始，不能撤销比分');
    }

    await this.prisma.$transaction(async (tx) => {
      await this.prepareRefereeMutation(tx, matchId, user, { expectedUpdatedAt: match.updatedAt });
      const lastPoint = await tx.matchEvent.findFirst({
        where: { matchId, type: MatchEventType.POINT, undoneAt: null },
        orderBy: { createdAt: 'desc' },
      });
      if (!lastPoint?.gameNo || !lastPoint.side) {
        throw new BadRequestException('暂无可撤销的得分');
      }
      if (side && lastPoint.side !== side) {
        throw new BadRequestException('最近一分不是该方得分，不能减分');
      }

      await tx.game.deleteMany({
        where: {
          matchId,
          gameNo: { gt: lastPoint.gameNo },
          side1Score: 0,
          side2Score: 0,
        },
      });
      // 撤销到上一局时，被取消那一局的发球状态等系统事件也要一起作废，
      // 否则重放历史事件会把已经取消的那一局的发球/接发人员带回来。
      // 只清理系统自己写的事件，裁判在该局记的警告/牌类记录保留。
      await tx.matchEvent.deleteMany({
        where: {
          matchId,
          gameNo: { gt: lastPoint.gameNo },
          type: { in: [MatchEventType.SERVE_CHANGE, MatchEventType.TIMEOUT] },
        },
      });

      const game = await tx.game.findUnique({
        where: { matchId_gameNo: { matchId, gameNo: lastPoint.gameNo } },
      });
      if (!game) throw new NotFoundException('比分局不存在');

      const nextSide1Score = Math.max(0, game.side1Score - (lastPoint.side === 1 ? 1 : 0));
      const nextSide2Score = Math.max(0, game.side2Score - (lastPoint.side === 2 ? 1 : 0));

      // 回滚发球方：本局上一分的得分方就是当时的发球方；
      // 若没有更早的得分（即撤销的是本局第一分），则恢复为本局初始发球方
      // （第 1 局无初始发球方，第 N 局为第 N-1 局胜方）。
      const previousPoint = await tx.matchEvent.findFirst({
        where: {
          matchId,
          type: MatchEventType.POINT,
          undoneAt: null,
          gameNo: lastPoint.gameNo,
          id: { not: lastPoint.id },
        },
        orderBy: { createdAt: 'desc' },
      });
      let restoredServer: number | null = null;
      if (previousPoint?.side) {
        restoredServer = previousPoint.side;
      } else if (lastPoint.gameNo > 1) {
        const prevGame = await tx.game.findUnique({
          where: { matchId_gameNo: { matchId, gameNo: lastPoint.gameNo - 1 } },
        });
        restoredServer = prevGame?.winnerSide ?? null;
      }

      const updatedGame = await tx.game.update({
        where: { id: game.id },
        data: {
          side1Score: nextSide1Score,
          side2Score: nextSide2Score,
          winnerSide: null,
          completedAt: null,
          server: restoredServer,
        },
      });

      await tx.match.update({
        where: { id: matchId },
        data: { status: MatchStatus.LIVE, winnerSide: null },
      });
      await this.teamCompetitionsService.updateTeamMatchAggregate(tx, matchId);
      await tx.matchEvent.update({
        where: { id: lastPoint.id },
        data: { undoneAt: new Date() },
      });
      await tx.matchEvent.create({
        data: {
          matchId,
          type: MatchEventType.UNDO,
          side: lastPoint.side,
          gameNo: updatedGame.gameNo,
          side1Score: updatedGame.side1Score,
          side2Score: updatedGame.side2Score,
        },
      });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });

    return this.getMatchState(matchId, user);
  }

  async finishMatch(
    matchId: string,
    user: AuthUser,
    signatures?: MatchSignatureInput,
    meta?: ScoreSheetRequestMeta,
  ) {
    await this.ensureMatchAccess(matchId, user);
    const match = await this.ensurePlayableMatch(matchId);
    if (match.status === MatchStatus.COMPLETED) {
      // 幂等：已经确认过，直接返回当前状态。
      return this.getMatchState(matchId, user);
    }
    if (match.status === MatchStatus.CANCELLED) {
      throw new BadRequestException('场次已取消，无法结束');
    }
    if (match.status !== MatchStatus.LIVE) {
      throw new BadRequestException('比赛尚未开始，无法结束');
    }
    const winner = match.winnerSide === 1 || match.winnerSide === 2 ? match.winnerSide : null;
    if (!winner) {
      throw new BadRequestException('比分尚未决出胜方，请先完成本场比赛');
    }
    const signing = await this.prepareScoreSheetSigning(match, user, signatures, winner);

    await this.withScoreSheetCleanup(signing, () => this.prisma.$transaction(async (tx) => {
      await this.prepareRefereeMutation(tx, matchId, user, { expectedUpdatedAt: match.updatedAt });
      await tx.match.update({
        where: { id: matchId },
        data: {
          status: MatchStatus.COMPLETED,
          winnerSide: winner,
          finishedAt: new Date(),
          refereeClaimExpiresAt: null,
        },
      });
      const secondStageSynced = await this.syncSecondStageFormalMatchResult(tx, match, winner);
      await this.advanceLowerPlayoff(tx, match, winner);
      if (!secondStageSynced) {
        await this.advanceSingleEliminationWinner(tx, match, winner);
        await this.fillPlayoffMatchesIfReady(tx, match.eventId);
        await this.fillGroupKnockoutIfReady(tx, match.eventId);
      }
      await this.teamCompetitionsService.updateTeamMatchAggregate(tx, matchId);
      if (signing) await this.recordScoreSheet(tx, match, signing, user, 'NORMAL', meta);
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted }));

    this.gateway.emitBracketUpdate({
      tournamentId: this.tournamentIdForMatch(match),
      eventId: match.eventId,
      matchId,
    });

    return this.getMatchState(matchId, user);
  }

  /**
   * “裁判员对局管理”专用：超级管理员直接结束一场已经决出胜方的比赛。
   *
   * 与 finishMatch 的差别：不强制比赛处于 LIVE（管理员补录比分后可以直接结束），
   * 但仍然要求有胜方，并复用同一套淘汰赛晋级 / 第二阶段同步 / 团体总分推进逻辑。
   */
  async completeMatchForAdmin(matchId: string) {
    const match = await this.ensurePlayableMatch(matchId);
    if (match.status === MatchStatus.COMPLETED) return this.getMatchState(matchId);
    if (match.status === MatchStatus.CANCELLED) {
      throw new BadRequestException('已取消的场次不能结束');
    }
    const winner = match.winnerSide === 1 || match.winnerSide === 2 ? match.winnerSide : null;
    if (!winner) {
      throw new BadRequestException('比分尚未决出胜方，请先录入能判定胜负的比分');
    }

    await this.prisma.$transaction(async (tx) => {
      await this.teamCompetitionsService.prepareScoring(tx, matchId, {
        expectedUpdatedAt: match.updatedAt,
      });
      await tx.match.update({
        where: { id: matchId },
        data: {
          status: MatchStatus.COMPLETED,
          winnerSide: winner,
          finishedAt: new Date(),
          refereeClaimExpiresAt: null,
        },
      });
      const secondStageSynced = await this.syncSecondStageFormalMatchResult(tx, match, winner);
      await this.advanceLowerPlayoff(tx, match, winner);
      if (!secondStageSynced) {
        await this.advanceSingleEliminationWinner(tx, match, winner);
        await this.fillPlayoffMatchesIfReady(tx, match.eventId);
        await this.fillGroupKnockoutIfReady(tx, match.eventId);
      }
      await this.teamCompetitionsService.updateTeamMatchAggregate(tx, matchId);
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });

    return this.getMatchState(matchId);
  }

  /**
   * “裁判员对局管理”专用：撤销一场已结束比赛的赛果，让管理员可以改分后重新结束。
   *
   * 为避免破坏已经推进的签表，重开前会检查后续轮次/团体后续子项是否已经开赛；
   * 若已开赛则要求先处理后续场次。第二阶段正式场次由其独立编排维护，这里不直接重开。
   */
  async reopenMatchForAdmin(matchId: string) {
    const match = await this.ensurePlayableMatch(matchId);
    if (match.status !== MatchStatus.COMPLETED) {
      throw new BadRequestException('只有已结束的场次可以重开');
    }
    if (match.forfeitedSide !== null) {
      throw new BadRequestException('弃权、退赛或黑牌判罚产生的赛果不能在这里重开');
    }
    if (match.eventId && isSecondStageFormalRoundNo(match.roundNo)) {
      throw new BadRequestException('第二阶段场次请在第二阶段编排中调整');
    }

    const hasScore = await this.prisma.game.count({
      where: {
        matchId,
        OR: [{ side1Score: { gt: 0 } }, { side2Score: { gt: 0 } }],
      },
    });
    const nextStatus = hasScore > 0 ? MatchStatus.LIVE : MatchStatus.PENDING;

    await this.prisma.$transaction(async (tx) => {
      await this.teamCompetitionsService.prepareScoring(tx, matchId, {
        correcting: true,
        expectedUpdatedAt: match.updatedAt,
      });
      const current = await this.assertCompletedResultRevisable(tx, matchId, '重开');

      await tx.match.update({
        where: { id: matchId },
        data: {
          status: nextStatus,
          winnerSide: null,
          finishedAt: null,
          refereeClaimExpiresAt: null,
        },
      });
      // 已签字的电子比分单不再代表本场结果：标为作废，记录保留。
      await this.scoreSheets?.voidValidSheets(tx, { id: matchId }, '管理员重开比赛，签字作废');

      if (current.eventId && current.roundNo >= 1) {
        await this.clearSingleEliminationAdvancement(tx, current);
      }
      await this.teamCompetitionsService.updateTeamMatchAggregate(tx, matchId);
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });

    return this.getMatchState(matchId);
  }

  /**
   * 撤销或改判一场已结束比赛前的检查，“重开本场”与超级管理员直接改判共用：
   * 第二阶段已编排时不动小组赛；团体对阵已结束或后续子项已开赛时不动；
   * 单淘汰后续轮次（含铜牌赛）已开赛或结束时不动，避免晋级对阵与已打结果矛盾。
   *
   * `allowUnscoredLaterMatches`：改判后仍有胜方时，下一轮只是换人，
   * 已开赛但还没产生任何比分的后续场次可以放行；已有比分或已结束的仍然拦下。
   */
  private async assertCompletedResultRevisable(
    tx: Prisma.TransactionClient,
    matchId: string,
    action: '重开' | '改判',
    options: { allowUnscoredLaterMatches?: boolean } = {},
  ) {
    const scoreSelect = { select: { side1Score: true, side2Score: true } } as const;
    const current = await tx.match.findUniqueOrThrow({
      where: { id: matchId },
      include: {
        teamMatch: {
          include: {
            matches: { select: { id: true, matchNo: true, status: true, games: scoreSelect } },
          },
        },
      },
    });
    const laterMatchStarted = (item: {
      status: MatchStatus;
      games: Array<{ side1Score: number; side2Score: number }>;
    }) => {
      if (item.status === MatchStatus.PENDING) return false;
      if (options.allowUnscoredLaterMatches && item.status === MatchStatus.LIVE) {
        return item.games.some((game) => game.side1Score > 0 || game.side2Score > 0);
      }
      return true;
    };
    const startedText = options.allowUnscoredLaterMatches ? '已产生比分或已结束' : '已开赛或结束';

    if (current.eventId && current.roundNo === 0) {
      const stage = await tx.secondStage.findUnique({
        where: { eventId: current.eventId },
        select: { status: true },
      });
      if (stage && stage.status !== SecondStageStatus.NOT_STARTED) {
        throw new BadRequestException(`第二阶段已编排或已结束，不能${action}本阶段小组赛`);
      }
    }

    if (current.teamMatch) {
      if (current.teamMatch.status === MatchStatus.COMPLETED) {
        throw new BadRequestException('团体对阵已结束，请先在团体赛管理中重开');
      }
      const laterStarted = current.teamMatch.matches.some(
        (item) =>
          item.matchNo > current.matchNo &&
          (item.status === MatchStatus.LIVE || item.status === MatchStatus.COMPLETED) &&
          laterMatchStarted(item),
      );
      if (laterStarted) {
        throw new BadRequestException(`同一团体对阵的后续子项${startedText}，请先处理后续子项`);
      }
    }

    if (current.eventId && current.roundNo >= 1) {
      const targetSide = current.matchNo % 2 === 1 ? 'side1Id' : 'side2Id';
      const nextMatches = await tx.match.findMany({
        where: {
          eventId: current.eventId,
          roundNo: current.roundNo + 1,
          OR: [
            { matchNo: Math.ceil(current.matchNo / 2), round: { not: 'BRONZE' } },
            { round: 'BRONZE' },
          ],
        },
        select: { id: true, status: true, side1Id: true, side2Id: true, games: scoreSelect },
      });
      const blocking = nextMatches.filter(
        (item) => Boolean(targetSide === 'side1Id' ? item.side1Id : item.side2Id)
          && laterMatchStarted(item),
      );
      if (blocking.length) {
        throw new BadRequestException(
          action === '重开'
            ? '后续轮次已开赛或结束，请先重开后续场次'
            : `后续轮次${startedText}，不能改变本场胜方，请先处理后续场次`,
        );
      }
    }

    return current;
  }

  async logMatchEvent(
    matchId: string,
    type: Exclude<MatchEventType, 'POINT' | 'UNDO'>,
    user: AuthUser,
    side?: 1 | 2,
    note?: string,
  ) {
    await this.ensureMatchAccess(matchId, user);
    const match = await this.ensurePlayableMatch(matchId);
    if (match.status === MatchStatus.COMPLETED || match.status === MatchStatus.CANCELLED) {
      throw new BadRequestException('场次已结束，不能继续记录裁判操作');
    }
    if (SIDE_REQUIRED_EVENT_TYPES.has(type) && !side) {
      throw new BadRequestException('请选择该裁判操作对应的选手');
    }

    await this.createRefereeEvent(matchId, user, { type, side, note });
    return this.getMatchState(matchId, user);
  }

  async recordFault(
    matchId: string,
    user: AuthUser,
    faultedSide: 1 | 2,
    faultType: string,
    playerIndex?: PlayerIndex,
  ) {
    await this.ensureMatchAccess(matchId, user);
    const match = await this.ensurePlayableMatch(matchId);
    if (match.status !== MatchStatus.LIVE) {
      throw new BadRequestException('只有进行中的比赛可以记录违例');
    }
    if (await this.isMatchPaused(matchId)) {
      throw new BadRequestException('比赛暂停中，不能记录违例得分');
    }

    const cleanFaultType = faultType.trim();
    if (!cleanFaultType) throw new BadRequestException('请选择违例类型');
    const opponentSide: 1 | 2 = faultedSide === 1 ? 2 : 1;
    await this.createRefereeEvent(matchId, user, {
      type: MatchEventType.WARNING,
      side: faultedSide,
      note: this.encodeFaultNote(cleanFaultType, playerIndex),
    });
    return this.addPoint(matchId, opponentSide, user);
  }

  async recordCard(
    matchId: string,
    user: AuthUser,
    penalizedSide: 1 | 2,
    cardType: 'yellow' | 'red' | 'black',
    reason?: string,
    playerIndex?: PlayerIndex,
    signatures?: MatchSignatureInput,
    meta?: ScoreSheetRequestMeta,
  ) {
    await this.ensureMatchAccess(matchId, user);
    const match = await this.ensurePlayableMatch(matchId);
    if (match.status === MatchStatus.COMPLETED || match.status === MatchStatus.CANCELLED) {
      throw new BadRequestException('场次已结束，不能继续出示牌罚');
    }

    const cleanReason = reason?.trim() || null;
    if (cardType === 'black') {
      // 黑牌直接判对方胜：赛事要求签字时先校验签字，签字不合格就不记这张黑牌。
      const signing = await this.prepareScoreSheetSigning(match, user, signatures, penalizedSide === 1 ? 2 : 1);
      try {
        await this.createRefereeEvent(matchId, user, {
          type: MatchEventType.YELLOW_CARD,
          side: penalizedSide,
          note: this.encodeCardNote(cardType, playerIndex, cleanReason),
        });
        // 黑牌 → 对手因弃权获胜。给原因加前缀，公开对阵图 / 大屏才能显示
        // 「黑牌取消资格」而不是笼统的「弃权」（BWF 规则对两者有区分）。
        return await this.forfeitMatch(
          matchId,
          penalizedSide,
          user,
          `${BLACK_CARD_NOTE_PREFIX}${cleanReason ?? '黑牌取消资格'}`,
          undefined,
          meta,
          signing,
        );
      } catch (error) {
        if (signing) await this.scoreSheets?.discardFiles(signing);
        throw error;
      }
    }

    await this.createRefereeEvent(matchId, user, {
      type: MatchEventType.YELLOW_CARD,
      side: penalizedSide,
      note: this.encodeCardNote(cardType, playerIndex, cleanReason),
    });

    if (cardType === 'red') {
      if (match.status !== MatchStatus.LIVE) {
        throw new BadRequestException('红牌罚分只能在比赛进行中执行');
      }
      if (await this.isMatchPaused(matchId)) {
        throw new BadRequestException('比赛暂停中，不能执行红牌罚分');
      }
      const opponentSide: 1 | 2 = penalizedSide === 1 ? 2 : 1;
      return this.addPoint(matchId, opponentSide, user);
    }

    return this.getMatchState(matchId, user);
  }

  /**
   * preparedSigning：黑牌判负时调用方已经先校验好签字（签字不合格就不记黑牌），直接用它；
   * 不传时按本次提交的 signatures 现场校验。
   */
  async forfeitMatch(
    matchId: string,
    forfeitedSide: 1 | 2,
    user: AuthUser,
    reason?: string,
    signatures?: MatchSignatureInput,
    meta?: ScoreSheetRequestMeta,
    preparedSigning?: ScoreSheetSigning | null,
  ) {
    await this.ensureMatchAccess(matchId, user);
    // 团体赛子项：缺人的一方填不出名单时也要能判弃权。
    // 裁判只能看到名单已锁定的子项（ensureMatchAccess），未填名单的子项只有后台计分权限能判。
    const match = await this.ensurePlayableMatch(matchId, { teamLineupOptional: true });
    if (match.status === MatchStatus.COMPLETED || match.status === MatchStatus.CANCELLED) {
      throw new BadRequestException('场次已结束,无法再判定弃权');
    }
    const note = reason?.trim() || '选手未到场弃权';
    const winnerSide: 1 | 2 = forfeitedSide === 1 ? 2 : 1;
    const signing = preparedSigning !== undefined
      ? preparedSigning
      : await this.prepareScoreSheetSigning(match, user, signatures, winnerSide);

    await this.withScoreSheetCleanup(signing, () => this.prisma.$transaction(async (tx) => {
      await this.applyForfeit(tx, match, forfeitedSide, note, user, match.updatedAt);
      if (signing) await this.recordScoreSheet(tx, match, signing, user, this.scoreSheetEndType(note), meta);
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted }));

    this.gateway.emitBracketUpdate({
      tournamentId: this.tournamentIdForMatch(match),
      eventId: match.eventId,
      matchId,
    });

    return this.getMatchState(matchId, user);
  }

  /** 在调用方的事务里判一方弃权；单项弃权和团体赛整队弃权共用。 */
  private async applyForfeit(
    tx: Prisma.TransactionClient,
    match: PlayableMatch,
    forfeitedSide: 1 | 2,
    note: string,
    user: AuthUser,
    expectedUpdatedAt?: Date,
  ) {
    const matchId = match.id;
    const winnerSide: 1 | 2 = forfeitedSide === 1 ? 2 : 1;
    await this.prepareRefereeMutation(tx, matchId, user, { forfeiting: true, expectedUpdatedAt });
    const existingGames = await tx.game.findMany({
      where: { matchId },
      orderBy: { gameNo: 'asc' },
    });
    const hasPlayedPoint = existingGames.some((game) => game.side1Score > 0 || game.side2Score > 0);
    if (!hasPlayedPoint) {
      const forfeitScoring = this.resolveMatchScoring(match);
      const { target, gamesToWin } = this.ruleConfig(
        forfeitScoring.scoringRule,
        forfeitScoring,
      );
      for (let gameNo = 1; gameNo <= gamesToWin; gameNo += 1) {
        await tx.game.upsert({
          where: { matchId_gameNo: { matchId, gameNo } },
          update: {
            side1Score: winnerSide === 1 ? target : 0,
            side2Score: winnerSide === 2 ? target : 0,
            winnerSide,
            completedAt: new Date(),
          },
          create: {
            matchId,
            gameNo,
            side1Score: winnerSide === 1 ? target : 0,
            side2Score: winnerSide === 2 ? target : 0,
            winnerSide,
            completedAt: new Date(),
          },
        });
      }
    }

    await tx.match.update({
      where: { id: matchId },
      data: {
        status: MatchStatus.COMPLETED,
        winnerSide,
        forfeitedSide,
        refereeClaimExpiresAt: null,
        forfeitReason: note,
        finishedAt: new Date(),
      },
    });

    await tx.matchEvent.create({
      data: {
        matchId,
        type: MatchEventType.FORFEIT,
        side: forfeitedSide,
        note,
      },
    });

    const secondStageSynced = await this.syncSecondStageFormalMatchResult(tx, match, winnerSide);
    if (!secondStageSynced) {
      await this.advanceSingleEliminationWinner(tx, match, winnerSide);
      await this.fillPlayoffMatchesIfReady(tx, match.eventId);
      await this.fillGroupKnockoutIfReady(tx, match.eventId);
    }
    await this.teamCompetitionsService.updateTeamMatchAggregate(tx, matchId);
  }

  /**
   * 团体赛整队弃权：一方整队未到场或退出本场团体对阵时，把尚未结束的子项按出场顺序依次判该队弃权，不要求填报名单。
   * 对方先赢够场数后，未开启「胜负确定后继续比赛」时其余子项按原规则自动取消；开启时全部子项都判弃权。
   * 整个过程在一个事务里，要么全部判完，要么都不改。
   */
  async forfeitTeamEncounter(teamMatchId: string, forfeitedSide: 1 | 2, user: AuthUser, reason?: string) {
    const encounter = await this.prisma.teamMatch.findUnique({
      where: { id: teamMatchId },
      include: {
        team1: true,
        team2: true,
        teamCompetition: { select: { id: true, tournamentId: true } },
        matches: { select: { id: true }, orderBy: { matchNo: 'asc' } },
      },
    });
    if (!encounter) throw new NotFoundException('团体对阵不存在');
    if (!encounter.team1Id || !encounter.team2Id) throw new BadRequestException('双方队伍确定后才能判整队弃权');
    if (encounter.status === MatchStatus.COMPLETED || encounter.status === MatchStatus.CANCELLED) {
      throw new BadRequestException('团体对阵已结束，不能再判整队弃权');
    }
    for (const child of encounter.matches) await this.ensureMatchAccess(child.id, user);
    const teamName = (forfeitedSide === 1 ? encounter.team1 : encounter.team2)?.name ?? '';
    const note = reason?.trim() || `${teamName}整队弃权`;

    const forfeitedMatchIds: string[] = [];
    await this.prisma.$transaction(async (tx) => {
      // 与 prepareScoring 相同的加锁顺序：团体赛 → 团体对阵 → 子项。
      await tx.$queryRaw`SELECT id FROM TeamCompetition WHERE id = ${encounter.teamCompetition.id} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM TeamMatch WHERE id = ${teamMatchId} FOR UPDATE`;
      for (const child of encounter.matches) {
        const current = await tx.teamMatch.findUniqueOrThrow({ where: { id: teamMatchId }, select: { status: true } });
        if (current.status === MatchStatus.COMPLETED || current.status === MatchStatus.CANCELLED) break;
        const match = await tx.match.findUniqueOrThrow({ where: { id: child.id }, include: PLAYABLE_MATCH_INCLUDE });
        if (match.status === MatchStatus.COMPLETED || match.status === MatchStatus.CANCELLED) continue;
        await this.applyForfeit(tx, match, forfeitedSide, note, user);
        forfeitedMatchIds.push(match.id);
      }
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 30000 });
    if (!forfeitedMatchIds.length) throw new BadRequestException('本场团体对阵没有可判弃权的子项');

    for (const matchId of forfeitedMatchIds) {
      this.gateway.emitBracketUpdate({ tournamentId: encounter.teamCompetition.tournamentId, eventId: null, matchId });
    }
    return { teamMatchId, forfeitedMatchIds };
  }

  async retireMatch(
    matchId: string,
    retiredSide: 1 | 2,
    user: AuthUser,
    reason?: string,
    signatures?: MatchSignatureInput,
    meta?: ScoreSheetRequestMeta,
  ) {
    const cleanReason = reason?.trim() || '伤退/退赛';
    return this.forfeitMatch(matchId, retiredSide, user, `${RETIRE_NOTE_PREFIX}${cleanReason}`, signatures, meta);
  }

  async forfeitBothSides(
    matchId: string,
    user: AuthUser,
    reason?: string,
    signatures?: MatchSignatureInput,
    meta?: ScoreSheetRequestMeta,
  ) {
    await this.ensureMatchAccess(matchId, user);
    const match = await this.ensurePlayableMatch(matchId, { teamLineupOptional: true });
    if (match.status === MatchStatus.COMPLETED || match.status === MatchStatus.CANCELLED) {
      throw new BadRequestException('场次已结束,无法再判定弃权');
    }
    // 双方弃权没有胜方，只要裁判签字。
    const signing = await this.prepareScoreSheetSigning(match, user, signatures, null);

    await this.withScoreSheetCleanup(signing, () => this.prisma.$transaction(async (tx) => {
      await this.prepareRefereeMutation(tx, matchId, user, { forfeiting: true, expectedUpdatedAt: match.updatedAt });
      // 本场作废。forfeitedSide = 0 是哨兵值，表示双方都弃权。
      await tx.match.update({
        where: { id: matchId },
        data: {
          status: MatchStatus.CANCELLED,
          winnerSide: null,
          forfeitedSide: 0,
          refereeClaimExpiresAt: null,
          forfeitReason: reason?.trim() || '双方均未到场,本场作废',
          finishedAt: new Date(),
        },
      });

      await tx.matchEvent.create({
        data: {
          matchId,
          type: MatchEventType.FORFEIT,
          side: null,
          note: reason?.trim() || '双方均弃权,本场作废',
        },
      });

      // 把「轮空」传递到下一轮：清空下一场对应的签位，
      // 让对阵图把它显示成轮空。
      const secondStageSynced = await this.syncSecondStageFormalMatchCancellation(tx, match);
      if (match.eventId && !secondStageSynced) {
        await this.clearSingleEliminationAdvancement(tx, match);
        await this.advanceByeAfterBothForfeit(tx, match);
        await this.fillPlayoffMatchesIfReady(tx, match.eventId);
        await this.fillGroupKnockoutIfReady(tx, match.eventId);
      }

      await this.teamCompetitionsService.updateTeamMatchAggregate(tx, matchId);
      if (signing) await this.recordScoreSheet(tx, match, signing, user, 'BOTH_FORFEIT', meta);
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted }));

    this.gateway.emitBracketUpdate({
      tournamentId: this.tournamentIdForMatch(match),
      eventId: match.eventId,
      matchId,
    });

    return this.getMatchState(matchId, user);
  }

  async assignReferee(matchId: string, refereeId: string) {
    const referee = await this.prisma.user.findUnique({ where: { id: refereeId } });
    if (!referee || referee.role !== Role.REFEREE) {
      throw new BadRequestException('请选择有效的裁判账号');
    }
    const match = await this.prisma.match.update({
      where: { id: matchId },
      data: { refereeId, refereeClaimExpiresAt: null },
      select: { id: true },
    });
    return this.getMatchState(match.id);
  }

  /**
   * 后台更正比分。默认不允许已结束比赛因改分而换胜方；
   * `allowWinnerChange` 仅由超级管理员的“裁判员对局管理”传入：已结束比赛可直接改分改判，
   * 不必先重开——检查与重开相同，通过后把下一轮（及铜牌赛）的签位换成新的胜/负方。
   */
  async correctMatchScore(
    matchId: string,
    scoreRows: Array<{ side1Score: number; side2Score: number }>,
    options: { allowWinnerChange?: boolean } = {},
  ) {
    const match = await this.ensurePlayableMatch(matchId);
    if (match.status === MatchStatus.CANCELLED) {
      throw new BadRequestException('已取消的比赛不能修改比分');
    }
    if (match.forfeitedSide !== null) {
      throw new BadRequestException('弃权或退赛结果不能直接修改比分');
    }

    const scoring = this.resolveMatchScoring(match);
    const { gamesToWin } = this.ruleConfig(scoring.scoringRule, scoring);
    const maxGames = gamesToWin * 2 - 1;
    const games = scoreRows.map((row) => ({
      side1Score: row.side1Score,
      side2Score: row.side2Score,
    }));
    while (
      games.length > 1 &&
      games.at(-1)?.side1Score === 0 &&
      games.at(-1)?.side2Score === 0
    ) {
      games.pop();
    }
    if (games.length > maxGames) {
      throw new BadRequestException(`本场最多录入 ${maxGames} 局比分`);
    }

    const correctedGames = games.map((game, index) => ({
      gameNo: index + 1,
      ...game,
      winnerSide: this.resolveGameWinner(
        game.side1Score,
        game.side2Score,
        scoring.scoringRule,
        scoring.scoringMode,
        scoring,
      ),
    }));

    for (let index = 0; index < correctedGames.length - 1; index += 1) {
      if (!correctedGames[index].winnerSide) {
        throw new BadRequestException(`第 ${index + 1} 局尚未结束，不能填写后续局比分`);
      }
    }

    let side1Wins = 0;
    let side2Wins = 0;
    for (let index = 0; index < correctedGames.length; index += 1) {
      const winner = correctedGames[index].winnerSide;
      if (winner === 1) side1Wins += 1;
      if (winner === 2) side2Wins += 1;
      if ((side1Wins >= gamesToWin || side2Wins >= gamesToWin) && index < correctedGames.length - 1) {
        throw new BadRequestException('比赛已决出胜方，不能再填写后续局比分');
      }
    }

    const winnerSide = this.resolveMatchWinner(
      correctedGames,
      scoring.scoringRule,
      scoring,
    );
    const winnerChanged = match.status === MatchStatus.COMPLETED && winnerSide !== match.winnerSide;
    if (winnerChanged) {
      if (!options.allowWinnerChange) {
        throw new ConflictException('已结束比赛只能更正比分，不能改变胜方，以免影响后续晋级对阵');
      }
      if (match.eventId && isSecondStageFormalRoundNo(match.roundNo)) {
        throw new BadRequestException('第二阶段场次请在第二阶段编排中调整');
      }
    }

    const hasScore = correctedGames.some((game) => game.side1Score > 0 || game.side2Score > 0);
    const now = new Date();
    const nextStatus = winnerSide
      ? MatchStatus.COMPLETED
      : hasScore || match.status === MatchStatus.LIVE
        ? MatchStatus.LIVE
        : MatchStatus.PENDING;

    await this.prisma.$transaction(async (tx) => {
      await this.teamCompetitionsService.prepareScoring(tx, matchId, { correcting: true, expectedUpdatedAt: match.updatedAt });
      if (winnerChanged) {
        // 新比分仍有胜方时下一轮只是换人，未产生比分的已开赛场次可以放行；
        // 改成不分胜负则要撤空下一轮签位，规则与“重开”一致。
        await this.assertCompletedResultRevisable(tx, matchId, '改判', {
          allowUnscoredLaterMatches: Boolean(winnerSide),
        });
      }
      // 比分真的改了，签字确认过的电子比分单就不再代表本场结果：标为作废，记录保留。
      const previousGames = await tx.game.findMany({
        where: { matchId },
        orderBy: { gameNo: 'asc' },
        select: { side1Score: true, side2Score: true },
      });
      const scoreChanged = previousGames.length !== correctedGames.length
        || previousGames.some((game, index) =>
          game.side1Score !== correctedGames[index].side1Score
          || game.side2Score !== correctedGames[index].side2Score);
      if (scoreChanged) await this.scoreSheets?.voidValidSheets(tx, { id: matchId }, '管理员修改比分，签字作废');
      for (const game of correctedGames) {
        await tx.game.upsert({
          where: { matchId_gameNo: { matchId, gameNo: game.gameNo } },
          update: {
            side1Score: game.side1Score,
            side2Score: game.side2Score,
            winnerSide: game.winnerSide,
            completedAt: game.winnerSide ? now : null,
          },
          create: {
            matchId,
            gameNo: game.gameNo,
            side1Score: game.side1Score,
            side2Score: game.side2Score,
            winnerSide: game.winnerSide,
            completedAt: game.winnerSide ? now : null,
          },
        });
      }
      await tx.game.deleteMany({
        where: { matchId, gameNo: { gt: correctedGames.length } },
      });
      // 后台更正后，旧逐分事件不再代表当前比分，避免“撤销上一分”误改更正后的结果。
      await tx.matchEvent.updateMany({
        where: { matchId, type: MatchEventType.POINT, undoneAt: null },
        data: { undoneAt: now },
      });
      await tx.match.update({
        where: { id: matchId },
        data: {
          status: nextStatus,
          winnerSide,
          ...(nextStatus === MatchStatus.COMPLETED ? { refereeClaimExpiresAt: null } : {}),
          startedAt: hasScore ? match.startedAt ?? now : match.startedAt,
          finishedAt: nextStatus === MatchStatus.COMPLETED ? match.finishedAt ?? now : null,
        },
      });

      if (winnerChanged && !winnerSide && match.eventId && match.roundNo >= 1) {
        // 改分后不再分出胜负：比赛退回进行中，与“重开”一样撤回已推进到下一轮的签位。
        await this.clearSingleEliminationAdvancement(tx, match);
      }

      if (nextStatus === MatchStatus.COMPLETED && winnerSide) {
        const secondStageSynced = await this.syncSecondStageFormalMatchResult(tx, match, winnerSide);
        if ((match.status !== MatchStatus.COMPLETED || winnerChanged) && !secondStageSynced) {
          // 改判时下一轮只是换人，已排好的时间和场地不动（晋级一律不动排程）。
          await this.advanceSingleEliminationWinner(tx, match, winnerSide);
        }
        await this.fillPlayoffMatchesIfReady(tx, match.eventId);
        await this.fillGroupKnockoutIfReady(tx, match.eventId);
      }
      await this.teamCompetitionsService.updateTeamMatchAggregate(tx, matchId);
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });

    this.gateway.emitBracketUpdate({
      tournamentId: this.tournamentIdForMatch(match),
      eventId: match.eventId,
      matchId,
    });
    return this.getMatchState(matchId);
  }

  private computeActualDurationSeconds(
    startedAt: Date | null,
    finishedAt: Date | null,
    status: MatchStatus,
    pauseState?: MatchPauseState,
  ): number | null {
    if (!startedAt) return null;
    const endAt =
      finishedAt ??
      pauseState?.pauseStartedAt ??
      (status === MatchStatus.LIVE ? new Date() : null);
    if (!endAt) return null;
    const ms = endAt.getTime() - startedAt.getTime() - (pauseState?.pausedDurationMs ?? 0);
    if (ms < 0) return 0;
    return Math.floor(ms / 1000);
  }

  private computePauseState(
    events: Array<{ note: string | null; createdAt: Date }>,
    finishedAt?: Date | null,
  ): MatchPauseState {
    let pauseStartedAt: Date | null = null;
    let pausedDurationMs = 0;
    let pauseKind: MatchPauseState['pauseKind'] = null;
    let pauseReason: string | null = null;
    const endLimit = finishedAt?.getTime() ?? null;

    for (const event of events) {
      if (endLimit !== null && event.createdAt.getTime() > endLimit) continue;
      const pauseNote = this.decodeMatchPauseNote(event.note);
      if (!pauseNote) continue;
      if (pauseNote.action === 'START' && !pauseStartedAt) {
        pauseStartedAt = event.createdAt;
        pauseKind = pauseNote.kind;
        pauseReason = pauseNote.reason;
      } else if (pauseNote?.action === 'END' && pauseStartedAt) {
        pausedDurationMs += Math.max(0, event.createdAt.getTime() - pauseStartedAt.getTime());
        pauseStartedAt = null;
        pauseKind = null;
        pauseReason = null;
      }
    }

    const paused = Boolean(pauseStartedAt && !finishedAt);
    return {
      paused,
      pausedAt: paused ? pauseStartedAt : null,
      pauseStartedAt: paused ? pauseStartedAt : null,
      pausedDurationMs,
      pauseKind: paused ? pauseKind : null,
      pauseReason: paused ? pauseReason : null,
    };
  }

  private async isMatchPaused(matchId: string) {
    const events = await this.prisma.matchEvent.findMany({
      where: { matchId, type: MatchEventType.TIMEOUT },
      orderBy: { createdAt: 'asc' },
      select: { note: true, createdAt: true },
    });
    return this.computePauseState(events, null).paused;
  }

  private encodeMatchPauseNote(action: 'START' | 'END', reason?: string) {
    const cleanReason = reason?.trim();
    return cleanReason ? `${MATCH_PAUSE_NOTE_PREFIX}${action}:${cleanReason}` : `${MATCH_PAUSE_NOTE_PREFIX}${action}`;
  }

  private encodeWarmupNote(action: 'START' | 'END', seconds?: number) {
    return action === 'START' ? `${WARMUP_NOTE_PREFIX}START:${seconds}` : `${WARMUP_NOTE_PREFIX}END`;
  }

  /**
   * 当前是否在练球：最后一条练球开始之后没有结束记录。
   * 比赛开始过（startedAt）之前记的练球属于上一次，场次被重置回未开始时不再显示。
   */
  private computeWarmupState(
    events: Array<{ note: string | null; createdAt: Date }>,
    startedAt?: Date | null,
  ): WarmupState | null {
    let warmup: WarmupState | null = null;
    for (const event of events) {
      if (!event.note?.startsWith(WARMUP_NOTE_PREFIX)) continue;
      if (startedAt && event.createdAt.getTime() < startedAt.getTime()) continue;
      const [, action, secondsText] = event.note.split(':');
      const seconds = Number(secondsText);
      if (action === 'START' && Number.isFinite(seconds) && seconds > 0) {
        warmup = { startedAt: event.createdAt, seconds };
      } else if (action === 'END') {
        warmup = null;
      }
    }
    return warmup;
  }

  /**
   * 只识别裁判手动按下的暂停。旧的 11 分技术暂停 / 局间休息事件保留在历史里，
   * 但不再参与「是否暂停」的判断，避免老场次被卡住。
   */
  private decodeMatchPauseNote(note?: string | null): {
    action: 'START' | 'END';
    kind: 'manual';
    reason: string | null;
  } | null {
    if (!note?.startsWith(MATCH_PAUSE_NOTE_PREFIX)) return null;
    const [, action, ...reasonParts] = note.split(':');
    if (action !== 'START' && action !== 'END') return null;
    return {
      action,
      kind: 'manual',
      reason: reasonParts.join(':') || null,
    };
  }

  /**
   * 展示用的「哪一队在屏幕左侧」。
   * 每局结束双方就要换边，所以第 N 局的初始左右是 (N-1) 次隐性换边；
   * 开赛时裁判选的初始半场、以及比赛中手动点的「交换场地」都来自显式事件。
   * 自定义分数（autoEndChanges=false）每局结束不自动换边，只认显式事件。
   */
  private computeCourtDisplayState(
    events: Array<{ note: string | null }>,
    currentGameNo = 1,
    autoEndChanges = true,
  ): CourtDisplayState {
    const swapCount = events.filter((event) => this.decodeCourtSwapNote(event.note) !== null).length;
    const endChanges = autoEndChanges ? Math.max(0, currentGameNo - 1) : 0;
    const swapped = (swapCount + endChanges) % 2 === 1;
    return {
      side1CourtSide: swapped ? 'right' : 'left',
      side2CourtSide: swapped ? 'left' : 'right',
      swapCount,
    };
  }

  private encodeCourtSwapNote(gameNo: number) {
    return `${COURT_SWAP_NOTE_PREFIX}${gameNo}`;
  }

  private decodeCourtSwapNote(note?: string | null) {
    if (!note?.startsWith(COURT_SWAP_NOTE_PREFIX)) return null;
    return Number(note.slice(COURT_SWAP_NOTE_PREFIX.length)) || null;
  }

  private decodeCourtKeepNote(note?: string | null) {
    if (!note?.startsWith(COURT_KEEP_NOTE_PREFIX)) return null;
    return Number(note.slice(COURT_KEEP_NOTE_PREFIX.length)) || null;
  }

  /** 这场比赛实际生效的规则（含分阶段规则）是不是自定义分数；前台大屏据此决定每局结束是否自动换边。 */
  usesCustomScoring(match: MatchScoringInput) {
    return this.isCustomScoring(this.resolveMatchScoring(match));
  }

  /** 用了自定义每局分数、封顶分或局数，就算自定义分数（与裁判端「自定义：…」的显示一致）。 */
  private isCustomScoring(config: { customGamePoint?: number | null; customGameCap?: number | null; customGamesToWin?: number | null }) {
    return Boolean(config.customGamePoint || config.customGameCap || config.customGamesToWin);
  }

  private encodeFaultNote(faultType: string, playerIndex?: PlayerIndex) {
    return JSON.stringify({
      kind: FAULT_NOTE_PREFIX,
      faultType,
      playerIndex: playerIndex ?? null,
    });
  }

  private encodeCardNote(cardType: 'yellow' | 'red' | 'black', playerIndex?: PlayerIndex, reason?: string | null) {
    return JSON.stringify({
      kind: CARD_NOTE_PREFIX,
      cardType,
      playerIndex: playerIndex ?? null,
      reason: reason ?? null,
    });
  }

  private async assertCurrentReferee(tx: Prisma.TransactionClient, matchId: string, user: AuthUser) {
    if (hasPermission(user, 'SCORING')) return;
    const [match] = await tx.$queryRaw<Array<{ refereeId: string | null; refereeClaimExpiresAt: Date | null }>>`
      SELECT refereeId, refereeClaimExpiresAt FROM \`Match\` WHERE id = ${matchId} FOR UPDATE
    `;
    if (match?.refereeId !== user.id) {
      throw new ForbiddenException('执裁账号已变化，请返回场地列表');
    }
    if (match.refereeClaimExpiresAt && match.refereeClaimExpiresAt <= new Date()) {
      throw new ForbiddenException('本场执裁已超时，请返回场地列表重新接手');
    }
  }

  private async prepareRefereeMutation(
    tx: Prisma.TransactionClient,
    matchId: string,
    user: AuthUser,
    options: Parameters<TeamCompetitionsService['prepareScoring']>[2],
  ) {
    await this.teamCompetitionsService.prepareScoring(tx, matchId, options);
    await this.assertCurrentReferee(tx, matchId, user);
  }

  private async createRefereeEvent(matchId: string, user: AuthUser, event: RefereeEvent) {
    if (hasPermission(user, 'SCORING')) {
      return this.prisma.matchEvent.create({ data: { matchId, ...event } });
    }
    return this.prisma.$transaction(async tx => {
      await this.assertCurrentReferee(tx, matchId, user);
      return tx.matchEvent.create({ data: { matchId, ...event } });
    });
  }

  private async ensureMatchAccess(matchId: string, user: AuthUser) {
    const match = await this.prisma.match.findUnique({
      where: { id: matchId },
      include: {
        event: { select: { tournamentId: true } },
        teamMatch: { select: { teamCompetition: { select: { tournamentId: true, format: true } } } },
      },
    });
    if (!match) throw new NotFoundException('场次不存在');
    if (!hasPermission(user, 'SCORING')) {
      const isChase = (match.teamMatch as any)?.teamCompetition?.format === 'CHASE';
      if (!isChase && match.teamMatchId && (!match.lineupLocked || !match.side1Id || !match.side2Id)) {
        throw new NotFoundException('双方出场名单尚未填齐并锁定，比赛暂不对裁判开放');
      }
      const tournamentId = match.event?.tournamentId ?? match.teamMatch?.teamCompetition.tournamentId;
      if (!tournamentId) throw new ForbiddenException('该场次未关联赛事');
      await this.requireTournamentAuthorization(tournamentId, user);
    }
    // 赛事还没通过审核时允许查看（页面会提示待审核），记分动作另行拦截。
    if (!hasPermission(user, 'SCORING')) {
      const scopeTournamentId = match.event?.tournamentId ?? match.teamMatch?.teamCompetition.tournamentId;
      const pendingTournament = scopeTournamentId
        ? (await this.prisma.tournament.findUnique({ where: { id: scopeTournamentId }, select: { approvalStatus: true } }))?.approvalStatus !== 'APPROVED'
        : false;
      if (pendingTournament) return;
    }
    if (!hasPermission(user, 'SCORING') && match.refereeId !== user.id) {
      throw new ForbiddenException('无权操作未分配给你的场次');
    }
    if (!hasPermission(user, 'SCORING') && match.refereeClaimExpiresAt && match.refereeClaimExpiresAt <= new Date()
      && (match.status === MatchStatus.PENDING || match.status === MatchStatus.LIVE)) {
      throw new ForbiddenException('本场执裁已超时，请返回场地列表重新接手');
    }
  }

  /**
   * teamLineupOptional：团体赛子项判弃权时不要求填报名单（缺人或整队缺席的一方填不出名单），
   * 双方队伍是否确定由 prepareScoring 的 forfeiting 分支检查。
   */
  private async ensurePlayableMatch(matchId: string, options: { teamLineupOptional?: boolean } = {}): Promise<PlayableMatch> {
    const match = await this.prisma.match.findUnique({
      where: { id: matchId },
      include: PLAYABLE_MATCH_INCLUDE,
    });
    if (!match) throw new NotFoundException('场次不存在');
    if ((!match.side1Id || !match.side2Id) && !(options.teamLineupOptional && match.teamMatchId)) {
      throw new BadRequestException('轮空场次不需要记分');
    }
    return match;
  }

  private async ensureCurrentGame(tx: Prisma.TransactionClient, matchId: string) {
    const current = await tx.game.findFirst({
      where: { matchId, winnerSide: null },
      orderBy: { gameNo: 'asc' },
    });
    if (current) return current;

    const last = await tx.game.findFirst({
      where: { matchId },
      orderBy: { gameNo: 'desc' },
    });
    return tx.game.create({
      data: { matchId, gameNo: (last?.gameNo ?? 0) + 1 },
    });
  }

  private buildServingState(
    games: Array<{ gameNo: number; server: number | null }>,
    events: Array<{
      type: MatchEventType;
      side: number | null;
      gameNo: number | null;
      side1Score: number | null;
      side2Score: number | null;
      note: string | null;
      undoneAt?: Date | null;
    }>,
    currentGameNo: number,
    side1PlayerCount: number,
    side2PlayerCount: number,
  ): ServingState {
    const firstGame = games.find((game) => game.gameNo === 1);
    let state: ServingState | null = null;

    for (const event of events) {
      if (event.type === MatchEventType.SERVE_CHANGE) {
        const parsed = this.decodeServingState(event.note);
        if (parsed) state = parsed;
        continue;
      }
      if (event.type !== MatchEventType.POINT || event.undoneAt || !event.side) continue;
      const gameNo = event.gameNo ?? state?.gameNo ?? 1;
      state = this.ensureServingStateForGame(
        state ??
          this.initialServingState(
            gameNo,
            this.validSide(games.find((game) => game.gameNo === gameNo)?.server) ??
              this.validSide(firstGame?.server) ??
              1,
            1,
          ),
        games,
        gameNo,
      );
      const parsed = this.decodeServingState(event.note);
      if (parsed && parsed.gameNo === gameNo) {
        state = parsed;
      } else if (typeof event.side1Score === 'number' && typeof event.side2Score === 'number') {
        state = this.nextServingState(
          state,
          event.side as 1 | 2,
          event.side1Score,
          event.side2Score,
        );
      }
    }

    const fallbackServer = this.validSide(games.find((game) => game.gameNo === currentGameNo)?.server) ??
      this.validSide(firstGame?.server) ??
      1;
    const currentState = this.ensureServingStateForGame(
      state ?? this.initialServingState(currentGameNo, fallbackServer, 1),
      games,
      currentGameNo,
    );
    return this.sanitizeServingState(currentState, side1PlayerCount, side2PlayerCount);
  }

  private initialServingState(
    gameNo: number,
    servingSide: 1 | 2,
    serverPlayerIndex: PlayerIndex,
    previous?: ServingState | null,
    options?: {
      side1Positions?: Record<CourtSide, PlayerIndex | null>;
      side2Positions?: Record<CourtSide, PlayerIndex | null>;
      receiverPlayerIndex?: PlayerIndex;
      forceServerRight?: boolean;
    },
  ): ServingState {
    const side1Positions = options?.side1Positions
      ? { ...options.side1Positions }
      : previous
      ? { ...previous.side1Positions }
      : ({ left: 2, right: 1 } as Record<CourtSide, PlayerIndex | null>);
    const side2Positions = options?.side2Positions
      ? { ...options.side2Positions }
      : previous
      ? { ...previous.side2Positions }
      : ({ left: 2, right: 1 } as Record<CourtSide, PlayerIndex | null>);
    const positions = servingSide === 1 ? side1Positions : side2Positions;
    if (options?.forceServerRight || this.courtSideOfPlayer(positions, serverPlayerIndex) === null) {
      positions.right = serverPlayerIndex;
      positions.left = serverPlayerIndex === 1 ? 2 : 1;
    }
    const serverCourtSide = this.courtSideOfPlayer(positions, serverPlayerIndex) ?? 'right';
    const receivingSide: 1 | 2 = servingSide === 1 ? 2 : 1;
    const receivingPositions = receivingSide === 1 ? side1Positions : side2Positions;
    // 规则：发球员从本方右（左）发球区发球时，接发球员站的是他自己那一侧的
    // 右（左）发球区 —— 两个同名发球区互为对角。所以这里必须是「同名」而不是「另一侧」。
    const receiverCourtSide = serverCourtSide;
    if (options?.receiverPlayerIndex) {
      // 裁判指定了接发球员时，把接发方整对摆到该站的发球区上，
      // 保证「发球员/接发球员」与左右站位永远自洽。
      receivingPositions[receiverCourtSide] = options.receiverPlayerIndex;
      receivingPositions[this.oppositeCourtSide(receiverCourtSide)] =
        options.receiverPlayerIndex === 1 ? 2 : 1;
    }
    const receiverSlot = receivingPositions[receiverCourtSide] ?? null;
    const receiverFallbackCourt = this.oppositeCourtSide(receiverCourtSide);
    const receiverPlayerIndex = receiverSlot ?? receivingPositions[receiverFallbackCourt] ?? 1;
    return {
      gameNo,
      servingSide,
      serverPlayerIndex,
      serverCourtSide,
      receivingSide,
      receiverPlayerIndex,
      receiverCourtSide: receiverSlot ? receiverCourtSide : receiverFallbackCourt,
      side1Positions,
      side2Positions,
    };
  }

  private ensureServingStateForGame(
    state: ServingState,
    games: Array<{ gameNo: number; server: number | null }>,
    gameNo: number,
  ) {
    if (state.gameNo === gameNo) return state;
    const serverSide = this.validSide(games.find((game) => game.gameNo === gameNo)?.server) ??
      state.servingSide ??
      1;
    const serverPlayerIndex = this.playerOnCourtSide(state, serverSide, 'right') ?? 1;
    return this.initialServingState(gameNo, serverSide, serverPlayerIndex, state);
  }

  private nextServingState(
    state: ServingState,
    scoringSide: 1 | 2,
    side1Score: number,
    side2Score: number,
  ): ServingState {
    const next: ServingState = {
      ...state,
      side1Positions: { ...state.side1Positions },
      side2Positions: { ...state.side2Positions },
    };
    const scoringScore = scoringSide === 1 ? side1Score : side2Score;
    const serverCourtSide: CourtSide = scoringScore % 2 === 0 ? 'right' : 'left';

    if (state.servingSide === scoringSide) {
      const positions = scoringSide === 1 ? next.side1Positions : next.side2Positions;
      [positions.left, positions.right] = [positions.right, positions.left];
      next.serverPlayerIndex = state.serverPlayerIndex;
    } else {
      next.servingSide = scoringSide;
      next.serverPlayerIndex = this.playerOnCourtSide(next, scoringSide, serverCourtSide) ?? 1;
    }

    next.serverCourtSide = serverCourtSide;
    next.receivingSide = next.servingSide === 1 ? 2 : 1;
    // 接发球员站本方同名发球区（与发球区互为对角）。
    next.receiverCourtSide = serverCourtSide;
    const receivingPositions = next.receivingSide === 1 ? next.side1Positions : next.side2Positions;
    const receiverSlot = receivingPositions[serverCourtSide] ?? null;
    if (receiverSlot) {
      next.receiverPlayerIndex = receiverSlot;
    } else {
      // 单打：该方只有一个人，站位表里只填了一个区，退回按实际站位取值。
      next.receiverCourtSide =
        this.courtSideOfPlayer(receivingPositions, 1) ?? this.oppositeCourtSide(serverCourtSide);
      next.receiverPlayerIndex = receivingPositions[next.receiverCourtSide] ?? 1;
    }
    return next;
  }

  private playerOnCourtSide(state: ServingState, side: 1 | 2, courtSide: CourtSide) {
    const positions = side === 1 ? state.side1Positions : state.side2Positions;
    return positions[courtSide] ?? null;
  }

  private courtSideOfPlayer(positions: Record<CourtSide, PlayerIndex | null>, playerIndex: PlayerIndex) {
    if (positions.left === playerIndex) return 'left';
    if (positions.right === playerIndex) return 'right';
    return null;
  }

  private oppositeCourtSide(courtSide: CourtSide): CourtSide {
    return courtSide === 'left' ? 'right' : 'left';
  }

  private sanitizeServingState(state: ServingState, side1PlayerCount: number, side2PlayerCount: number) {
    const side1Positions = this.sanitizePositions(state.side1Positions, side1PlayerCount);
    const side2Positions = this.sanitizePositions(state.side2Positions, side2PlayerCount);
    const sanitized: ServingState = {
      ...state,
      serverPlayerIndex: state.serverPlayerIndex === 2 && this.sidePlayerCountForSide(state.servingSide, side1PlayerCount, side2PlayerCount) < 2
        ? 1
        : state.serverPlayerIndex,
      receiverPlayerIndex: state.receiverPlayerIndex === 2 && this.sidePlayerCountForSide(state.receivingSide, side1PlayerCount, side2PlayerCount) < 2
        ? 1
        : state.receiverPlayerIndex,
      side1Positions,
      side2Positions,
    };
    // 早期版本按「另一侧发球区」找接发球员，历史备注里存的是错的人。
    // 只要接发方有人在同名发球区上，就以站位为准重算，让老场次读取时自动纠正。
    if (
      sanitized.serverCourtSide &&
      (sanitized.receivingSide === 1 || sanitized.receivingSide === 2)
    ) {
      const receivingPositions = sanitized.receivingSide === 1 ? side1Positions : side2Positions;
      const candidate = receivingPositions[sanitized.serverCourtSide] ?? null;
      if (candidate) {
        sanitized.receiverPlayerIndex = candidate;
        sanitized.receiverCourtSide = sanitized.serverCourtSide;
      }
    }
    return sanitized;
  }

  private sanitizePositions(positions: Record<CourtSide, PlayerIndex | null>, playerCount: number) {
    const hasSecondPlayer = playerCount > 1;
    return {
      left: positions.left === 2 && !hasSecondPlayer ? null : positions.left,
      right: positions.right === 2 && !hasSecondPlayer ? null : positions.right,
    };
  }

  private sidePlayerCount(side?: { players?: unknown[] } | null) {
    return Math.max(1, side?.players?.length ?? 1);
  }

  private sidePlayerCountForSide(side: 1 | 2 | null, side1PlayerCount: number, side2PlayerCount: number) {
    if (side === 1) return side1PlayerCount;
    if (side === 2) return side2PlayerCount;
    return 0;
  }

  private validSide(value?: number | null): 1 | 2 | null {
    return value === 1 || value === 2 ? value : null;
  }

  private encodeServingState(state: ServingState) {
    return [
      SERVING_STATE_NOTE_PREFIX,
      state.gameNo,
      this.encodeSideValue(state.servingSide),
      this.encodePlayerValue(state.serverPlayerIndex),
      this.encodeCourtSideValue(state.serverCourtSide),
      this.encodeSideValue(state.receivingSide),
      this.encodePlayerValue(state.receiverPlayerIndex),
      this.encodeCourtSideValue(state.receiverCourtSide),
      this.encodePlayerValue(state.side1Positions.left),
      this.encodePlayerValue(state.side1Positions.right),
      this.encodePlayerValue(state.side2Positions.left),
      this.encodePlayerValue(state.side2Positions.right),
      this.encodeServeSourceValue(state.source),
    ].join('|');
  }

  private decodeServingState(note?: string | null): ServingState | null {
    if (!note) return null;
    if (note.startsWith(SERVING_STATE_NOTE_PREFIX)) {
      const [
        ,
        gameNoText,
        servingSideText,
        serverPlayerText,
        serverCourtText,
        receivingSideText,
        receiverPlayerText,
        receiverCourtText,
        side1LeftText,
        side1RightText,
        side2LeftText,
        side2RightText,
        sourceText,
      ] = note.split('|');
      return {
        gameNo: Number(gameNoText) || 1,
        servingSide: this.decodeSideValue(servingSideText),
        serverPlayerIndex: this.decodePlayerValue(serverPlayerText),
        serverCourtSide: this.decodeCourtSideValue(serverCourtText),
        receivingSide: this.decodeSideValue(receivingSideText),
        receiverPlayerIndex: this.decodePlayerValue(receiverPlayerText),
        receiverCourtSide: this.decodeCourtSideValue(receiverCourtText),
        side1Positions: {
          left: this.decodePlayerValue(side1LeftText),
          right: this.decodePlayerValue(side1RightText),
        },
        side2Positions: {
          left: this.decodePlayerValue(side2LeftText),
          right: this.decodePlayerValue(side2RightText),
        },
        source: this.decodeServeSourceValue(sourceText),
      };
    }
    try {
      const parsed = JSON.parse(note) as { refereeServingState?: Partial<ServingState> };
      const state = parsed.refereeServingState;
      if (!state) return null;
      const servingSide = this.validSide(state.servingSide);
      const serverPlayerIndex = state.serverPlayerIndex === 1 || state.serverPlayerIndex === 2
        ? state.serverPlayerIndex
        : null;
      const serverCourtSide = state.serverCourtSide === 'left' || state.serverCourtSide === 'right'
        ? state.serverCourtSide
        : null;
      const receivingSide = this.validSide(state.receivingSide);
      const receiverPlayerIndex = state.receiverPlayerIndex === 1 || state.receiverPlayerIndex === 2
        ? state.receiverPlayerIndex
        : null;
      const receiverCourtSide = state.receiverCourtSide === 'left' || state.receiverCourtSide === 'right'
        ? state.receiverCourtSide
        : null;
      return {
        gameNo: typeof state.gameNo === 'number' ? state.gameNo : 1,
        servingSide,
        serverPlayerIndex,
        serverCourtSide,
        receivingSide,
        receiverPlayerIndex,
        receiverCourtSide,
        side1Positions: this.normalizePositions(state.side1Positions),
        side2Positions: this.normalizePositions(state.side2Positions),
        source: state.source === 'system' ? 'system' : 'referee',
      };
    } catch {
      return null;
    }
  }

  private encodeSideValue(value: 1 | 2 | null) {
    return value === 1 || value === 2 ? String(value) : '0';
  }

  private decodeSideValue(value?: string): 1 | 2 | null {
    return value === '1' ? 1 : value === '2' ? 2 : null;
  }

  private encodePlayerValue(value: PlayerIndex | null) {
    return value === 1 || value === 2 ? String(value) : '0';
  }

  private decodePlayerValue(value?: string): PlayerIndex | null {
    return value === '1' ? 1 : value === '2' ? 2 : null;
  }

  private encodeCourtSideValue(value: CourtSide | null) {
    return value === 'left' ? 'l' : value === 'right' ? 'r' : '0';
  }

  private decodeCourtSideValue(value?: string): CourtSide | null {
    return value === 'l' ? 'left' : value === 'r' ? 'right' : null;
  }

  private encodeServeSourceValue(value?: ServeSource | null) {
    return value === 'system' ? 'sys' : value === 'referee' ? 'ref' : '0';
  }

  /** 老备注没有第 13 段，一律按「裁判已确认」处理，避免历史场次全部弹出核对提示。 */
  private decodeServeSourceValue(value?: string): ServeSource {
    return value === 'sys' ? 'system' : 'referee';
  }

  private normalizePositions(value?: Partial<Record<CourtSide, unknown>>) {
    const left = value?.left === 1 || value?.left === 2 ? value.left : 2;
    const right = value?.right === 1 || value?.right === 2 ? value.right : 1;
    return { left, right } as Record<CourtSide, PlayerIndex | null>;
  }

  private resolveGameWinner(
    side1Score: number,
    side2Score: number,
    rule: ScoringRule,
    mode: ScoringMode,
    eventOverrides?: {
      customGamePoint?: number | null;
      customGameCap?: number | null;
      customGamesToWin?: number | null;
    } | null,
  ) {
    const { target, cap } = this.ruleConfig(rule, eventOverrides);
    if (this.sideWinsGame(side1Score, side2Score, target, cap, mode)) return 1;
    if (this.sideWinsGame(side2Score, side1Score, target, cap, mode)) return 2;
    return null;
  }

  private sideWinsGame(
    score: number,
    opponentScore: number,
    target: number,
    cap: number,
    mode: ScoringMode,
  ) {
    if (mode === ScoringMode.STANDARD_GOLDEN) return score >= target;
    return score >= target && (score - opponentScore >= 2 || score >= cap);
  }

  private resolveMatchWinner(
    games: Array<{ winnerSide: number | null }>,
    rule: ScoringRule,
    eventOverrides?: {
      customGamePoint?: number | null;
      customGameCap?: number | null;
      customGamesToWin?: number | null;
    } | null,
  ) {
    const { gamesToWin } = this.ruleConfig(rule, eventOverrides);
    const side1Wins = games.filter((game) => game.winnerSide === 1).length;
    const side2Wins = games.filter((game) => game.winnerSide === 2).length;
    if (side1Wins >= gamesToWin) return 1;
    if (side2Wins >= gamesToWin) return 2;
    return null;
  }

  /**
   * 小组循环 + 交叉排位赛专用：当某单项的全部小组赛（roundNo = 0）都结束后，
   * 按各组名次自动填充排位赛占位场——第 k 场 = A 组第 k 名 vs B 组第 k 名。
   * 仅填充尚未开打（PENDING）的排位赛；某组缺第 k 名时另一组轮空直接晋级。
   */
  private async fillPlayoffMatchesIfReady(
    tx: Prisma.TransactionClient,
    eventId: string | null,
  ) {
    if (!eventId) return;
    const event = await tx.event.findUnique({
      where: { id: eventId },
      select: { format: true },
    });
    if (event?.format !== Format.GROUP_PLUS_PLAYOFF) return;

    const groupMatches = await tx.match.findMany({
      where: { eventId, roundNo: 0 },
      include: { games: true },
    });
    if (!groupMatches.length) return;
    const allSettled = groupMatches.every(
      (m) => m.status === MatchStatus.COMPLETED || m.status === MatchStatus.CANCELLED,
    );
    if (!allSettled) return;

    const playoffMatches = await tx.match.findMany({
      where: { eventId, roundNo: 1, round: { startsWith: 'P' }, status: MatchStatus.PENDING },
      orderBy: { matchNo: 'asc' },
    });
    if (!playoffMatches.length) return;

    const rankedByGroup = this.computeGroupRanking(groupMatches);
    const codes = [...rankedByGroup.keys()].sort();
    const groupA = rankedByGroup.get(codes[0]) ?? [];
    const groupB = rankedByGroup.get(codes[1]) ?? [];

    for (const pm of playoffMatches) {
      const aId = groupA[pm.matchNo - 1] ?? null;
      const bId = groupB[pm.matchNo - 1] ?? null;
      // 某组缺第 k 名（两组人数不等）：另一组的第 k 名轮空，直接获得该名次段高位。
      const walkoverWinner = aId && !bId ? 1 : bId && !aId ? 2 : null;
      await tx.match.update({
        where: { id: pm.id },
        data: {
          side1Id: aId,
          side2Id: bId,
          ...(walkoverWinner
            ? { status: MatchStatus.COMPLETED, winnerSide: walkoverWinner, finishedAt: new Date() }
            : {}),
        },
      });
    }
  }

  /** 按组统计组内循环战绩（胜场→净小分→负场），返回每组按名次排序的选手 id 列表。 */
  private computeGroupRanking(
    groupMatches: Array<{
      round: string;
      side1Id: string | null;
      side2Id: string | null;
      status: MatchStatus;
      winnerSide: number | null;
      games: Array<{ side1Score: number; side2Score: number }>;
    }>,
  ): Map<string, string[]> {
    type Stat = { id: string; wins: number; losses: number; gameDiff: number };
    const groups = new Map<string, Map<string, Stat>>();
    const ensure = (code: string, id: string) => {
      let group = groups.get(code);
      if (!group) {
        group = new Map();
        groups.set(code, group);
      }
      let stat = group.get(id);
      if (!stat) {
        stat = { id, wins: 0, losses: 0, gameDiff: 0 };
        group.set(id, stat);
      }
      return stat;
    };

    for (const m of groupMatches) {
      if (!m.side1Id || !m.side2Id) continue;
      const a = ensure(m.round, m.side1Id);
      const b = ensure(m.round, m.side2Id);
      if (m.status === MatchStatus.COMPLETED && m.winnerSide) {
        if (m.winnerSide === 1) {
          a.wins += 1;
          b.losses += 1;
        } else {
          b.wins += 1;
          a.losses += 1;
        }
        for (const game of m.games) {
          a.gameDiff += game.side1Score - game.side2Score;
          b.gameDiff += game.side2Score - game.side1Score;
        }
      }
    }

    const ranked = new Map<string, string[]>();
    for (const [code, members] of groups) {
      const sorted = [...members.values()].sort(
        (x, y) => y.wins - x.wins || y.gameDiff - x.gameDiff || x.losses - y.losses,
      );
      ranked.set(
        code,
        sorted.map((stat) => stat.id),
      );
    }
    return ranked;
  }

  /**
   * 标准小组循环+淘汰(GROUP_PLUS_KNOCKOUT_STD)专用：小组赛(roundNo=0)全部完赛后，
   * 按《羽毛球竞赛规则2023》官方名次规则取各组前 N 名；出线超过 8 人时按 placeGroupQualifiers
   * 编入单淘汰签表并落库（轮空优先给小组第 1 名，同组第 1、2 名分在上下半区，与对阵骨架同一排法）；
   * 之后的晋级推进沿用 advanceSingleEliminationWinner。出线不超过 8 人走抽签编排页的 A-H 第二阶段；
   * 例外：每组只出 1 人（qualifiersPerGroup ≤ 1）没有交叉可言，出线 2 人起就直接生成单淘汰。
   * 幂等：已存在淘汰赛场次(roundNo>=1)时直接返回，避免重复生成。
   */
  private async fillGroupKnockoutIfReady(
    tx: Prisma.TransactionClient,
    eventId: string | null,
  ) {
    if (!eventId) return;
    const event = await tx.event.findUnique({
      where: { id: eventId },
      select: { format: true, qualifiersPerGroup: true },
    });
    if (event?.format !== Format.GROUP_PLUS_KNOCKOUT_STD) return;
    // 已经用 A-H 第二阶段编排过的项目不要另建一套单淘汰，避免两套对阵并存。
    const hasSecondStage = await tx.secondStage.findUnique({ where: { eventId }, select: { id: true } });
    if (hasSecondStage) return;

    const existingKnockout = await tx.match.findMany({ where: { eventId, roundNo: { gte: 1 } } });
    // 清空成绩后保留空的淘汰赛骨架。等小组赛重新打完后，
    // 再把原来的记录填回去；已经有数据的淘汰赛树保持不动。
    if (existingKnockout.some(match => match.side1Id || match.side2Id || match.status !== MatchStatus.PENDING)) return;

    const groupMatches = await tx.match.findMany({
      where: { eventId, roundNo: 0 },
      include: { games: true },
    });
    if (!groupMatches.length) return;
    const allSettled = groupMatches.every(
      (m) => m.status === MatchStatus.COMPLETED || m.status === MatchStatus.CANCELLED,
    );
    if (!allSettled) return;

    const rankedByGroup = this.computeOfficialGroupRanking(groupMatches);
    const qualifiersPerGroup = Math.max(1, event.qualifiersPerGroup ?? 2);

    const groupCodes = [...rankedByGroup.keys()].sort((a, b) => this.groupNameCompare(a, b));
    const qualifiers = groupCodes.flatMap((group) =>
      (rankedByGroup.get(group) ?? [])
        .slice(0, qualifiersPerGroup)
        .map((entrantId, index) => ({ group, rank: index + 1, entrant: entrantId })),
    );
    if (qualifiers.length < 2) return;
    // 每组只出 1 人时没有 A1-B2 这类交叉，出线人数 ≤ 8 也直接按种子生成单淘汰：
    // 轮空优先给小组第 1，4 人以上才有季军赛，3 人时季军由半决赛负方决定。
    if (qualifiers.length <= 8 && qualifiersPerGroup > 1) return;

    const slots = placeGroupQualifiers(groupCodes, qualifiers);
    const drafts = this.buildEliminationDrafts(slots);
    await this.createKnockoutMatches(tx, eventId, drafts);
    // 出线超过 8 人时系统只能生成单淘汰，名次最多到第 4。这里把下半区 5-8 名
    // 四场空赛一并建好：四分之一决赛的负方会自动填进 5-8 名半决赛。
    await this.ensureLowerPlayoffMatches(tx, eventId);
  }

  /** 八签淘汰赛建好后补 5-8 名次赛骨架（幂等：已存在就跳过）。 */
  private async ensureLowerPlayoffMatches(tx: Prisma.TransactionClient, eventId: string) {
    const quarters = await tx.match.findMany({
      where: { eventId, round: 'QF' },
      select: { id: true },
    });
    if (quarters.length !== 4) return;
    const existing = await tx.match.findFirst({ where: { eventId, roundNo: 90 } });
    if (existing) return;
    const event = await tx.event.findUnique({
      where: { id: eventId },
      select: { defaultMatchMinutes: true, tournament: { select: { defaultMatchMinutes: true } } },
    });
    const minutes = event?.defaultMatchMinutes ?? event?.tournament?.defaultMatchMinutes ?? 45;
    await tx.match.createMany({
      data: [
        { eventId, round: 'P5-8名半决赛', roundNo: 90, matchNo: 1, status: MatchStatus.PENDING, durationMinutes: minutes },
        { eventId, round: 'P5-8名半决赛', roundNo: 90, matchNo: 2, status: MatchStatus.PENDING, durationMinutes: minutes },
        { eventId, round: 'P5-6名决赛', roundNo: 91, matchNo: 1, status: MatchStatus.PENDING, durationMinutes: minutes },
        { eventId, round: 'P7-8名决赛', roundNo: 91, matchNo: 2, status: MatchStatus.PENDING, durationMinutes: minutes },
      ],
    });
  }

  /**
   * 官方名次规则(《羽毛球竞赛规则2023》1.3)：
   * 胜场 → 相互胜负 → 净胜局 → 净胜分 → 抽签。
   * 采用「分桶递归」实现官方的级联逻辑：两人并列时先看相互胜负，三人及以上
   * 并列时先比净胜局/净胜分，缩小到两人再看相互胜负，最终仍相等以稳定序代替抽签。
   */
  private computeOfficialGroupRanking(
    groupMatches: Array<{
      round: string;
      side1Id: string | null;
      side2Id: string | null;
      status: MatchStatus;
      winnerSide: number | null;
      games: Array<{ side1Score: number; side2Score: number; winnerSide: number | null }>;
    }>,
  ): Map<string, string[]> {
    type Stat = { id: string; wins: number; netGames: number; netPoints: number };
    const groups = new Map<string, Map<string, Stat>>();
    // 每组的相互胜负：code -> winnerId -> loserId -> 胜场数
    const head = new Map<string, Map<string, Map<string, number>>>();

    const ensureStat = (code: string, id: string) => {
      let g = groups.get(code);
      if (!g) groups.set(code, (g = new Map()));
      let s = g.get(id);
      if (!s) g.set(id, (s = { id, wins: 0, netGames: 0, netPoints: 0 }));
      return s;
    };
    const addHead = (code: string, winnerId: string, loserId: string) => {
      let g = head.get(code);
      if (!g) head.set(code, (g = new Map()));
      let w = g.get(winnerId);
      if (!w) g.set(winnerId, (w = new Map()));
      w.set(loserId, (w.get(loserId) ?? 0) + 1);
    };

    for (const m of groupMatches) {
      if (!m.side1Id || !m.side2Id) continue;
      const a = ensureStat(m.round, m.side1Id);
      const b = ensureStat(m.round, m.side2Id);
      if (m.status !== MatchStatus.COMPLETED || !m.winnerSide) continue;
      let aGames = 0;
      let bGames = 0;
      for (const game of m.games) {
        if (game.winnerSide === 1) aGames += 1;
        else if (game.winnerSide === 2) bGames += 1;
        a.netPoints += game.side1Score - game.side2Score;
        b.netPoints += game.side2Score - game.side1Score;
      }
      a.netGames += aGames - bGames;
      b.netGames += bGames - aGames;
      if (m.winnerSide === 1) {
        a.wins += 1;
        addHead(m.round, m.side1Id, m.side2Id);
      } else {
        b.wins += 1;
        addHead(m.round, m.side2Id, m.side1Id);
      }
    }

    const headBetween = (code: string, x: string, y: string) => {
      const g = head.get(code);
      const xy = g?.get(x)?.get(y) ?? 0;
      const yx = g?.get(y)?.get(x) ?? 0;
      return xy - yx;
    };

    const order = (code: string, members: Stat[], stage: 'wins' | 'netGames' | 'netPoints'): Stat[] => {
      if (members.length <= 1) return members;
      const keyOf = (s: Stat) =>
        stage === 'wins' ? s.wins : stage === 'netGames' ? s.netGames : s.netPoints;
      const sorted = [...members].sort((a, b) => keyOf(b) - keyOf(a));
      const buckets: Stat[][] = [];
      for (const s of sorted) {
        const last = buckets[buckets.length - 1];
        if (last && keyOf(last[0]) === keyOf(s)) last.push(s);
        else buckets.push([s]);
      }
      const nextStage = (bucket: Stat[]): Stat[] =>
        stage === 'wins'
          ? order(code, bucket, 'netGames')
          : stage === 'netGames'
            ? order(code, bucket, 'netPoints')
            : bucket; // 净胜分仍相等：以稳定序代替抽签
      const result: Stat[] = [];
      for (const bucket of buckets) {
        if (bucket.length === 1) {
          result.push(bucket[0]);
        } else if (bucket.length === 2) {
          const h = headBetween(code, bucket[0].id, bucket[1].id);
          if (h > 0) result.push(bucket[0], bucket[1]);
          else if (h < 0) result.push(bucket[1], bucket[0]);
          else result.push(...nextStage(bucket));
        } else {
          result.push(...nextStage(bucket));
        }
      }
      return result;
    };

    const ranked = new Map<string, string[]>();
    for (const [code, members] of groups) {
      ranked.set(code, order(code, [...members.values()], 'wins').map((s) => s.id));
    }
    return ranked;
  }

  private groupNameCompare(a: string, b: string) {
    return this.groupNameSortValue(a) - this.groupNameSortValue(b)
      || a.localeCompare(b, 'zh-CN', { numeric: true });
  }

  /** 字母编号 A=1…Z=26、AA=27；数字编号按数值（2组 在 10组 前）。 */
  private groupNameSortValue(value: string) {
    return groupCodeSortValue(value);
  }

  /** 由签位顺序生成整张单淘汰签表草稿(含轮空直接晋级、季军赛占位)。 */
  private buildEliminationDrafts(slots: Array<string | null>): Array<{
    round: string;
    roundNo: number;
    matchNo: number;
    side1Id: string | null;
    side2Id: string | null;
    status: MatchStatus;
    winnerSide: number | null;
  }> {
    const label = (slotCount: number) => {
      if (slotCount === 2) return 'F';
      if (slotCount === 4) return 'SF';
      if (slotCount === 8) return 'QF';
      return `R${Math.log2(slotCount) - 3}`;
    };
    const entrantCount = slots.filter((id) => id).length;
    const drafts: Array<{
      round: string;
      roundNo: number;
      matchNo: number;
      side1Id: string | null;
      side2Id: string | null;
      status: MatchStatus;
      winnerSide: number | null;
    }> = [];
    let roundNo = 1;
    let current = slots.map((id) => ({ entrantId: id, isPendingWinner: false }));
    while (current.length >= 2) {
      const roundLabel = label(current.length);
      const next: Array<{ entrantId: string | null; isPendingWinner: boolean }> = [];
      for (let i = 0; i < current.length; i += 2) {
        const s1 = current[i];
        const s2 = current[i + 1];
        const id1 = s1?.entrantId ?? null;
        const id2 = s2?.entrantId ?? null;
        const s1Bye = !id1 && !s1?.isPendingWinner;
        const s2Bye = !id2 && !s2?.isPendingWinner;
        const bothByes = s1Bye && s2Bye;
        const hasBye = (Boolean(id1) && s2Bye) || (Boolean(id2) && s1Bye);
        drafts.push({
          round: roundLabel,
          roundNo,
          matchNo: i / 2 + 1,
          side1Id: id1,
          side2Id: id2,
          status: hasBye || bothByes ? MatchStatus.COMPLETED : MatchStatus.PENDING,
          winnerSide: hasBye ? (id1 ? 1 : 2) : null,
        });
        next.push({
          entrantId: hasBye ? (id1 ?? id2) : null,
          isPendingWinner: !hasBye && !bothByes,
        });
      }
      current = next;
      roundNo += 1;
    }
    const finalRoundNo = roundNo - 1;
    if (entrantCount >= 4 && finalRoundNo > 1) {
      drafts.push({
        round: 'BRONZE',
        roundNo: finalRoundNo,
        matchNo: 2,
        side1Id: null,
        side2Id: null,
        status: MatchStatus.PENDING,
        winnerSide: null,
      });
    }
    return drafts;
  }

  private async createKnockoutMatches(
    tx: Prisma.TransactionClient,
    eventId: string,
    drafts: Array<{
      round: string;
      roundNo: number;
      matchNo: number;
      side1Id: string | null;
      side2Id: string | null;
      status: MatchStatus;
      winnerSide: number | null;
    }>,
  ) {
    const event = await tx.event.findUnique({
      where: { id: eventId },
      select: { defaultMatchMinutes: true, tournament: { select: { defaultMatchMinutes: true } } },
    });
    const minutes = event?.defaultMatchMinutes ?? event?.tournament?.defaultMatchMinutes ?? 45;
    for (const draft of drafts) {
      const existing = await tx.match.findFirst({ where: { eventId, roundNo: draft.roundNo, matchNo: draft.matchNo, round: draft.round } });
      const data = {
        round: draft.round,
        roundNo: draft.roundNo,
        matchNo: draft.matchNo,
        side1Id: draft.side1Id,
        side2Id: draft.side2Id,
        status: draft.status,
        winnerSide: draft.winnerSide,
      };
      if (existing) await tx.match.update({ where: { id: existing.id }, data });
      else await tx.match.create({ data: { ...data, eventId, durationMinutes: minutes } });
    }
  }

  private async syncSecondStageFormalMatchResult(
    tx: Prisma.TransactionClient,
    match: {
      id: string;
      eventId: string | null;
      roundNo: number;
      matchNo: number;
      side1Id: string | null;
      side2Id: string | null;
    },
    winnerSide: 1 | 2,
  ) {
    if (!match.eventId || !isSecondStageFormalRoundNo(match.roundNo)) return false;

    const stage = await tx.secondStage.findUnique({
      where: { eventId: match.eventId },
      include: { matches: { orderBy: { matchNo: 'asc' } } },
    });
    if (!stage) return true;

    const stageMatch = stage.matches.find((item) => item.matchNo === match.matchNo);
    if (!stageMatch) return true;

    const games = await tx.game.findMany({
      where: { matchId: match.id },
      orderBy: { gameNo: 'asc' },
    });
    const winnerId = winnerSide === 1 ? match.side1Id : match.side2Id;
    const winnerName =
      winnerSide === 1 ? stageMatch.side1NameSnapshot : stageMatch.side2NameSnapshot;

    await tx.secondStageMatch.update({
      where: { id: stageMatch.id },
      data: {
        score: this.scoreTextFromGames(games),
        status: MatchStatus.COMPLETED,
        winnerSide,
        winnerId,
        winnerNameSnapshot: winnerName,
      },
    });

    await this.secondStageProgress.progress(tx, {
      secondStageId: stage.id,
      eventId: match.eventId,
      rankingLimit: secondStageRankingLimit(stage),
    });
    await tx.secondStage.update({
      where: { id: stage.id },
      data: { updatedBy: 'system' },
    });
    return true;
  }

  private async syncSecondStageFormalMatchCancellation(
    tx: Prisma.TransactionClient,
    match: {
      eventId: string | null;
      roundNo: number;
      matchNo: number;
    },
  ) {
    if (!match.eventId || !isSecondStageFormalRoundNo(match.roundNo)) return false;

    const stage = await tx.secondStage.findUnique({
      where: { eventId: match.eventId },
      include: { matches: { where: { matchNo: match.matchNo } } },
    });
    if (!stage) return true;
    const stageMatch = stage.matches[0];
    if (!stageMatch) return true;

    await tx.secondStageMatch.update({
      where: { id: stageMatch.id },
      data: {
        score: null,
        status: MatchStatus.CANCELLED,
        winnerSide: null,
        winnerId: null,
        winnerNameSnapshot: null,
      },
    });
    await tx.secondStage.update({
      where: { id: stage.id },
      data: { status: SecondStageStatus.CONFIRMED, finishedAt: null, updatedBy: 'system' },
    });
    return true;
  }

  private scoreTextFromGames(games: Array<{ side1Score: number; side2Score: number }>) {
    return games.length
      ? games.map((game) => `${game.side1Score}:${game.side2Score}`).join(' / ')
      : '';
  }

  private async advanceSingleEliminationWinner(
    tx: Prisma.TransactionClient,
    match: {
      eventId: string | null;
      round: string;
      roundNo: number;
      matchNo: number;
      side1Id: string | null;
      side2Id: string | null;
    },
    winnerSide: 1 | 2,
  ) {
    if (!match.eventId || match.roundNo < 1 || isSecondStageFormalRoundNo(match.roundNo)) return;

    const winnerId = winnerSide === 1 ? match.side1Id : match.side2Id;
    const loserId = winnerSide === 1 ? match.side2Id : match.side1Id;
    if (!winnerId) return;

    const nextMatch = await tx.match.findFirst({
      where: {
        eventId: match.eventId,
        roundNo: match.roundNo + 1,
        matchNo: Math.ceil(match.matchNo / 2),
        round: { not: 'BRONZE' },
      },
    });
    if (nextMatch) {
      await this.updatePendingDependentMatch(
        tx,
        nextMatch,
        match.matchNo % 2 === 1 ? 'side1Id' : 'side2Id',
        winnerId,
      );
    }

    // 八签单淘汰：四分之一决赛的负方并入下半区 5-8 名半决赛（预排时已生成空场次）。
    if (match.round === 'QF' && loserId) {
      const playoff = await tx.match.findFirst({
        where: { eventId: match.eventId, roundNo: 90, matchNo: Math.ceil(match.matchNo / 2) },
      });
      if (playoff) {
        const playoffSide = match.matchNo % 2 === 1 ? 'side1Id' : 'side2Id';
        await tx.match.update({
          where: { id: playoff.id },
          data: { [playoffSide]: loserId } as Prisma.MatchUpdateInput,
        });
      }
    }

    if (nextMatch?.round === 'F' && loserId) {
      const bronzeMatch = await tx.match.findFirst({
        where: {
          eventId: match.eventId,
          roundNo: match.roundNo + 1,
          round: 'BRONZE',
        },
      });
      if (bronzeMatch) {
        await this.updatePendingDependentMatch(
          tx,
          bronzeMatch,
          match.matchNo % 2 === 1 ? 'side1Id' : 'side2Id',
          loserId,
        );
      }
    }
  }

  /**
   * 双方弃权后自动把「轮空」传下去：作废的一场没有胜方，若下一轮的另一个来源已经决出，
   * 下一轮就只剩一支队伍，直接判其轮空晋级并把队伍写进再下一轮，避免签表卡在空签位上。
   * 只有当空签位确实来自「双方弃权」时才会触发（PENDING 且只有一侧有队伍）。
   */
  private async advanceByeAfterBothForfeit(
    tx: Prisma.TransactionClient,
    match: { eventId: string | null; round: string; roundNo: number; matchNo: number },
  ) {
    let cursor = { eventId: match.eventId, round: match.round, roundNo: match.roundNo, matchNo: match.matchNo };
    for (let guard = 0; guard < 12; guard += 1) {
      if (!cursor.eventId || cursor.roundNo < 1 || isSecondStageFormalRoundNo(cursor.roundNo)) return;
      const nextMatch = await tx.match.findFirst({
        where: {
          eventId: cursor.eventId,
          roundNo: cursor.roundNo + 1,
          matchNo: Math.ceil(cursor.matchNo / 2),
          round: { not: 'BRONZE' },
        },
      });
      if (!nextMatch || nextMatch.status !== MatchStatus.PENDING) return;
      const winnerSide: 1 | 2 | null = nextMatch.side1Id ? 1 : nextMatch.side2Id ? 2 : null;
      if (!winnerSide) return;

      await tx.match.update({
        where: { id: nextMatch.id },
        data: { status: MatchStatus.COMPLETED, winnerSide, finishedAt: new Date() },
      });
      await tx.matchEvent.create({
        data: {
          matchId: nextMatch.id,
          type: MatchEventType.FORFEIT,
          side: null,
          note: '对手双方弃权，本场轮空晋级',
        },
      });
      await this.advanceSingleEliminationWinner(
        tx,
        {
          eventId: nextMatch.eventId,
          round: nextMatch.round,
          roundNo: nextMatch.roundNo,
          matchNo: nextMatch.matchNo,
          side1Id: nextMatch.side1Id,
          side2Id: nextMatch.side2Id,
        },
        winnerSide,
      );
      cursor = {
        eventId: nextMatch.eventId,
        round: nextMatch.round,
        roundNo: nextMatch.roundNo,
        matchNo: nextMatch.matchNo,
      };
    }
  }

  private async clearSingleEliminationAdvancement(
    tx: Prisma.TransactionClient,
    match: {
      eventId: string | null;
      roundNo: number;
      matchNo: number;
    },
  ) {
    if (!match.eventId || match.roundNo < 1 || isSecondStageFormalRoundNo(match.roundNo)) return;

    const targetSide = match.matchNo % 2 === 1 ? 'side1Id' : 'side2Id';
    const nextMatches = await tx.match.findMany({
      where: {
        eventId: match.eventId,
        roundNo: match.roundNo + 1,
        OR: [
          { matchNo: Math.ceil(match.matchNo / 2), round: { not: 'BRONZE' } },
          { round: 'BRONZE' },
        ],
      },
    });

    for (const nextMatch of nextMatches) {
      await this.updatePendingDependentMatch(tx, nextMatch, targetSide, null);
    }
  }

  /**
   * 晋级 / 撤回晋级：只改下一轮（含季军赛）的签位，不动该场已排好的场地和时间。
   * 赛前是把全部轮次一次排好的；以前这里会顺手清空场地和时间，结果 1/4、半决赛、决赛
   * 一决出人选就从秩序表、对阵表和裁判的场地列表里消失。要调时间请到「场地排程」里调。
   */
  private async updatePendingDependentMatch(
    tx: Prisma.TransactionClient,
    match: { id: string },
    side: 'side1Id' | 'side2Id',
    value: string | null,
  ) {
    await tx.match.update({
      where: { id: match.id },
      data: { [side]: value },
    });
  }

  gamesToWinForMatch(match: MatchScoringInput) {
    const scoring = this.resolveMatchScoring(match);
    return this.ruleConfig(scoring.scoringRule, scoring).gamesToWin;
  }

  /**
   * 解析某场比赛实际生效的计分规则。
   * 生效顺序：具体阶段（半决赛/季军赛/决赛）→ 四强 → 八强/默认。
   * BEFORE_TOP4 是旧两段配置的兼容键。
   */
  resolveMatchScoring(match: MatchScoringInput): MatchScoringConfig {
    const rulesSource = match.event ?? match.teamMatch?.teamCompetition;
    const base: MatchScoringConfig = {
      scoringRule: rulesSource?.scoringRule ?? ScoringRule.TWENTYONE_BO3,
      scoringMode: rulesSource?.scoringMode ?? ScoringMode.CAPPED_30,
      customGamePoint: rulesSource?.customGamePoint ?? null,
      customGameCap: rulesSource?.customGameCap ?? null,
      customGamesToWin: rulesSource?.customGamesToWin ?? null,
      appliedStage: null as string | null,
    };

    const raw = match.event?.stageScoringRules;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;

    const rules = raw as Record<string, unknown>;
    for (const key of this.stageRuleLookupKeys(match)) {
      const resolved = this.resolveStageScoringRule(rules[key], base, key);
      if (resolved) return resolved;
    }

    return base;
  }

  private stageRuleLookupKeys(match: {
    round?: string | null;
    roundNo?: number | null;
    matchNo?: number | null;
  }) {
    const keys: string[] = match.roundNo === 0 ? ['GROUP'] : [];
    const exactStage = this.exactScoringStageKey(match);
    if (exactStage) keys.push(exactStage);
    if (exactStage && ['SF', 'BRONZE', 'F'].includes(exactStage)) keys.push('TOP4');
    if (exactStage === 'QF') keys.push('BEFORE_TOP4');
    if (!exactStage && this.isTop4Match(match)) keys.push('TOP4');
    if (!exactStage && !this.isTop4Match(match)) keys.push('BEFORE_TOP4');
    return [...new Set(keys)];
  }

  private exactScoringStageKey(match: {
    round?: string | null;
    roundNo?: number | null;
    matchNo?: number | null;
  }) {
    // 编排里直接以 QF/SF/BRONZE/F 标记轮次时，优先按文本识别阶段，
    // 不依赖 roundNo ≥ 100 的第二阶段编号约定。
    const roundText = match.round?.trim();
    if (roundText && ["QF", "SF", "BRONZE", "F"].includes(roundText)) return roundText;
    if (
      typeof match.roundNo === 'number' &&
      isSecondStageFormalRoundNo(match.roundNo) &&
      typeof match.matchNo === 'number'
    ) {
      if ([5, 6].includes(match.matchNo)) return 'SF';
      if (match.matchNo === 7) return 'F';
      if (match.matchNo === 8) return 'BRONZE';
      return 'QF';
    }

    const round = match.round?.trim();
    if (!round || round === 'TOP4' || round === 'BEFORE_TOP4') return null;
    if (['QF', 'SF', 'BRONZE', 'F'].includes(round)) return round;
    if (round === '决赛') return 'F';
    if (round === '三四名决赛') return 'BRONZE';
    if (round.startsWith('1-4名')) return 'SF';
    if (round.startsWith('前8') || round.startsWith('5-8名') || round === '五六名决赛' || round === '七八名决赛') {
      return 'QF';
    }
    return null;
  }

  private isTop4Match(match: {
    round?: string | null;
    roundNo?: number | null;
    matchNo?: number | null;
  }) {
    if (
      typeof match.roundNo === 'number' &&
      isSecondStageFormalRoundNo(match.roundNo) &&
      typeof match.matchNo === 'number'
    ) {
      return [5, 6, 7, 8].includes(match.matchNo);
    }

    const round = match.round?.trim();
    if (!round) return false;
    if (['SF', 'BRONZE', 'F'].includes(round)) return true;
    return round === '决赛' || round === '三四名决赛' || round.startsWith('1-4名');
  }

  private resolveStageScoringRule(
    stageRaw: unknown,
    base: MatchScoringConfig,
    appliedStage: string,
  ): MatchScoringConfig | null {
    if (!stageRaw || typeof stageRaw !== 'object' || Array.isArray(stageRaw)) return null;
    const stage = stageRaw as Record<string, unknown>;

    const stageRule =
      typeof stage.scoringRule === 'string' &&
      (Object.values(ScoringRule) as string[]).includes(stage.scoringRule)
        ? (stage.scoringRule as ScoringRule)
        : null;
    const toPositiveInt = (value: unknown) =>
      typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
    const customGamePoint = toPositiveInt(stage.customGamePoint);
    const customGameCap = toPositiveInt(stage.customGameCap);
    const customGamesToWin = toPositiveInt(stage.customGamesToWin);

    if (!stageRule && !customGamePoint) return null;

    return {
      scoringRule: stageRule ?? base.scoringRule,
      // 计分模式（封顶/金球）全单项统一，不按阶段拆分
      scoringMode: base.scoringMode,
      customGamePoint,
      customGameCap,
      customGamesToWin,
      appliedStage,
    };
  }

  private ruleConfig(
    rule: ScoringRule,
    overrides?: {
      customGamePoint?: number | null;
      customGameCap?: number | null;
      customGamesToWin?: number | null;
    } | null,
  ) {
    let base: { target: number; cap: number; gamesToWin: number };
    if (rule === ScoringRule.FIFTEEN_ONE) base = { target: 15, cap: 20, gamesToWin: 1 };
    else if (rule === ScoringRule.FIFTEEN_BO3) base = { target: 15, cap: 20, gamesToWin: 2 };
    else if (rule === ScoringRule.TWENTYONE_BO3) base = { target: 21, cap: 30, gamesToWin: 2 };
    else base = { target: 31, cap: 31, gamesToWin: 2 };

    if (overrides?.customGamePoint && overrides.customGamePoint > 0) {
      base.target = overrides.customGamePoint;
      base.cap = overrides.customGameCap && overrides.customGameCap >= overrides.customGamePoint
        ? overrides.customGameCap
        : overrides.customGamePoint;
    } else if (overrides?.customGameCap && overrides.customGameCap > 0) {
      base.cap = overrides.customGameCap;
    }
    if (overrides?.customGamesToWin && overrides.customGamesToWin > 0) {
      base.gamesToWin = overrides.customGamesToWin;
    }
    return base;
  }

  /** 团体内所有子项（棒）的累计得分。 */
  private async cumulativeForEncounter(teamMatchId: string) {
    const rows = await this.prisma.game.findMany({
      where: { match: { teamMatchId } },
      select: { side1Score: true, side2Score: true },
    });
    return {
      side1: rows.reduce((sum, row) => sum + (row.side1Score ?? 0), 0),
      side2: rows.reduce((sum, row) => sum + (row.side2Score ?? 0), 0),
    };
  }

  /** 追分赛目标分（chaseConfig.target），非追分赛返回 null。 */
  private chaseTargetOf(competition?: { format?: string | null; chaseConfig?: unknown } | null): number | null {
    if (!competition || competition.format !== 'CHASE') return null;
    const raw = (competition.chaseConfig ?? {}) as { target?: number };
    const target = Number(raw.target);
    return Number.isFinite(target) && target > 0 ? target : 55;
  }

  private async hydrateMatchSummary(match: {
    id: string;
    status: MatchStatus;
    winnerSide: number | null;
    round: string;
    roundNo: number;
    matchNo: number;
    side1Id: string | null;
    side2Id: string | null;
    event: {
      type: string;
      scoringRule: ScoringRule;
      tournament: { id: string; name: string; edition: number };
    } | null;
    teamCompetitionItem?: { id: string; eventType: string } | null;
    teamMatchId?: string | null;
    lineupLocked?: boolean;
    teamMatch?: {
      team1?: { id: string; name: string } | null;
      team2?: { id: string; name: string } | null;
      teamCompetition: {
        format?: string | null;
        tournament: { id: string; name: string; edition: number };
      };
    } | null;
    venue: { id: string; name: string } | null;
    scheduledAt: Date | null;
    durationMinutes: number;
    games: Array<{ side1Score: number; side2Score: number; winnerSide: number | null; gameNo: number }>;
  }) {
    const sideMap = await this.resolveSideMap([match.side1Id, match.side2Id]);
    const side1 = match.side1Id ? sideMap.get(match.side1Id) ?? null : null;
    const side2 = match.side2Id ? sideMap.get(match.side2Id) ?? null : null;
    const side1View = side1 ? this.registrationView(side1) : null;
    const side2View = side2 ? this.registrationView(side2) : null;
    const eventType = match.event?.type ?? match.teamCompetitionItem?.eventType ?? 'TEAM_COMPETITION';
    const tournament = match.event?.tournament ?? match.teamMatch?.teamCompetition.tournament ?? null;

    return {
      id: match.id,
      status: match.status,
      winnerSide: match.winnerSide,
      round: match.round,
      roundNo: match.roundNo,
      matchNo: match.matchNo,
      eventType,
      eventTypeLabel: EVENT_TYPE_LABELS[eventType] ?? '团体赛',
      tournament,
      venue: match.venue ? { id: match.venue.id, name: match.venue.name } : null,
      scheduledAt: match.scheduledAt,
      durationMinutes: match.durationMinutes,
      side1: side1View,
      side2: side2View,
      // 团体赛：队伍名始终返回；名单填齐后 side1/side2 才是具体上场球员。
      team1Name: match.teamMatch?.team1?.name ?? null,
      team2Name: match.teamMatch?.team2?.name ?? null,
      side1Name: side1View?.name ?? null,
      side2Name: side2View?.name ?? null,
      lineupPending: Boolean(match.teamMatchId) && !match.lineupLocked,
      // 追分赛（5 棒累计到 55）走专用记分页，裁判端据 teamMatchId 直接跳转。
      teamMatchId: match.teamMatchId ?? null,
      chase: match.teamMatch?.teamCompetition.format === 'CHASE',
      games: match.games,
    };
  }

  private compareRefereeMatchOrder(
    a: {
      status: MatchStatus;
      scheduledAt: Date | null;
      venue: { sortOrder?: number | null; name: string } | null;
      roundNo: number;
      matchNo: number;
      event: { tournament: { edition: number }; type: string } | null;
      teamCompetitionItem?: { eventType: string } | null;
      teamMatch?: { roundNo: number; matchNo: number } | null;
      createdAt: Date;
    },
    b: {
      status: MatchStatus;
      scheduledAt: Date | null;
      venue: { sortOrder?: number | null; name: string } | null;
      roundNo: number;
      matchNo: number;
      event: { tournament: { edition: number }; type: string } | null;
      teamCompetitionItem?: { eventType: string } | null;
      teamMatch?: { roundNo: number; matchNo: number } | null;
      createdAt: Date;
    },
  ) {
    const statusOrder: Record<MatchStatus, number> = {
      [MatchStatus.LIVE]: 0,
      [MatchStatus.PENDING]: 1,
      [MatchStatus.COMPLETED]: 2,
      [MatchStatus.CANCELLED]: 2,
    };
    const statusCompare = statusOrder[a.status] - statusOrder[b.status];
    if (statusCompare !== 0) return statusCompare;

    const aScheduled = a.scheduledAt ? 0 : 1;
    const bScheduled = b.scheduledAt ? 0 : 1;
    if (aScheduled !== bScheduled) return aScheduled - bScheduled;

    const aTime = a.scheduledAt?.getTime() ?? Number.MAX_SAFE_INTEGER;
    const bTime = b.scheduledAt?.getTime() ?? Number.MAX_SAFE_INTEGER;
    if (aTime !== bTime) return aTime - bTime;

    const aVenueOrder = a.venue?.sortOrder ?? Number.MAX_SAFE_INTEGER;
    const bVenueOrder = b.venue?.sortOrder ?? Number.MAX_SAFE_INTEGER;
    if (aVenueOrder !== bVenueOrder) return aVenueOrder - bVenueOrder;

    const venueNameCompare = (a.venue?.name ?? '').localeCompare(b.venue?.name ?? '', 'zh-CN');
    if (venueNameCompare !== 0) return venueNameCompare;

    const aEdition = a.event?.tournament.edition ?? 0;
    const bEdition = b.event?.tournament.edition ?? 0;
    if (aEdition !== bEdition) return bEdition - aEdition;

    const aEventType = a.event?.type ?? a.teamCompetitionItem?.eventType ?? '';
    const bEventType = b.event?.type ?? b.teamCompetitionItem?.eventType ?? '';
    const eventTypeCompare = aEventType.localeCompare(bEventType);
    if (eventTypeCompare !== 0) return eventTypeCompare;

    const aTeamRoundNo = a.teamMatch?.roundNo ?? 0;
    const bTeamRoundNo = b.teamMatch?.roundNo ?? 0;
    if (aTeamRoundNo !== bTeamRoundNo) return aTeamRoundNo - bTeamRoundNo;

    const aTeamMatchNo = a.teamMatch?.matchNo ?? 0;
    const bTeamMatchNo = b.teamMatch?.matchNo ?? 0;
    if (aTeamMatchNo !== bTeamMatchNo) return aTeamMatchNo - bTeamMatchNo;

    if (a.roundNo !== b.roundNo) return a.roundNo - b.roundNo;
    if (a.matchNo !== b.matchNo) return a.matchNo - b.matchNo;
    return a.createdAt.getTime() - b.createdAt.getTime();
  }

  private async resolveSideMap(ids: Array<string | null>) {
    const regularIds = ids.filter((id): id is string => typeof id === 'string' && !id.startsWith('lineup:'));
    const lineupIds = ids.filter((id): id is string => typeof id === 'string' && id.startsWith('lineup:'));
    const regularMap = await this.registrationMap(regularIds);
    const lineupMap = await this.teamCompetitionsService.buildLineupRegistrationMap(lineupIds);
    return new Map<string, any>([...regularMap.entries(), ...lineupMap.entries()]);
  }

  // ---------------------------------------------------------------- 比赛结束签字（电子比分单）

  /**
   * 赛事开启「比赛结束需签字」时，校验裁判端提交的签名并先写到磁盘，等结束比赛的事务里落库。
   * - 裁判账号必须带签名：有胜方时胜方（双打其中一人）和裁判都要签，双方弃权只要裁判签。
   * - 后台管理员的操作（签到台、团体赛管理判弃权等）不带签名时照常结束，不生成比分单。
   * - 赛事没开签字时忽略提交的签名。
   */
  private async prepareScoreSheetSigning(
    match: PlayableMatch,
    user: AuthUser,
    input: MatchSignatureInput | undefined,
    winnerSide: 1 | 2 | null,
  ): Promise<ScoreSheetSigning | null> {
    const sheets = this.scoreSheets;
    if (!sheets) return null;
    const tournamentId = this.tournamentIdForMatch(match);
    if (!tournamentId || !(await sheets.isRequired(tournamentId))) return null;
    const provided = Boolean(input?.refereeSignature || input?.winnerSignature);
    if (!provided) {
      if (user.role === Role.REFEREE) {
        throw new BadRequestException(
          winnerSide
            ? '本赛事要求比赛结束时由胜方选手和裁判签字确认，请完成签字后再提交'
            : '本赛事要求比赛结束时由裁判签字确认，请完成签字后再提交',
        );
      }
      return null;
    }
    const views = await this.resolveSideViews([match.side1Id, match.side2Id]);
    const view1 = match.side1Id ? views.get(match.side1Id) : undefined;
    const view2 = match.side2Id ? views.get(match.side2Id) : undefined;
    const side1 = view1 ? this.toScoreSheetSide(view1) : null;
    const side2 = view2 ? this.toScoreSheetSide(view2) : null;
    const winnerView = winnerSide === 1 ? side1 : winnerSide === 2 ? side2 : null;
    const prepared = await sheets.prepareSignatures(input ?? {}, { required: winnerSide !== null, side: winnerView });
    const sheetId = sheets.createSheetId();
    const files = await sheets.writeSignatureFiles(tournamentId, match.id, sheetId, prepared);
    return { sheetId, tournamentId, prepared, files, side1, side2 };
  }

  /** 跑结束比赛的事务：失败时删掉已写好的签名文件；成功后在后台生成比分单图片。 */
  private async withScoreSheetCleanup<T>(signing: ScoreSheetSigning | null, run: () => Promise<T>): Promise<T> {
    try {
      const result = await run();
      if (signing && this.scoreSheets) void this.scoreSheets.renderAndStore(signing.sheetId);
      return result;
    } catch (error) {
      if (signing && this.scoreSheets) await this.scoreSheets.discardFiles(signing);
      throw error;
    }
  }

  private toScoreSheetSide(view: MatchSideView): ScoreSheetSide {
    return {
      name: view.name,
      teamName: view.teamName ?? null,
      affiliation: view.affiliation ?? null,
      players: view.players.map((player) => ({
        index: player.index,
        name: player.name,
        affiliation: player.affiliation ?? null,
      })),
    };
  }

  private scoreSheetEndType(note: string | null | undefined): ScoreSheetEndType {
    if (note?.startsWith(RETIRE_NOTE_PREFIX)) return 'RETIRE';
    if (note?.startsWith(BLACK_CARD_NOTE_PREFIX)) return 'BLACK_CARD';
    return 'FORFEIT';
  }

  private scoreSheetEndReason(endType: ScoreSheetEndType, note: string | null | undefined) {
    if (endType === 'NORMAL' || !note) return null;
    if (endType === 'RETIRE') return note.slice(RETIRE_NOTE_PREFIX.length) || null;
    if (endType === 'BLACK_CARD') return note.slice(BLACK_CARD_NOTE_PREFIX.length) || null;
    return note;
  }

  private scoreSheetRoundLabel(round: string, roundNo: number) {
    const value = round?.trim();
    if (!value) return '—';
    if (roundNo === 0) return value.endsWith('组') ? value : `${value}组`;
    const fixed: Record<string, string> = {
      F: '决赛',
      SF: '半决赛',
      QF: '1/4 决赛',
      R1: '1/8 决赛',
      R2: '1/16 决赛',
      R3: '1/32 决赛',
      R4: '1/64 决赛',
      BRONZE: '季军赛',
    };
    if (fixed[value]) return fixed[value];
    const knockout = /^R(\d+)$/.exec(value);
    if (knockout) {
      const slots = Number(knockout[1]);
      return slots >= 4 ? `1/${slots / 2} 决赛` : value;
    }
    return value;
  }

  /** 在结束比赛的同一个事务里冻结比分快照（每局比分、逐分过程、双方、时间、裁判），写电子比分单记录。 */
  private async recordScoreSheet(
    tx: Prisma.TransactionClient,
    match: PlayableMatch,
    signing: ScoreSheetSigning,
    user: AuthUser,
    endType: ScoreSheetEndType,
    meta?: ScoreSheetRequestMeta,
  ) {
    const sheets = this.scoreSheets;
    if (!sheets) return;
    const current = await tx.match.findUniqueOrThrow({
      where: { id: match.id },
      select: {
        round: true,
        roundNo: true,
        matchNo: true,
        scheduledAt: true,
        startedAt: true,
        finishedAt: true,
        winnerSide: true,
        forfeitReason: true,
        venue: { select: { name: true } },
      },
    });
    const games = await tx.game.findMany({
      where: { matchId: match.id },
      orderBy: { gameNo: 'asc' },
      select: { gameNo: true, side1Score: true, side2Score: true, winnerSide: true },
    });
    const pointEvents = await tx.matchEvent.findMany({
      where: { matchId: match.id, type: MatchEventType.POINT, undoneAt: null },
      orderBy: { createdAt: 'asc' },
      select: { gameNo: true, side1Score: true, side2Score: true },
    });
    const pauseEvents = await tx.matchEvent.findMany({
      where: { matchId: match.id, type: MatchEventType.TIMEOUT },
      orderBy: { createdAt: 'asc' },
      select: { note: true, createdAt: true },
    });
    const tournament = await tx.tournament.findUnique({
      where: { id: signing.tournamentId },
      select: { id: true, name: true, edition: true },
    });
    const account = await tx.user.findUnique({ where: { id: user.id }, select: { username: true } });
    const refereeName = account?.username ?? user.id;

    const pointsByGame = new Map<number, Array<[number, number]>>();
    for (const event of pointEvents) {
      if (event.gameNo === null || event.side1Score === null || event.side2Score === null) continue;
      const list = pointsByGame.get(event.gameNo) ?? [];
      list.push([event.side1Score, event.side2Score]);
      pointsByGame.set(event.gameNo, list);
    }
    const pauseState = this.computePauseState(pauseEvents, current.finishedAt);
    const eventType = match.event?.type ?? match.teamCompetitionItem?.eventType ?? null;
    const typeLabel = eventType ? EVENT_TYPE_LABELS[eventType] ?? eventType : '团体赛';
    const roundLabel = this.scoreSheetRoundLabel(current.round, current.roundNo);
    // 团体赛名称多半已经带「团体赛」（如「乙组团体赛」），不再重复补一次。
    const teamCompetitionName = match.teamMatch?.teamCompetition.name?.trim() ?? '';
    const teamLabel = teamCompetitionName.includes('团体赛')
      ? teamCompetitionName
      : [teamCompetitionName, '团体赛'].filter(Boolean).join(' · ');
    const eventLabel = match.teamMatch
      ? `${teamLabel} · ${typeLabel}`
      : [match.event?.groupLabel?.trim(), typeLabel].filter(Boolean).join(' · ');
    const matchLabel = match.teamMatch
      ? `${roundLabel} · 团体第 ${match.teamMatch.matchNo} 场 · 第 ${current.matchNo} 项`
      : `${roundLabel} · 第 ${current.matchNo} 场`;
    const winnerSide = current.winnerSide === 1 || current.winnerSide === 2 ? current.winnerSide : null;

    const snapshot: ScoreSheetSnapshot = {
      version: 1,
      tournament: tournament ?? { id: signing.tournamentId, name: '', edition: 1 },
      matchId: match.id,
      eventLabel,
      roundLabel,
      matchLabel,
      matchNo: current.matchNo,
      venue: current.venue?.name ?? null,
      scheduledAt: current.scheduledAt?.toISOString() ?? null,
      startedAt: current.startedAt?.toISOString() ?? null,
      finishedAt: current.finishedAt?.toISOString() ?? null,
      durationSeconds: this.computeActualDurationSeconds(
        current.startedAt,
        current.finishedAt,
        MatchStatus.COMPLETED,
        pauseState,
      ),
      side1: signing.side1,
      side2: signing.side2,
      games: games.map((game) => ({
        gameNo: game.gameNo,
        side1Score: game.side1Score,
        side2Score: game.side2Score,
        winnerSide: game.winnerSide ?? null,
      })),
      side1Games: games.filter((game) => game.winnerSide === 1).length,
      side2Games: games.filter((game) => game.winnerSide === 2).length,
      winnerSide,
      endType,
      endReason: this.scoreSheetEndReason(endType, current.forfeitReason),
      points: [...pointsByGame.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([gameNo, scores]) => ({ gameNo, scores })),
      referee: { id: user.id, name: refereeName },
    };
    await sheets.createRecord(tx, {
      signing,
      matchId: match.id,
      snapshot,
      refereeId: user.id,
      refereeName,
      matchFinishedAt: current.finishedAt,
      signedAt: new Date(),
      meta,
    });
  }

  private async latestScoreSheetSignedAt(matchId: string, status: MatchStatus) {
    if (!this.scoreSheets) return null;
    if (status !== MatchStatus.COMPLETED && status !== MatchStatus.CANCELLED) return null;
    try {
      const sheet = await this.prisma.matchScoreSheet.findFirst({
        where: { matchId, status: ScoreSheetStatus.VALID },
        orderBy: { signedAt: 'desc' },
        select: { signedAt: true },
      });
      return sheet?.signedAt ?? null;
    } catch {
      return null;
    }
  }

  private tournamentIdForMatch(match: {
    event?: { tournamentId: string } | null;
    teamMatch?: { teamCompetition?: { tournamentId: string } | null } | null;
  }): string | null {
    return (
      match.event?.tournamentId ??
      match.teamMatch?.teamCompetition?.tournamentId ??
      null
    );
  }

  private async registrationMap(ids: string[]) {
    const compactIds = [...new Set(ids)];
    if (!compactIds.length) return new Map<string, any>();
    const registrations = await this.prisma.registration.findMany({
      where: { id: { in: compactIds } },
      include: { player1: true, player2: true },
    });
    return new Map(registrations.map((registration) => [registration.id, registration]));
  }

  private registrationView(registration: any): MatchSideView {
    const players = registration.players?.length
      ? registration.players
      : [
          registration.player1
            ? {
                id: registration.player1.id,
                name: registration.player1.name,
                affiliation: registration.player1.affiliation,
                gender: registration.player1.gender,
              }
            : null,
          registration.player2
            ? {
                id: registration.player2.id,
                name: registration.player2.name,
                affiliation: registration.player2.affiliation,
                gender: registration.player2.gender,
              }
            : null,
        ].filter(Boolean);
    const name = registration.name ?? (registration.player2
      ? `${registration.player1.name} / ${registration.player2.name}`
      : registration.player1?.name ?? registration.name);
    const teamName = registration.teamName?.trim?.() || (players.length > 1 ? registration.name : null);
    const affiliation = registration.affiliation ?? (registration.player2
      ? `${registration.player1.affiliation} / ${registration.player2.affiliation}`
      : registration.player1?.affiliation ?? players[0]?.affiliation ?? null);
    return {
      id: registration.id,
      name,
      teamName,
      players: players.map((player: any, index: number) => ({
        id: player.id ?? `${registration.id}:player-${index + 1}`,
        index: index + 1,
        name: player.name,
          affiliation: player.affiliation ?? null,
        gender: player.gender ?? null,
      })),
      affiliation,
    };
  }

  /**
   * 下半区名次赛推进：5-8 名半决赛的胜者进 5-6 名决赛、负者进 7-8 名决赛；
   * 两场名次决赛结束后写最终名次（5/6、7/8）到报名记录。
   */
  private async advanceLowerPlayoff(
    tx: Prisma.TransactionClient,
    match: {
      eventId: string | null;
      roundNo: number;
      matchNo: number;
      side1Id: string | null;
      side2Id: string | null;
    },
    winnerSide: 1 | 2,
  ) {
    if (!match.eventId) return;
    if (match.roundNo !== 90 && match.roundNo !== 91) return;
    const winnerId = winnerSide === 1 ? match.side1Id : match.side2Id;
    const loserId = winnerSide === 1 ? match.side2Id : match.side1Id;

    if (match.roundNo === 90) {
      const side = match.matchNo === 2 ? 'side2Id' : 'side1Id';
      const fifthMatch = await tx.match.findFirst({ where: { eventId: match.eventId, roundNo: 91, matchNo: 1 } });
      const seventhMatch = await tx.match.findFirst({ where: { eventId: match.eventId, roundNo: 91, matchNo: 2 } });
      if (fifthMatch && winnerId) {
        await tx.match.update({ where: { id: fifthMatch.id }, data: { [side]: winnerId } as Prisma.MatchUpdateInput });
      }
      if (seventhMatch && loserId) {
        await tx.match.update({ where: { id: seventhMatch.id }, data: { [side]: loserId } as Prisma.MatchUpdateInput });
      }
      return;
    }

    const ranks = match.matchNo === 2 ? { win: 7, lose: 8 } : { win: 5, lose: 6 };
    if (winnerId) await tx.registration.update({ where: { id: winnerId }, data: { finalRank: ranks.win } });
    if (loserId) await tx.registration.update({ where: { id: loserId }, data: { finalRank: ranks.lose } });
  }

}
