import { Injectable, Logger, Optional } from '@nestjs/common';
import { Format, MatchEventType, MatchStatus, Prisma, RegistrationStatus, TournamentStatus } from '@prisma/client';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { PrismaService } from '../prisma/prisma.service';
import { TeamCompetitionsService } from '../team-competitions/team-competitions.service';
import { AnnouncementsService } from '../announcements/announcements.service';
import { ScoringGateway } from '../scoring/scoring.gateway';
import { ScoringService } from '../scoring/scoring.service';
import { effectiveTournamentStatus } from '../tournaments/tournament-status';
import { applyFinalRankings, limitRankings, teamStandings } from '../common/final-rankings';
import { tournamentResultsReady } from '../common/tournament-results-ready';
import { hostDisplayLabel, mergeMixRegistrations, mixEventIds } from '../common/event-mix';
import {
  buildKnockoutSkeleton,
  groupSizesFromGroupMatches,
  knockoutPlaceholdersOnly,
} from '../common/knockout-skeleton';
import {
  knockoutPlacements,
  type KnockoutMatchLike,
} from '../common/knockout-placement';
import { VersionedCache } from '../common/versioned-cache';
import { CoalescingRunner } from '../common/coalescing-runner';
import { teamCompetitionLabel } from '../common/team-competition-label';
import { groupCodeSortValue } from '../common/group-code';
import { secondStageRankingLimit } from '../common/second-stage-bracket';

const gzipAsync = promisify(gzip);

const SECOND_STAGE_FORMAL_ROUND_NO_BASE = 100;

// The match shape a public bracket card needs. Shared by the full
// /api/public/brackets build and the per-match bracket:match push so both
// produce byte-identical match views.
const PUBLIC_BRACKET_MATCH_INCLUDE = {
  venue: true,
  referee: { select: { username: true } },
  games: { orderBy: { gameNo: 'asc' } },
  events: {
    where: {
      type: {
        in: [
          MatchEventType.TIMEOUT,
          MatchEventType.MEDICAL_TIMEOUT,
          MatchEventType.WARNING,
          MatchEventType.YELLOW_CARD,
          MatchEventType.FORFEIT,
          MatchEventType.SERVE_CHANGE,
        ],
      },
    },
    orderBy: { createdAt: 'desc' },
  },
} satisfies Prisma.MatchInclude;

// Which events show up in the public brackets. The per-match push applies the
// same rules so it never leaks a match the brackets endpoint would hide.
const PUBLIC_BRACKET_TOURNAMENT_WHERE = {
  isPublished: true,
  isArchived: false,
  approvalStatus: 'APPROVED',
} satisfies Prisma.TournamentWhereInput;

// Every scoring/bracket broadcast invalidates the brackets cache immediately
// (see ScoringGateway.publicDataChanges), so live scores are never delayed.
// This TTL only bounds staleness for edits that don't broadcast (e.g. an admin
// changing a venue), which previously needed a manual page reload anyway.
const BRACKETS_CACHE_TTL_MS = 3_000;

/** A JSON response serialized once and shared by every request. */
export type PublicJsonPayload = { json: string; gzip: Buffer };

/** One data version of the public brackets, plus payloads derived from it. */
type BracketsSnapshot = {
  views: Array<{ tournamentId: string }>;
  tournamentIds: Set<string>;
  // key: tournamentId, or ALL_TOURNAMENTS. Built lazily, dropped with the version.
  payloads: Map<string, Promise<PublicJsonPayload>>;
};

const ALL_TOURNAMENTS = '*';
const UNKNOWN_TOURNAMENT = ''; // matches no view -> shared empty payload

/** bracket:match push body; `match: null` = refetch the tournament instead. */
export type PublicBracketMatchUpdate = {
  tournamentId: string;
  bracketId: string;
  matchId: string;
  match: ReturnType<PublicService['publicBracketMatchView']> | null;
};

async function toJsonPayload(body: unknown): Promise<PublicJsonPayload> {
  const json = JSON.stringify(body);
  return { json, gzip: await gzipAsync(json) };
}

/** 混编主项目的公开视图要用到的并入单项（名称 + 已通过报名）。 */
const PUBLIC_MIX_MEMBERS = {
  select: {
    type: true,
    groupLabel: true,
    registrations: {
      where: { status: RegistrationStatus.APPROVED },
      include: { player1: true, player2: true },
      orderBy: [{ isSeed: 'desc' as const }, { seedRank: 'asc' as const }, { createdAt: 'asc' as const }],
    },
  },
};

const EVENT_TYPE_LABELS: Record<string, string> = {
  MENS_SINGLES: '男子单打',
  WOMENS_SINGLES: '女子单打',
  MENS_DOUBLES: '男子双打',
  WOMENS_DOUBLES: '女子双打',
  MIXED_DOUBLES: '混合双打',
};

const STATUS_LABELS: Record<MatchStatus, string> = {
  PENDING: '未开始',
  LIVE: '进行中',
  COMPLETED: '已结束',
  CANCELLED: '已取消',
};

const TOURNAMENT_STATUS_LABELS: Record<TournamentStatus, '报名中' | '即将开始' | '进行中' | '已结束'> = {
  REGISTRATION_NOT_STARTED: '即将开始',
  REGISTRATION_OPEN: '报名中',
  REGISTRATION_CLOSED: '即将开始',
  ONGOING: '进行中',
  FINISHED: '已结束',
};

function deriveTournamentDisplayStatus(tournament: {
  status: TournamentStatus;
  startDate: Date;
  endDate: Date;
  registrationStartDate: Date | null;
  registrationEndDate: Date | null;
}): '报名中' | '即将开始' | '进行中' | '已结束' {
  return TOURNAMENT_STATUS_LABELS[effectiveTournamentStatus(tournament)];
}

const FORMAT_LABELS: Record<string, string> = {
  SINGLE_ELIMINATION: '单淘汰制',
  GROUP_PLUS_KNOCKOUT_STD: '小组循环+淘汰(标准2023)',
  GROUP_PLUS_KNOCKOUT: '小组赛+淘汰',
  ROUND_ROBIN: '单循环排名赛',
  GROUP_PLUS_PLAYOFF: '小组循环+交叉排位',
  SINGLE_ELIMINATION_PLUS_GROUP_RANKING: '单淘汰+小组赛排位赛',
};

const COURT_SWAP_NOTE_PREFIX = 'COURT_SWAP:';
const COURT_SWAP_REQUIRED_NOTE_PREFIX = 'COURT_SWAP_REQUIRED:';
// 自定义分数的比赛裁判选「不换边」时记的事件，前台最近事件里不显示。
const COURT_KEEP_NOTE_PREFIX = 'COURT_KEEP:';
const RETIRE_NOTE_PREFIX = 'RETIRE:';
const BLACK_CARD_NOTE_PREFIX = 'BLACK_CARD:';
// 赛前练球只给裁判端看，前台的最近事件里不显示。
const WARMUP_NOTE_PREFIX = 'WARMUP:';

type ForfeitKind = 'normal' | 'retire' | 'black_card';

type ForfeitDecode = {
  kind: ForfeitKind;
  reason: string | null;
  label: '弃权' | '退赛' | '黑牌取消资格';
};

type CourtSide = 'left' | 'right';

type StandingRow = {
  id: string;
  name: string;
  affiliation: string;
  groupName: string | null;
  played: number;
  wins: number;
  losses: number;
  gameDiff: number;
};

type RankedStandingRow = StandingRow & {
  rank: number;
  displayName: string;
};

@Injectable()
export class PublicService {
  // /api/public/brackets is ~700KB and ~270ms of CPU to build, and every open
  // bracket / live-screen page refetches it on each scoreboard:update. Sharing
  // one build per data version keeps the cost flat no matter how many watch.
  private readonly bracketsCache = new VersionedCache<BracketsSnapshot>(BRACKETS_CACHE_TTL_MS);
  // 前台团体赛对阵表，按赛事分别缓存；与 brackets 一样在每次计分广播前失效。
  private readonly teamBoardCache = new VersionedCache<Map<string, Promise<PublicJsonPayload>>>(BRACKETS_CACHE_TTL_MS);

  private readonly logger = new Logger(PublicService.name);

  // One bracket:match build per match at a time: pushes for a match go out in
  // order, and a burst of points collapses into at most one extra build.
  private readonly bracketMatchPushes = new CoalescingRunner((error, matchId) =>
    this.logger.warn(`bracket:match push failed for ${matchId}: ${String(error)}`),
  );

  constructor(
    private prisma: PrismaService,
    private teamCompetitionsService: TeamCompetitionsService,
    private announcementsService: AnnouncementsService,
    // Optional so the smoke test can construct the service without Nest.
    @Optional() scoringGateway?: ScoringGateway,
    // 判断一场比赛是否用自定义分数（每局结束不自动换边）；测试里不传时按预设规则处理。
    @Optional() private scoringService?: ScoringService,
  ) {
    if (!scoringGateway) return;
    scoringGateway.publicDataChanges.subscribe(() => {
      this.bracketsCache.invalidate();
      this.teamBoardCache.invalidate();
    });
    // matchChanges fires after the write is committed and broadcast, so the
    // match is read back fresh.
    scoringGateway.matchChanges.subscribe((matchId) => {
      void this.bracketMatchPushes.trigger(matchId, async () => {
        const update = await this.getPublicBracketMatchUpdate(matchId);
        if (update) scoringGateway.emitPublicBracketMatch(update);
      });
    });
  }

  async getLobby() {
    const tournaments = await this.prisma.tournament.findMany({
      where: { isArchived: false, isPublished: true, approvalStatus: 'APPROVED' },
      include: {
        events: {
          include: {
            registrations: {
              where: { status: RegistrationStatus.APPROVED },
              select: { id: true },
            },
          },
        },
        teamCompetitions: {
          where: { isPublished: true },
          include: {
            teams: true,
          },
        },
      },
      orderBy: [{ startDate: 'desc' }, { edition: 'desc' }],
    });

    const competitions = tournaments.map((tournament) => {
      const registeredCount = tournament.events.reduce(
        (sum, event) => sum + event.registrations.length,
        0,
      );
      const teamCompetitionCount = tournament.teamCompetitions.length;

      return {
        id: tournament.id,
        title: tournament.name,
        subtitle: tournament.subtitle,
        status: deriveTournamentDisplayStatus(tournament),
        rawStatus: tournament.status,
        startDate: tournament.startDate.toISOString(),
        endDate: tournament.endDate.toISOString(),
        projects: this.projectLabels(tournament),
        formatText: tournament.formatText,
        description: tournament.description ?? tournament.rules,
        location: tournament.location || '待公布',
        registeredCount,
        teamCompetitionCount,
        teamCount: tournament.teamCompetitions.reduce((sum, item) => sum + item.teams.length, 0),
        cover: tournament.coverImageUrl,
      };
    });
    const publicAnnouncements = await this.announcementsService.findPublished(4);

    return {
      competitions,
      stats: {
        totalCompetitions: competitions.length,
        totalRegistrations: competitions.reduce((sum, item) => sum + item.registeredCount, 0),
        registrationOpen: competitions.filter((item) => item.status === '报名中').length,
        ongoing: competitions.filter((item) => item.status === '进行中').length,
        finished: competitions.filter((item) => item.status === '已结束').length,
      },
      announcements: publicAnnouncements.length
        ? publicAnnouncements
        : this.buildLobbyAnnouncements(competitions),
    };
  }

  async getHome() {
    const publicAnnouncements = await this.announcementsService.findPublished(4);
    const competition =
      (await this.prisma.tournament.findFirst({
        where: { showOnHome: true, isArchived: false, isPublished: true, approvalStatus: 'APPROVED' },
        include: { events: true },
        orderBy: [{ updatedAt: 'desc' }],
      })) ??
      (await this.prisma.tournament.findFirst({
        where: { isArchived: false, isPublished: true, approvalStatus: 'APPROVED' },
        include: { events: true },
        orderBy: [{ edition: 'desc' }],
      }));

    if (!competition) {
      return {
        competition: null,
        stats: { registrations: 0, events: 0, liveMatches: 0, promotedPlayers: 0 },
        schedules: [],
        bracketPreviews: [],
        announcements: publicAnnouncements,
      };
    }

    const eventIds = competition.events.map((event) => event.id);
    const teamCompetitions = await this.teamCompetitionsService.getPublicCompetitions(competition.id);
    const [registrationCount, liveMatches, promotedMatches, scheduleMatches, bracketEvents] =
      await Promise.all([
        this.prisma.registration.count({
          where: { eventId: { in: eventIds }, status: RegistrationStatus.APPROVED },
        }),
        this.prisma.match.count({
          where: { eventId: { in: eventIds }, status: MatchStatus.LIVE },
        }),
        this.prisma.match.count({
          where: {
            eventId: { in: eventIds },
            status: MatchStatus.COMPLETED,
            winnerSide: { not: null },
          },
        }),
        this.prisma.match.findMany({
          where: { eventId: { in: eventIds } },
          include: {
            event: true,
            venue: true,
            referee: { select: { username: true } },
          },
          orderBy: [{ scheduledAt: 'asc' }, { roundNo: 'asc' }, { matchNo: 'asc' }],
          take: 6,
        }),
        this.prisma.event.findMany({
          where: { tournamentId: competition.id },
          include: {
            matches: {
              where: { roundNo: { gt: 0, lt: SECOND_STAGE_FORMAL_ROUND_NO_BASE } },
              orderBy: [{ roundNo: 'asc' }, { matchNo: 'asc' }],
              take: 4,
            },
            registrations: {
              where: { status: RegistrationStatus.APPROVED },
              include: { player1: true, player2: true },
              orderBy: [{ isSeed: 'desc' }, { seedRank: 'asc' }, { createdAt: 'asc' }],
              take: 4,
            },
          },
          take: 2,
        }),
      ]);

    const registrations = await this.prisma.registration.findMany({
      where: {
        id: {
          in: scheduleMatches.flatMap((match) =>
            [match.side1Id, match.side2Id].filter(Boolean) as string[],
          ),
        },
      },
      include: { player1: true, player2: true },
    });
    const registrationMap = new Map(registrations.map((registration) => [registration.id, registration]));

    return {
      competition,
      stats: {
        registrations: registrationCount,
        events: competition.events.length,
        liveMatches,
        promotedPlayers: promotedMatches,
      },
      teamCompetitions,
      schedules: scheduleMatches
        .map((match) => ({
          id: match.id,
          time: (match.scheduledAt ?? match.createdAt).toISOString(),
          event: match.event ? (EVENT_TYPE_LABELS[match.event.type] ?? match.event.type) : '团体赛',
          match: `${this.sideName(match.side1Id, registrationMap)} VS ${this.sideName(match.side2Id, registrationMap)}`,
          court: match.venue?.name ?? '待排场地',
          referee: match.referee?.username ?? null,
          status: STATUS_LABELS[match.status],
        }))
        // 按实际展示的时间（scheduledAt 优先，否则 createdAt）升序，保证前端顺序与显示时间一致。
        // time 为 ISO 8601 UTC 串，字典序即时间序。
        .sort((a, b) => a.time.localeCompare(b.time)),
      bracketPreviews: bracketEvents.map((event) => ({
        id: event.id,
        title: `${EVENT_TYPE_LABELS[event.type] ?? event.type}对阵表`,
        players: event.registrations.map((registration) => this.registrationName(registration)),
      })),
      announcements: publicAnnouncements.length
        ? publicAnnouncements
        : this.buildAnnouncements(competition),
    };
  }

  async getScreen() {
    const competition =
      (await this.prisma.tournament.findFirst({
        where: { showOnHome: true, isArchived: false, isPublished: true, approvalStatus: 'APPROVED' },
        include: { events: true, venues: true },
        orderBy: [{ updatedAt: 'desc' }],
      })) ??
      (await this.prisma.tournament.findFirst({
        where: { isArchived: false, isPublished: true, approvalStatus: 'APPROVED' },
        include: { events: true, venues: true },
        orderBy: [{ edition: 'desc' }],
      }));

    if (!competition) {
      return {
        competition: null,
        stats: {
          registrations: 0,
          events: 0,
          liveMatches: 0,
          completedMatches: 0,
          scheduledMatches: 0,
          venues: 0,
        },
        liveMatches: [],
        upcomingMatches: [],
        recentResults: [],
        eventReports: [],
        generatedAt: new Date().toISOString(),
      };
    }

    const eventIds = competition.events.map((event) => event.id);
    const [
      registrationCount,
      liveMatchCount,
      completedMatchCount,
      scheduledMatchCount,
      liveMatches,
      upcomingMatches,
      recentResults,
      eventReports,
    ] = await Promise.all([
      this.prisma.registration.count({
        where: { eventId: { in: eventIds }, status: RegistrationStatus.APPROVED },
      }),
      this.prisma.match.count({
        where: { eventId: { in: eventIds }, status: MatchStatus.LIVE },
      }),
      this.prisma.match.count({
        where: { eventId: { in: eventIds }, status: MatchStatus.COMPLETED },
      }),
      this.prisma.match.count({
        where: { eventId: { in: eventIds }, scheduledAt: { not: null } },
      }),
      this.prisma.match.findMany({
        where: { eventId: { in: eventIds }, status: MatchStatus.LIVE },
        include: {
          event: true,
          venue: true,
          games: { orderBy: { gameNo: 'asc' } },
          events: {
            where: { type: { in: [MatchEventType.TIMEOUT, MatchEventType.SERVE_CHANGE] } },
            orderBy: { createdAt: 'asc' },
          },
        },
        orderBy: [{ updatedAt: 'desc' }],
        take: 8,
      }),
      this.prisma.match.findMany({
        where: {
          eventId: { in: eventIds },
          status: MatchStatus.PENDING,
        },
        include: {
          event: true,
          venue: true,
          games: { orderBy: { gameNo: 'asc' } },
          events: {
            where: { type: { in: [MatchEventType.TIMEOUT, MatchEventType.SERVE_CHANGE] } },
            orderBy: { createdAt: 'asc' },
          },
        },
        orderBy: [{ scheduledAt: 'asc' }, { roundNo: 'asc' }, { matchNo: 'asc' }],
        take: 64,
      }),
      this.prisma.match.findMany({
        where: { eventId: { in: eventIds }, status: MatchStatus.COMPLETED },
        include: {
          event: true,
          venue: true,
          games: { orderBy: { gameNo: 'asc' } },
          events: {
            where: { type: { in: [MatchEventType.TIMEOUT, MatchEventType.SERVE_CHANGE] } },
            orderBy: { createdAt: 'asc' },
          },
        },
        orderBy: [{ updatedAt: 'desc' }],
        take: 8,
      }),
      this.prisma.event.findMany({
        where: { tournamentId: competition.id },
        include: {
          _count: {
            select: {
              registrations: { where: { status: RegistrationStatus.APPROVED } },
              matches: true,
            },
          },
          matches: {
            where: { status: MatchStatus.COMPLETED },
            include: {
              games: { orderBy: { gameNo: 'asc' } },
            },
            orderBy: [{ updatedAt: 'desc' }],
            take: 1,
          },
        },
        orderBy: { type: 'asc' },
      }),
    ]);

    const upcomingDisplayMatches = [...upcomingMatches]
      .sort(
        (a, b) =>
          (a.scheduledAt?.getTime() ?? Number.MAX_SAFE_INTEGER) -
            (b.scheduledAt?.getTime() ?? Number.MAX_SAFE_INTEGER) ||
          a.roundNo - b.roundNo ||
          a.matchNo - b.matchNo,
      )
      .slice(0, 8);

    const registrationMap = await this.registrationMap([
      ...liveMatches.flatMap((match) => [match.side1Id, match.side2Id]),
      ...upcomingDisplayMatches.flatMap((match) => [match.side1Id, match.side2Id]),
      ...recentResults.flatMap((match) => [match.side1Id, match.side2Id]),
      ...eventReports.flatMap((event) =>
        event.matches.flatMap((match) => [match.side1Id, match.side2Id]),
      ),
    ]);

    return {
      competition: {
        id: competition.id,
        name: competition.name,
        edition: competition.edition,
        subtitle: competition.subtitle,
        location: competition.location,
        status: competition.status,
        statusLabel: deriveTournamentDisplayStatus(competition),
        startDate: competition.startDate.toISOString(),
        endDate: competition.endDate.toISOString(),
        projectText: competition.projectText,
        formatText: competition.formatText,
        coverImageUrl: competition.coverImageUrl,
      },
      stats: {
        registrations: registrationCount,
        events: competition.events.length,
        liveMatches: liveMatchCount,
        completedMatches: completedMatchCount,
        scheduledMatches: scheduledMatchCount,
        venues: competition.venues.length,
      },
      liveMatches: liveMatches.map((match) => this.publicMatchView(match, registrationMap)),
      upcomingMatches: upcomingDisplayMatches.map((match) => this.publicMatchView(match, registrationMap)),
      recentResults: recentResults.map((match) => this.publicMatchView(match, registrationMap)),
      eventReports: eventReports.map((event) => ({
        id: event.id,
        type: event.type,
        typeLabel: EVENT_TYPE_LABELS[event.type] ?? event.type,
        registrations: event._count.registrations,
        matches: event._count.matches,
        latestResult: event.matches[0]
          ? this.publicMatchView(
              {
                ...event.matches[0],
                event,
                venue: null,
              },
              registrationMap,
            )
          : null,
      })),
      generatedAt: new Date().toISOString(),
    };
  }

  async getTeamCompetitions() {
    return {
      teamCompetitions: await this.teamCompetitionsService.getPublicCompetitions(),
    };
  }

  /**
   * 前台对阵表里的团体赛（小组积分榜、团体对阵总比分、子项每局比分）。
   * 每个赛事一份，序列化和压缩一次后共用；同一数据版本最多缓存 100 个赛事，
   * 再多的（多半是乱填的 id）每次现查，不占内存。
   */
  async getTeamBoardPayload(tournamentId: string): Promise<PublicJsonPayload> {
    const payloads = await this.teamBoardCache.get(async () => new Map());
    let payload = payloads.get(tournamentId);
    if (!payload) {
      payload = this.teamCompetitionsService.getPublicBoard(tournamentId)
        .then((teamCompetitions) => toJsonPayload({ teamCompetitions }));
      if (payloads.size < 100) {
        payloads.set(tournamentId, payload);
        payload.catch(() => payloads.delete(tournamentId));
      }
    }
    return payload;
  }

  async getAnnouncements() {
    return {
      announcements: await this.announcementsService.findPublished(50),
    };
  }

  async getAnnouncementPopup() {
    return {
      announcement: await this.announcementsService.findActivePopup(),
    };
  }

  /**
   * /api/public/brackets, optionally narrowed to one tournament. Without a
   * tournamentId the body is exactly what it always was (all brackets).
   * Unknown ids share one empty payload, so arbitrary ids can't grow memory.
   */
  async getBracketsPayload(tournamentId?: string): Promise<PublicJsonPayload> {
    const snapshot = await this.bracketsCache.get(async () => {
      const { brackets } = await this.getBrackets();
      return {
        views: brackets,
        tournamentIds: new Set(brackets.map((view) => view.tournamentId)),
        payloads: new Map(),
      };
    });
    const key = !tournamentId
      ? ALL_TOURNAMENTS
      : snapshot.tournamentIds.has(tournamentId)
        ? tournamentId
        : UNKNOWN_TOURNAMENT;
    let payload = snapshot.payloads.get(key);
    if (!payload) {
      const views = key === ALL_TOURNAMENTS ? snapshot.views : snapshot.views.filter((view) => view.tournamentId === key);
      payload = toJsonPayload({ brackets: views });
      payload.catch(() => snapshot.payloads.delete(key));
      snapshot.payloads.set(key, payload);
    }
    return payload;
  }

  /**
   * The single match exactly as /api/public/brackets would render it, for the
   * bracket:match push. Returns null when the match isn't on any public
   * bracket (team match, unpublished tournament, draw not published), and
   * `match: null` for second-stage matches, which live in a different view:
   * the client refetches that tournament instead.
   */
  async getPublicBracketMatchUpdate(matchId: string): Promise<PublicBracketMatchUpdate | null> {
    const match = await this.prisma.match.findUnique({
      where: { id: matchId },
      include: { ...PUBLIC_BRACKET_MATCH_INCLUDE, event: { include: { tournament: true } } },
    });
    const event = match?.event;
    if (!match || !event || !event.drawPublished) return null;
    const { tournament } = event;
    if (
      tournament.isPublished !== PUBLIC_BRACKET_TOURNAMENT_WHERE.isPublished ||
      tournament.isArchived !== PUBLIC_BRACKET_TOURNAMENT_WHERE.isArchived ||
      tournament.approvalStatus !== PUBLIC_BRACKET_TOURNAMENT_WHERE.approvalStatus
    ) {
      return null;
    }

    const base = { tournamentId: tournament.id, bracketId: event.id, matchId: match.id };
    if (this.isSecondStageFormalMatch(match)) return { ...base, match: null };

    // Same registration set the full build uses: this event's APPROVED entries.
    const sideIds = [match.side1Id, match.side2Id].filter((id): id is string => Boolean(id));
    const registrations = sideIds.length
      ? await this.prisma.registration.findMany({
          where: { id: { in: sideIds }, eventId: { in: await mixEventIds(this.prisma, event.id) }, status: RegistrationStatus.APPROVED },
          include: { player1: true, player2: true },
        })
      : [];
    const registrationMap = new Map<string, any>(registrations.map((item) => [item.id, item]));
    return { ...base, match: this.publicBracketMatchView(match, registrationMap) };
  }

  async getBrackets() {
    const events = await this.prisma.event.findMany({
      where: {
        tournament: PUBLIC_BRACKET_TOURNAMENT_WHERE,
        drawPublished: true,
        matches: { some: { roundNo: { lt: SECOND_STAGE_FORMAL_ROUND_NO_BASE } } },
      },
      include: {
        tournament: true,
        registrations: {
          where: { status: RegistrationStatus.APPROVED },
          include: { player1: true, player2: true },
          orderBy: [{ isSeed: 'desc' }, { seedRank: 'asc' }, { createdAt: 'asc' }],
        },
        mixMembers: PUBLIC_MIX_MEMBERS,
        matches: {
          where: { roundNo: { lt: SECOND_STAGE_FORMAL_ROUND_NO_BASE } },
          include: PUBLIC_BRACKET_MATCH_INCLUDE,
          orderBy: [{ roundNo: 'asc' }, { matchNo: 'asc' }],
        },
        secondStage: {
          include: {
            slots: { orderBy: { sortOrder: 'asc' } },
            matches: { orderBy: { matchNo: 'asc' } },
            rankings: { orderBy: { rank: 'asc' } },
          },
        },
      },
      orderBy: [{ tournament: { startDate: 'desc' } }, { type: 'asc' }],
    });

    return {
      brackets: events.map((event) => this.publicBracketView(mergeMixRegistrations(event))),
    };
  }

  async getHistory() {
    const now = new Date();
    const tournaments = await this.prisma.tournament.findMany({
      where: {
        OR: [{ isArchived: true }, { status: TournamentStatus.FINISHED }, { endDate: { lte: now } }],
      },
      include: {
        events: {
          include: {
            registrations: {
              where: { status: RegistrationStatus.APPROVED },
              include: { player1: true, player2: true },
              orderBy: [{ groupName: 'asc' }, { isSeed: 'desc' }, { seedRank: 'asc' }],
            },
            mixMembers: PUBLIC_MIX_MEMBERS,
            matches: {
              include: {
                venue: true,
                referee: { select: { username: true } },
                games: { orderBy: { gameNo: 'asc' } },
              },
              orderBy: [{ roundNo: 'asc' }, { matchNo: 'asc' }],
            },
            secondStage: {
              include: {
                slots: { orderBy: { sortOrder: 'asc' } },
                rankings: { orderBy: { rank: 'asc' } },
              },
            },
          },
          orderBy: { type: 'asc' },
        },
      },
      orderBy: [{ edition: 'desc' }, { startDate: 'desc' }],
    });

    return {
      tournaments: tournaments.map((tournament) => {
        // 混编：并入单项不单独列出，选手合进主项目一起排名。
        const events = tournament.events.filter((event) => !event.mixHostId).map(mergeMixRegistrations).map((event) => {
          const registrationMap = new Map(
            event.registrations.map((registration) => [registration.id, registration]),
          );
          const matches = event.matches.map((match) =>
            this.publicMatchView(
              {
                ...match,
                event,
              },
              registrationMap,
            ),
          );
          const standings = this.eventStandings(event, registrationMap);

          return {
            id: event.id,
            type: event.type,
            typeLabel: event.mixMembers.length ? hostDisplayLabel(event) : (EVENT_TYPE_LABELS[event.type] ?? event.type),
            format: event.format,
            registrations: event.registrations.map((registration) => ({
              id: registration.id,
              name: this.registrationName(registration),
              affiliation: registration.player2
                ? `${registration.player1.affiliation} / ${registration.player2.affiliation}`
                : registration.player1.affiliation,
              groupName: registration.groupName,
              isSeed: registration.isSeed,
              seedRank: registration.seedRank,
            })),
            standings,
            matches,
          };
        });

        return {
          id: tournament.id,
          name: tournament.name,
          edition: tournament.edition,
          subtitle: tournament.subtitle,
          location: tournament.location,
          startDate: tournament.startDate.toISOString(),
          endDate: tournament.endDate.toISOString(),
          status: tournament.status,
          statusLabel: deriveTournamentDisplayStatus(tournament),
          isArchived: tournament.isArchived,
          stats: {
            events: events.length,
            registrations: events.reduce((sum, event) => sum + event.registrations.length, 0),
            matches: events.reduce((sum, event) => sum + event.matches.length, 0),
            completedMatches: events.reduce(
              (sum, event) =>
                sum + event.matches.filter((match) => match.status === MatchStatus.COMPLETED).length,
              0,
            ),
          },
          events,
        };
      }),
      generatedAt: new Date().toISOString(),
    };
  }

  async getRanking(tournamentId?: string) {
    if (!tournamentId) {
      return {
        tournaments: await this.prisma.tournament.findMany({
          where: { isPublished: true, approvalStatus: 'APPROVED' },
          select: { id: true, name: true },
          orderBy: [{ startDate: 'desc' }, { edition: 'desc' }],
        }),
        generatedAt: new Date().toISOString(),
      };
    }
    const tournaments = await this.prisma.tournament.findMany({
      where: {
        id: tournamentId,
        isPublished: true,
        approvalStatus: 'APPROVED',
      },
      include: {
        teamCompetitions: {
          include: { group: { select: { name: true } }, teams: true, teamMatches: { include: { matches: { include: { games: true } } } } },
          orderBy: { createdAt: 'asc' },
        },
        events: {
          include: {
            registrations: {
              where: { status: RegistrationStatus.APPROVED },
              include: { player1: true, player2: true },
              orderBy: [{ groupName: 'asc' }, { isSeed: 'desc' }, { seedRank: 'asc' }],
            },
            mixMembers: PUBLIC_MIX_MEMBERS,
            matches: {
              include: {
                games: { orderBy: { gameNo: 'asc' } },
              },
              orderBy: [{ roundNo: 'asc' }, { matchNo: 'asc' }],
            },
            secondStage: {
              include: {
                matches: { select: { status: true } },
                slots: { orderBy: { sortOrder: 'asc' } },
                rankings: { orderBy: { rank: 'asc' } },
              },
            },
          },
          orderBy: { type: 'asc' },
        },
      },
      orderBy: [{ startDate: 'desc' }, { edition: 'desc' }],
    });

    return {
      tournaments: tournaments.map((tournament) => {
        if (!tournamentResultsReady(tournament)) {
          return {
            id: tournament.id, name: tournament.name, status: tournament.status,
            rankingsAvailable: false, events: [],
          };
        }
        // 混编：并入单项不单独列出，选手合进主项目一起排名。
        const events = tournament.events.filter((event) => !event.mixHostId).map(mergeMixRegistrations).map((event) => {
          const registrationMap = new Map(
            event.registrations.map((registration) => [registration.id, registration]),
          );
          const standings = this.eventStandings(event, registrationMap);
          const completedMatches = event.matches.filter((match) => match.status === MatchStatus.COMPLETED);
          // 名次默认公示前四名；A-H 第二阶段已定前 6/8 名时以赛制范围为准。
          const stageLimit = event.secondStage ? secondStageRankingLimit(event.secondStage) : null;
          const rankingLimit = stageLimit == null
            ? (event.rankingLimit ?? 4)
            : Math.min(event.rankingLimit ?? Infinity, stageLimit);

          return {
            id: event.id,
            type: event.type,
            typeLabel: event.mixMembers.length ? hostDisplayLabel(event) : (EVENT_TYPE_LABELS[event.type] ?? event.type),
            format: event.format,
            registrations: event.registrations.length,
            matches: event.matches.length,
            completedMatches: completedMatches.length,
            rankingLimit,
            standings: limitRankings(standings, rankingLimit).map((row) => ({
              id: row.id, rank: row.rank, name: row.name,
              teamName: registrationMap.get(row.id)?.teamName ?? null,
            })),
          };
        });

        const teamEvents = tournament.teamCompetitions
          .filter((competition) => competition.isPublished && competition.teams.length > 0)
          .map((competition) => ({
            id: competition.id, type: 'TEAM', typeLabel: teamCompetitionLabel(competition.name, competition.group?.name ?? (competition.entrantType === 'SOCIAL' ? '第三方' : '学生组')),
            format: 'TEAM', registrations: competition.teams.length,
            matches: competition.teamMatches.length,
            completedMatches: competition.teamMatches.filter((match) => match.status === MatchStatus.COMPLETED).length,
            rankingLimit: competition.rankingLimit,
            standings: limitRankings(teamStandings(competition), competition.rankingLimit)
              .map((row) => ({ id: row.id, rank: row.rank, name: row.name, teamName: null })),
          }));
        return {
          id: tournament.id,
          name: tournament.name,
          edition: tournament.edition,
          subtitle: tournament.subtitle,
          location: tournament.location,
          startDate: tournament.startDate.toISOString(),
          endDate: tournament.endDate.toISOString(),
          status: tournament.status,
          statusLabel: deriveTournamentDisplayStatus(tournament),
          stats: {
            events: events.length + teamEvents.length,
            registrations: [...events, ...teamEvents].reduce((sum, event) => sum + event.registrations, 0),
            matches: [...events, ...teamEvents].reduce((sum, event) => sum + event.matches, 0),
            completedMatches: [...events, ...teamEvents].reduce((sum, event) => sum + event.completedMatches, 0),
          },
          rankingsAvailable: true,
          events: [...events, ...teamEvents],
        };
      }),
      generatedAt: new Date().toISOString(),
    };
  }


  /** 学校积分榜：只统计各项目第 1-8 名，按选手所属学校累加。 */
  async getSchoolPoints(tournamentId?: string) {
    if (!tournamentId) {
      return {
        tournaments: await this.prisma.tournament.findMany({
          where: { isPublished: true, approvalStatus: 'APPROVED' },
          select: { id: true, name: true },
          orderBy: [{ startDate: 'desc' }, { edition: 'desc' }],
        }),
        generatedAt: new Date().toISOString(),
      };
    }
    const tournament = await this.prisma.tournament.findFirst({
      where: { id: tournamentId, isPublished: true, approvalStatus: 'APPROVED' },
      include: {
        events: {
          include: {
            registrations: {
              where: { status: RegistrationStatus.APPROVED },
              include: { player1: true, player2: true },
            },
            matches: {
              include: { games: { orderBy: { gameNo: 'asc' } } },
              orderBy: [{ roundNo: 'asc' }, { matchNo: 'asc' }],
            },
          },
          orderBy: { type: 'asc' },
        },
      },
    });
    if (!tournament) return { tournament: null, schools: [], generatedAt: new Date().toISOString() };

    const pointsTable: Record<string, number> = {
      '1': 8, '2': 7, '3': 6, '4': 5, '5': 4, '6': 3, '7': 2, '8': 1,
    };
    const roundLabel = (round: string) => {
      const map: Record<string, string> = {
        QF: '1/4 决赛', SF: '半决赛', F: '决赛', BRONZE: '季军赛',
        '5-8名半决赛': '5-8 名半决赛', '5-6名决赛': '5-6 名决赛', '7-8名决赛': '7-8 名决赛',
      };
      if (map[round]) return map[round];
      return /^\d+$/.test(round) ? '小组赛' : round;
    };
    const schoolOf = (registration: any) => {
      const units = [registration.player1?.affiliation, registration.player2?.affiliation]
        .map((value: string | null | undefined) => value?.trim() ?? '')
        .filter(Boolean);
      return [...new Set(units)].join(' / ') || '未填写学校';
    };
    const nameOf = (registration: any) =>
      registration.player2
        ? `${registration.player1.name} / ${registration.player2.name}`
        : registration.player1.name;

    const schoolMap = new Map<string, {
      school: string; points: number; players: any[];
    }>();

    for (const event of tournament.events) {
      if (event.mixHostId) continue;
      const registrationMap = new Map(event.registrations.map((registration) => [registration.id, registration]));
      for (const registration of event.registrations) {
        const rank = registration.finalRank;
        if (!rank || rank < 1 || rank > 8) continue;
        const school = schoolOf(registration);
        const points = pointsTable[String(rank)] ?? 0;
        const matches = event.matches
          .filter((match) => match.side1Id === registration.id || match.side2Id === registration.id)
          .map((match) => {
            const isSide1 = match.side1Id === registration.id;
            const other = registrationMap.get((isSide1 ? match.side2Id : match.side1Id) ?? '');
            return {
              round: roundLabel(match.round ?? ''),
              roundRaw: match.round,
              opponent: other ? nameOf(other) : '待定',
              scoreText: match.games.map((game) => `${game.side1Score}:${game.side2Score}`).join(' / '),
              status: match.status,
              won: match.winnerSide == null ? null : (isSide1 ? match.winnerSide === 1 : match.winnerSide === 2),
            };
          });
        const bucket = schoolMap.get(school) ?? { school, points: 0, players: [] };
        bucket.points += points;
        bucket.players.push({
          id: registration.id,
          name: nameOf(registration),
          eventType: event.type,
          eventTypeLabel: EVENT_TYPE_LABELS[event.type] ?? event.type,
          rank,
          points,
          matches,
        });
        schoolMap.set(school, bucket);
      }
    }

    const schools = [...schoolMap.values()]
      .map((item) => ({
        ...item,
        players: item.players.sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name, 'zh-CN')),
      }))
      .sort((a, b) => b.points - a.points || b.players.length - a.players.length || a.school.localeCompare(b.school, 'zh-CN'));

    return {
      tournament: { id: tournament.id, name: tournament.name },
      pointsTable,
      schools,
      generatedAt: new Date().toISOString(),
    };
  }

  private sideName(id: string | null, map: Map<string, any>) {
    if (!id) return '待定';
    const registration = map.get(id);
    return registration ? this.registrationName(registration) : '待定';
  }

  private registrationName(registration: any) {
    return registration.player2
      ? `${registration.player1.name} / ${registration.player2.name}`
      : registration.player1.name;
  }

  /** 签位、大屏用的单位：双打两人同单位只写一次。 */
  private registrationAffiliation(registration: any) {
    const units = [registration.player1?.affiliation, registration.player2?.affiliation]
      .map((unit: string | null | undefined) => unit?.trim() ?? '')
      .filter(Boolean);
    return [...new Set(units)].join(' / ');
  }

  private publicBracketView(event: any) {
    // 混编主项目显示混编名，其它单项照旧只显示项目名。
    const eventLabel: string = event.mixMembers?.length ? hostDisplayLabel(event) : (EVENT_TYPE_LABELS[event.type] ?? event.type);
    const registrationMap = new Map<string, any>(
      event.registrations.map((item: any) => [item.id, item]),
    );
    // 预排的淘汰赛空位 / 清空成绩后留下的空骨架（淘汰赛场次双方都空）：对阵图仍按出线前骨架画「X组第N名」，
    // 这些空场次不进对阵图（赛程里照常列出）。
    const placeholderOnly =
      event.format === Format.GROUP_PLUS_KNOCKOUT_STD && knockoutPlaceholdersOnly(event.matches);
    const bracketMatches = event.matches
      .filter((match: any) => !this.isSecondStageFormalMatch(match))
      .filter((match: any) => !(placeholderOnly && match.roundNo >= 1))
      .sort((a: any, b: any) => this.publicBracketMatchCompare(a, b));
    const firstRound = bracketMatches
      .filter((match: any) => match.roundNo === 1)
      .sort((a: any, b: any) => a.matchNo - b.matchNo);

    // GROUP_PLUS_KNOCKOUT_STD：小组赛出线前淘汰赛尚未生成，按 各组人数×出线数 预画对阵骨架
    //（签位用「X组第N名」占位，排法与实际生成相同，出线后由真实签表无缝替换）。
    const hasKnockout = bracketMatches.some((match: any) => match.roundNo >= 1);
    const skeleton =
      !hasKnockout && event.format === Format.GROUP_PLUS_KNOCKOUT_STD
        ? buildKnockoutSkeleton(
            [
              ...new Set(
                bracketMatches
                  .filter((match: any) => match.roundNo === 0)
                  .map((match: any) => String(match.round ?? ''))
                  .filter(Boolean),
              ),
            ] as string[],
            event.qualifiersPerGroup ?? 2,
            groupSizesFromGroupMatches(bracketMatches),
          )
        : null;

    const participants = firstRound.length
      ? firstRound.flatMap((match: any, index: number) => [
          this.bracketParticipant(match.side1Id, index * 2 + 1, registrationMap),
          this.bracketParticipant(match.side2Id, index * 2 + 2, registrationMap),
        ])
      : event.registrations.map((registration: any, index: number) => {
          const teamName = registration.teamName?.trim() || null;
          const members = [registration.player1?.name, registration.player2?.name].filter(Boolean) as string[];
          return {
            id: registration.id,
            position: index + 1,
            name: teamName || this.registrationName(registration),
            teamName,
            members,
            seed: registration.seedRank,
            isBye: false,
            affiliation: this.registrationAffiliation(registration),
          };
        });
    const groups = this.publicGroupsView(event.registrations);

    return {
      id: event.id,
      tournamentId: event.tournament.id,
      tournamentName: event.tournament.name,
      groupLabel: eventLabel,
      title: `${event.tournament.name} · ${eventLabel}`,
      subtitle: `${FORMAT_LABELS[event.format] ?? event.format} · ${participants.filter((item: any) => !item.isBye).length} 个签位`,
      generatedAt: event.drawGeneratedAt?.toISOString?.() ?? null,
      participants,
      groups,
      knockoutSkeleton: skeleton,
      matches: bracketMatches.map((match: any) => this.publicBracketMatchView(match, registrationMap)),
      secondStage: this.publicSecondStageView(event.secondStage, event.format, registrationMap),
    };
  }

  // One match card inside a public bracket. Also used verbatim by the
  // bracket:match push, so a patched card equals a refetched one.
  private publicBracketMatchView(match: any, registrationMap: Map<string, any>) {
    const pauseState = this.computePublicPauseState(match.events ?? [], match.finishedAt);
    const courtDisplayState = this.computePublicCourtDisplayState(match.events ?? []);
    const forfeitedSideName = match.forfeitedSide === 1
      ? this.sideName(match.side1Id, registrationMap)
      : match.forfeitedSide === 2
        ? this.sideName(match.side2Id, registrationMap)
        : null;
    const forfeit = this.decodeForfeit(match.forfeitReason);
    return {
      id: match.id,
      roundNo: match.roundNo,
      roundLabel: this.publicRoundLabel(match.round, match.roundNo),
      matchNo: match.matchNo,
      status: match.status,
      side1Id: match.side1Id,
      side2Id: match.side2Id,
      winnerSide: match.winnerSide,
      winnerId: match.winnerSide === 1 ? match.side1Id : match.winnerSide === 2 ? match.side2Id : null,
      forfeitedSide: match.forfeitedSide ?? null,
      forfeitKind: match.forfeitedSide ? forfeit.kind : null,
      forfeitLabel: match.forfeitedSide ? forfeit.label : null,
      forfeitReason: match.forfeitedSide ? forfeit.reason : null,
      venueName: match.venue?.name ?? '待排场地',
      refereeName: match.referee?.username ?? null,
      scheduledAt: match.scheduledAt?.toISOString?.() ?? null,
      startedAt: match.startedAt?.toISOString?.() ?? null,
      finishedAt: match.finishedAt?.toISOString?.() ?? null,
      durationMinutes: match.durationMinutes ?? null,
      matchPaused: pauseState.paused,
      pausedAt: pauseState.pausedAt?.toISOString?.() ?? null,
      courtDisplayState,
      actualDurationSeconds: this.publicActualDurationSeconds(match.startedAt, match.finishedAt, match.status, pauseState),
      latestEvents: match.events
        ?.filter((event: any) => this.decodePublicMatchPauseNote(event.note) !== 'END')
        .filter((event: any) => !this.isPublicCourtEvent(event))
        .filter((event: any) => !event.note?.startsWith(WARMUP_NOTE_PREFIX))
        .slice(0, 3)
        .map((event: any) => this.publicMatchEventView(event, match, registrationMap)) ?? [],
      score: match.forfeitedSide
        ? forfeit.label
        : match.games.length
          ? `${match.games.at(-1)?.side1Score ?? 0}:${match.games.at(-1)?.side2Score ?? 0}`
          : '0:0',
      gamesText: match.forfeitedSide
        ? `${forfeitedSideName ?? `选手 ${match.forfeitedSide}`} ${forfeit.label}`
        : match.games.length
          ? match.games.map((game: any) => `${game.side1Score}:${game.side2Score}`).join(' / ')
          : '-',
    };
  }

  private isSecondStageFormalMatch(match: { roundNo: number }) {
    return match.roundNo >= SECOND_STAGE_FORMAL_ROUND_NO_BASE;
  }

  private publicSecondStageView(
    stage: any | null | undefined,
    eventFormat: Format,
    registrationMap: Map<string, any>,
  ) {
    if (!stage) {
      if (eventFormat !== Format.SINGLE_ELIMINATION_PLUS_GROUP_RANKING) return null;
      return {
        status: 'NOT_STARTED',
        secondStageStatus: 'NOT_STARTED',
        mode: 'MANUAL_BY_REFEREE',
        secondStageMode: 'MANUAL_BY_REFEREE',
        modeText: '裁判手动指定',
        rankingMode: 'TOP_8',
        rankingLimit: secondStageRankingLimit(),
        rankingModeText: '取前8名',
        slotSourceText: '组委会手动安排',
        slots: [],
        matches: [],
        rankings: [],
      };
    }

    const rankingMode = String(stage.rankingMode ?? 'TOP_8');
    const rankingLimit = secondStageRankingLimit(stage);
    // 第二阶段对阵卡片统一显示「队伍名称 + 队员名」：按 entrantId 实时回查报名信息，
    // 既能拿到双打队伍名/队员名，也兼容旧的快照数据（无需重新确认即可显示队伍名）。
    const membersOf = (id: string | null): string[] => {
      const reg = id ? registrationMap.get(id) : null;
      if (!reg) return [];
      return [reg.player1?.name, reg.player2?.name].filter(Boolean) as string[];
    };
    const displayName = (id: string | null, snapshot: string | null, source: string | null) => {
      const reg = id ? registrationMap.get(id) : null;
      if (reg) return reg.teamName?.trim() || membersOf(id).join(' / ') || snapshot || source || '待定';
      return snapshot ?? source ?? '待定';
    };
    return {
      id: stage.id,
      status: stage.status,
      secondStageStatus: stage.status,
      mode: stage.mode,
      secondStageMode: stage.mode,
      modeText: '裁判手动指定',
      rankingMode,
      rankingLimit,
      rankingModeText: `取前${rankingLimit}名`,
      slotSourceText: '组委会手动安排',
      confirmedAt: stage.confirmedAt?.toISOString?.() ?? null,
      finishedAt: stage.finishedAt?.toISOString?.() ?? null,
      slots: (stage.slots ?? []).map((slot: any) => ({
        slot: slot.slot,
        playerId: slot.entrantId,
        playerName: slot.entrantId ? displayName(slot.entrantId, slot.entrantNameSnapshot, null) : '轮空',
        playerMembers: membersOf(slot.entrantId),
      })),
      matches: (stage.matches ?? []).map((match: any) => ({
        id: match.id,
        matchNo: match.matchNo,
        stageName: '第二阶段：小组赛排位赛',
        roundName: match.roundName,
        area: match.area,
        slotInfo: match.slotInfo,
        source1: match.side1Source,
        source2: match.side2Source,
        player1Id: match.side1Id,
        player2Id: match.side2Id,
        player1Name: displayName(match.side1Id, match.side1NameSnapshot, match.side1Source),
        player2Name: displayName(match.side2Id, match.side2NameSnapshot, match.side2Source),
        player1Members: membersOf(match.side1Id),
        player2Members: membersOf(match.side2Id),
        score: match.score,
        winnerSide: match.winnerSide,
        winnerId: match.winnerId,
        winnerName: match.winnerNameSnapshot,
        status: match.status === MatchStatus.COMPLETED ? 'FINISHED' : match.status,
      })),
      rankings: (stage.rankings ?? []).map((ranking: any) => ({
        rank: ranking.rank,
        playerId: ranking.entrantId,
        playerName: ranking.entrantNameSnapshot ?? '待定',
      })),
    };
  }

  private publicMatchEventView(event: any, match: any, registrationMap: Map<string, any>) {
    const typeLabel = this.decodePublicMatchPauseNote(event.note) === 'START'
      ? '比赛暂停'
      : this.matchEventTypeLabel(event.type);
    const sideLabel =
      event.side === 1
        ? this.sideName(match.side1Id, registrationMap)
        : event.side === 2
          ? this.sideName(match.side2Id, registrationMap)
          : null;
    return {
      id: event.id,
      type: event.type,
      typeLabel,
      side: event.side ?? null,
      sideLabel,
      note: event.note ?? null,
      createdAt: event.createdAt?.toISOString?.() ?? null,
      text: sideLabel ? `${sideLabel} · ${typeLabel}` : typeLabel,
    };
  }

  private matchEventTypeLabel(type: string) {
    const labels: Record<string, string> = {
      TIMEOUT: '普通暂停',
      MEDICAL_TIMEOUT: '医疗暂停',
      WARNING: '警告',
      YELLOW_CARD: '黄牌',
      FORFEIT: '弃权',
    };
    return labels[type] ?? type;
  }

  private computePublicPauseState(events: Array<{ note: string | null; createdAt: Date }>, finishedAt?: Date | null) {
    let pauseStartedAt: Date | null = null;
    let pausedDurationMs = 0;
    const endLimit = finishedAt?.getTime() ?? null;
    for (const event of [...events].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())) {
      if (endLimit !== null && event.createdAt.getTime() > endLimit) continue;
      const action = this.decodePublicMatchPauseNote(event.note);
      if (action === 'START' && !pauseStartedAt) pauseStartedAt = event.createdAt;
      else if (action === 'END' && pauseStartedAt) {
        pausedDurationMs += Math.max(0, event.createdAt.getTime() - pauseStartedAt.getTime());
        pauseStartedAt = null;
      }
    }
    const paused = Boolean(pauseStartedAt && !finishedAt);
    return {
      paused,
      pausedAt: paused ? pauseStartedAt : null,
      pauseStartedAt: paused ? pauseStartedAt : null,
      pausedDurationMs,
    };
  }

  private computePublicCourtDisplayState(
    events: Array<{ note: string | null; createdAt: Date }>,
    currentGameNo = 1,
    autoEndChanges = true,
  ): {
    side1CourtSide: CourtSide;
    side2CourtSide: CourtSide;
    swapCount: number;
  } {
    const swapCount = [...events]
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .filter((event) => this.decodePublicCourtSwapNote(event.note) !== null)
      .length;
    // 每局结束双方换边，第 N 局的初始朝向 = 第 1 局翻转 (N-1) 次；局内换边来自显式事件。
    // 自定义分数每局结束不自动换边，只认裁判选的换边。
    const endChanges = autoEndChanges ? Math.max(0, currentGameNo - 1) : 0;
    const swapped = (swapCount + endChanges) % 2 === 1;
    return {
      side1CourtSide: swapped ? 'right' : 'left',
      side2CourtSide: swapped ? 'left' : 'right',
      swapCount,
    };
  }

  private isPublicCourtEvent(event: { note?: string | null }) {
    return this.decodePublicCourtSwapNote(event.note) !== null || this.decodePublicCourtSwapRequiredNote(event.note) !== null
      || Boolean(event.note?.startsWith(COURT_KEEP_NOTE_PREFIX));
  }

  private decodePublicCourtSwapNote(note?: string | null) {
    if (!note?.startsWith(COURT_SWAP_NOTE_PREFIX)) return null;
    const gameNo = Number(note.slice(COURT_SWAP_NOTE_PREFIX.length));
    return Number.isFinite(gameNo) ? gameNo : null;
  }

  private decodePublicCourtSwapRequiredNote(note?: string | null) {
    if (!note?.startsWith(COURT_SWAP_REQUIRED_NOTE_PREFIX)) return null;
    const gameNo = Number(note.slice(COURT_SWAP_REQUIRED_NOTE_PREFIX.length));
    return Number.isFinite(gameNo) ? gameNo : null;
  }

  // 区分一场比赛是如何结束的，让对阵图 / 大屏能分辨
  // 退赛 / 黑牌取消资格 / 普通弃权。前缀存放在 match.forfeitReason 里，
  // 由计分服务调用 forfeitMatch 时写入。
  private decodeForfeit(reason?: string | null): ForfeitDecode {
    if (reason?.startsWith(BLACK_CARD_NOTE_PREFIX)) {
      return {
        kind: 'black_card',
        reason: reason.slice(BLACK_CARD_NOTE_PREFIX.length).trim() || '黑牌取消资格',
        label: '黑牌取消资格',
      };
    }
    if (reason?.startsWith(RETIRE_NOTE_PREFIX)) {
      return {
        kind: 'retire',
        reason: reason.slice(RETIRE_NOTE_PREFIX.length).trim() || '伤退/退赛',
        label: '退赛',
      };
    }
    return { kind: 'normal', reason: reason ?? null, label: '弃权' };
  }

  private publicActualDurationSeconds(
    startedAt: Date | null,
    finishedAt: Date | null,
    status: MatchStatus,
    pauseState: { pauseStartedAt: Date | null; pausedDurationMs: number },
  ) {
    if (!startedAt) return null;
    const endAt = finishedAt ?? pauseState.pauseStartedAt ?? (status === MatchStatus.LIVE ? new Date() : null);
    if (!endAt) return null;
    return Math.max(0, Math.floor((endAt.getTime() - startedAt.getTime() - pauseState.pausedDurationMs) / 1000));
  }

  private decodePublicMatchPauseNote(note?: string | null): 'START' | 'END' | null {
    // 只认裁判手动暂停；技术暂停 / 局间休息已取消，旧事件也不再影响大屏状态。
    if (note?.startsWith('MATCH_PAUSE:START')) return 'START';
    if (note?.startsWith('MATCH_PAUSE:END')) return 'END';
    return null;
  }

  private publicRoundLabel(round: string, roundNo?: number | null) {
    const labels: Record<string, string> = {
      F: '决赛',
      SF: '半决赛',
      QF: '1/4 决赛',
      R1: '1/8 决赛',
      R2: '1/16 决赛',
      R3: '1/32 决赛',
      R4: '1/64 决赛',
      BRONZE: '季军赛',
    };
    // 小组赛场次：round = 组别代码（A…Z 之后接 AA、AB…，或数字编号 1、2…）。决赛的 round 也是 F，不能只看字母。
    if (roundNo === 0) return this.publicGroupLabel(round);
    // 交叉排位赛：round = `P{高位名次}`，例如 P1 = 1-2 名决赛、P3 = 3-4 名决赛。
    const playoff = /^P(\d+)$/.exec(round);
    if (playoff) {
      const hi = Number(playoff[1]);
      return `${hi}-${hi + 1} 名决赛`;
    }
    if (roundNo == null && /^([A-Z]{1,2}|\d{1,3})$/.test(round) && !labels[round]) return this.publicGroupLabel(round);
    return labels[round] ?? round;
  }

  private publicBracketMatchCompare(
    a: { round: string; roundNo: number; matchNo: number; id: string },
    b: { round: string; roundNo: number; matchNo: number; id: string },
  ) {
    if (a.roundNo === 0 || b.roundNo === 0) {
      return a.roundNo - b.roundNo
        || this.publicGroupNameCompare(a.round, b.round)
        || a.matchNo - b.matchNo
        || a.id.localeCompare(b.id);
    }
    return a.roundNo - b.roundNo
      || a.matchNo - b.matchNo
      || a.id.localeCompare(b.id);
  }

  private publicGroupNameCompare(a: string, b: string) {
    return this.publicGroupNameSortValue(a) - this.publicGroupNameSortValue(b)
      || a.localeCompare(b, 'zh-CN', { numeric: true });
  }

  /** 字母编号 A=1…Z=26、AA=27；数字编号按数值（2组 在 10组 前）。 */
  private publicGroupNameSortValue(value: string) {
    return groupCodeSortValue(value);
  }

  private publicGroupLabel(groupName: string) {
    return groupName.endsWith('组') ? groupName : `${groupName}组`;
  }

  private publicGroupsView(registrations: any[]) {
    const groupMap = new Map<string, any[]>();
    for (const registration of registrations) {
      const groupName = String(registration.groupName ?? '').trim();
      if (!groupName) continue;
      const members = groupMap.get(groupName) ?? [];
      members.push(registration);
      groupMap.set(groupName, members);
    }

    return [...groupMap.entries()]
      .sort(([a], [b]) => this.publicGroupNameCompare(a, b))
      .map(([groupName, members]) => ({
        code: groupName,
        label: this.publicGroupLabel(groupName),
        members: members.map((registration, index) => {
          const teamName = registration.teamName?.trim() || null;
          const playerNames = [registration.player1?.name, registration.player2?.name].filter(Boolean) as string[];
          return {
            id: registration.id,
            position: index + 1,
            name: teamName || this.registrationName(registration),
            teamName,
            members: playerNames,
            seed: registration.seedRank,
            isBye: false,
          };
        }),
      }));
  }

  private bracketParticipant(
    registrationId: string | null,
    position: number,
    registrationMap: Map<string, any>,
  ) {
    if (!registrationId) {
      return {
        id: `bye-position-${position}`,
        position,
        name: '— 轮空 —',
        isBye: true,
      };
    }
    const registration = registrationMap.get(registrationId);
    const teamName = registration?.teamName?.trim() || null;
    const members = registration
      ? ([registration.player1?.name, registration.player2?.name].filter(Boolean) as string[])
      : [];
    const displayName = registration
      ? teamName || this.registrationName(registration)
      : '待定';
    return {
      id: registrationId,
      position,
      name: displayName,
      teamName,
      members,
      seed: registration?.seedRank ?? null,
      finalRank: registration?.finalRank ?? null,
      isBye: false,
      affiliation: registration ? this.registrationAffiliation(registration) : null,
    };
  }

  private async registrationMap(ids: Array<string | null>) {
    const compactIds = [...new Set(ids.filter(Boolean) as string[])];
    if (!compactIds.length) return new Map<string, any>();
    const registrations = await this.prisma.registration.findMany({
      where: { id: { in: compactIds } },
      include: { player1: true, player2: true },
    });
    return new Map(registrations.map((registration) => [registration.id, registration]));
  }

  private publicMatchView(match: any, registrationMap: Map<string, any>) {
    const games = match.games ?? [];
    const currentGame =
      games.find((game: { winnerSide: number | null }) => !game.winnerSide) ??
      games.at(-1) ??
      null;
    const pauseState = this.computePublicPauseState(match.events ?? [], match.finishedAt);
    const matchPaused = pauseState.paused;
    const courtDisplayState = this.computePublicCourtDisplayState(
      match.events ?? [],
      currentGame?.gameNo ?? 1,
      !this.scoringService?.usesCustomScoring(match),
    );
    const forfeit = this.decodeForfeit(match.forfeitReason);

    return {
      id: match.id,
      eventId: match.eventId,
      eventType: match.event.type,
      eventTypeLabel: EVENT_TYPE_LABELS[match.event.type] ?? match.event.type,
      round: match.round,
      roundNo: match.roundNo,
      matchNo: match.matchNo,
      status: match.status,
      statusLabel: matchPaused ? '比赛暂停' : STATUS_LABELS[match.status as MatchStatus],
      scheduledAt: match.scheduledAt?.toISOString?.() ?? null,
      startedAt: match.startedAt?.toISOString?.() ?? null,
      finishedAt: match.finishedAt?.toISOString?.() ?? null,
      matchPaused,
      pausedAt: pauseState.pausedAt?.toISOString?.() ?? null,
      courtDisplayState,
      actualDurationSeconds: this.publicActualDurationSeconds(match.startedAt, match.finishedAt, match.status, pauseState),
      venueName: match.venue?.name ?? '待排场地',
      refereeName: match.referee?.username ?? null,
      side1: this.sideName(match.side1Id, registrationMap),
      side2: this.sideName(match.side2Id, registrationMap),
      score: match.forfeitedSide
        ? forfeit.label
        : currentGame ? `${currentGame.side1Score}:${currentGame.side2Score}` : '0:0',
      games: games.map((game: { gameNo: number; side1Score: number; side2Score: number; winnerSide: number | null }) => ({
        gameNo: game.gameNo,
        score: `${game.side1Score}:${game.side2Score}`,
        winnerSide: game.winnerSide,
      })),
      gamesText: match.forfeitedSide
        ? `${this.sideName(match.forfeitedSide === 1 ? match.side1Id : match.side2Id, registrationMap)} ${forfeit.label}`
        : games.length
        ? games.map((game: { side1Score: number; side2Score: number }) => `${game.side1Score}:${game.side2Score}`).join(' / ')
        : '-',
      winnerSide: match.winnerSide,
      winnerName: match.winnerSide
        ? this.sideName(match.winnerSide === 1 ? match.side1Id : match.side2Id, registrationMap)
        : null,
      forfeitedSide: match.forfeitedSide ?? null,
      forfeitKind: match.forfeitedSide ? forfeit.kind : null,
      forfeitLabel: match.forfeitedSide ? forfeit.label : null,
      forfeitReason: match.forfeitedSide ? forfeit.reason : null,
      updatedAt: match.updatedAt?.toISOString?.() ?? null,
    };
  }

  private eventStandings(event: any, registrationMap: Map<string, any>) {
    const standings = applyFinalRankings(this.calculatedEventStandings(event, registrationMap), event.registrations);
    return event.secondStage?.rankingLimit == null
      ? standings
      : limitRankings(standings, secondStageRankingLimit(event.secondStage));
  }

  private calculatedEventStandings(event: any, registrationMap: Map<string, any>) {
    if (event.secondStage || event.format === Format.SINGLE_ELIMINATION_PLUS_GROUP_RANKING) {
      return this.singleEliminationPlusGroupRankingStandings(event, registrationMap);
    }
    if (event.format === Format.SINGLE_ELIMINATION) {
      return this.singleEliminationStandings(event, registrationMap);
    }
    if (event.format === Format.GROUP_PLUS_PLAYOFF) {
      return this.groupPlusPlayoffStandings(event, registrationMap);
    }
    if (event.format === Format.GROUP_PLUS_KNOCKOUT_STD || event.format === Format.GROUP_PLUS_KNOCKOUT) {
      return this.groupPlusKnockoutStdStandings(event, registrationMap);
    }
    // ROUND_ROBIN（单组循环）按组内循环战绩排名。
    return this.groupStageStandings(event, registrationMap);
  }

  /**
   * 标准小组循环+淘汰(GROUP_PLUS_KNOCKOUT_STD)的最终名次：
   * - 淘汰赛尚未生成(仍在小组阶段)时，回退到小组循环战绩排名；
   * - 淘汰赛已生成后：出线选手按淘汰赛成绩排在前(决赛定冠亚军、季军赛定三四名，
   *   其余按出局轮次并列)，未出线选手并列在其后，同档内按战绩先后列出。
   */
  private groupPlusKnockoutStdStandings(
    event: any,
    registrationMap: Map<string, any>,
  ): RankedStandingRow[] {
    const knockoutMatches = (event.matches as any[]).filter((m) => m.roundNo >= 1);
    // 淘汰赛还没有选手（预排的空位或清空成绩后的空骨架）时仍按小组赛排名。
    if (!knockoutMatches.length || knockoutPlaceholdersOnly(knockoutMatches)) {
      return this.groupStageStandings(event, registrationMap);
    }

    const rows = this.baseStandingRows(event);
    const rowMap = new Map<string, StandingRow>(rows.map((row) => [row.id, row]));

    // 累计全部场次(小组循环 + 淘汰赛)的战绩，用于展示与同档并列时的细分。
    for (const match of event.matches) {
      if (match.status !== MatchStatus.COMPLETED || !match.winnerSide) continue;
      const side1 = match.side1Id ? rowMap.get(match.side1Id) : null;
      const side2 = match.side2Id ? rowMap.get(match.side2Id) : null;
      if (!side1 || !side2) continue;
      side1.played += 1;
      side2.played += 1;
      if (match.winnerSide === 1) {
        side1.wins += 1;
        side2.losses += 1;
      } else {
        side2.wins += 1;
        side1.losses += 1;
      }
      for (const game of match.games ?? []) {
        side1.gameDiff += game.side1Score - game.side2Score;
        side2.gameDiff += game.side2Score - game.side1Score;
      }
    }

    // 淘汰赛参赛者（轮空场只有一方，空的一方不算）。
    const knockoutIds = new Set<string>();
    for (const m of knockoutMatches) {
      if (m.side1Id) knockoutIds.add(m.side1Id);
      if (m.side2Id) knockoutIds.add(m.side2Id);
    }

    // 名次与导出（秩序册、成绩册）同一口径（knockoutPlacements）：决赛定冠亚、季军赛定三四，
    // 其余按出局轮次并列——1/4 决赛负者并列第5、1/8 并列第9、1/16 并列第17、1/32 并列第33、
    // 1/64 并列第65；还没打完的取该轮名次区间的起点。未出线的并列在全部淘汰赛选手之后。
    const placementRank = new Map<string, number>();
    const placements = knockoutPlacements(
      knockoutMatches as KnockoutMatchLike[],
    );
    for (const item of placements.rows) {
      if (item.entrantId && !placementRank.has(item.entrantId)) {
        placementRank.set(item.entrantId, item.rank);
      }
    }
    const nonQualifierPlace = knockoutIds.size + 1;
    const rankOf = (id: string) =>
      knockoutIds.has(id)
        ? (placementRank.get(id) ?? nonQualifierPlace - 1)
        : nonQualifierPlace;

    const sorted = [...rows].sort(
      (a, b) =>
        rankOf(a.id) - rankOf(b.id) ||
        b.wins - a.wins ||
        b.gameDiff - a.gameDiff ||
        a.losses - b.losses ||
        a.name.localeCompare(b.name, 'zh-CN'),
    );

    return sorted.map((row) => {
      const rank = rankOf(row.id);
      return {
        rank,
        ...row,
        displayName: registrationMap.has(row.id) ? row.name : row.name,
      };
    });
  }

  private singleEliminationPlusGroupRankingStandings(
    event: any,
    registrationMap: Map<string, any>,
  ): RankedStandingRow[] {
    const secondStage = event.secondStage;
    if (!secondStage) return this.singleEliminationStandings(event, registrationMap);

    const rows = this.baseStandingRows(event);
    const rowMap = new Map<string, StandingRow>(rows.map((row) => [row.id, row]));
    for (const match of event.matches) {
      if (match.status !== MatchStatus.COMPLETED || !match.winnerSide) continue;
      const side1 = match.side1Id ? rowMap.get(match.side1Id) : null;
      const side2 = match.side2Id ? rowMap.get(match.side2Id) : null;
      if (!side1 || !side2) continue;

      side1.played += 1;
      side2.played += 1;
      if (match.winnerSide === 1) {
        side1.wins += 1;
        side2.losses += 1;
      } else {
        side2.wins += 1;
        side1.losses += 1;
      }
      for (const game of match.games ?? []) {
        side1.gameDiff += game.side1Score - game.side2Score;
        side2.gameDiff += game.side2Score - game.side1Score;
      }
    }

    const rankLimit = secondStageRankingLimit(secondStage);
    const slotIds = new Set(
      (secondStage.slots ?? [])
        .map((slot: any) => slot.entrantId)
        .filter((id: string | null | undefined): id is string => Boolean(id)),
    );
    const rankMap = new Map<string, number>();
    for (const ranking of secondStage.rankings ?? []) {
      if (ranking.entrantId && ranking.rank <= rankLimit) {
        rankMap.set(ranking.entrantId, ranking.rank);
      }
    }

    const customRanking = secondStage.rankingLimit != null;
    const customFinished = customRanking && secondStage.status === 'FINISHED';
    const hasManualRanks = customRanking && event.registrations.some(
      (registration: { finalRank?: number | null }) => registration.finalRank != null,
    );
    const eligibleRows = hasManualRanks
      ? rows
      : rows.filter((row) => customFinished ? rankMap.has(row.id) : !slotIds.size || slotIds.has(row.id));
    const usedRanks = new Set(rankMap.values());
    let fallbackRank = 1;
    const nextFallbackRank = () => {
      while (usedRanks.has(fallbackRank) && fallbackRank <= rankLimit) fallbackRank += 1;
      const rank = fallbackRank;
      usedRanks.add(rank);
      fallbackRank += 1;
      return rank;
    };

    return eligibleRows
      .sort((a, b) => {
        const rankA = rankMap.get(a.id) ?? Number.MAX_SAFE_INTEGER;
        const rankB = rankMap.get(b.id) ?? Number.MAX_SAFE_INTEGER;
        return (
          rankA - rankB ||
          b.wins - a.wins ||
          b.gameDiff - a.gameDiff ||
          a.losses - b.losses ||
          a.name.localeCompare(b.name, 'zh-CN')
        );
      })
      .map((row) => {
        const rank = rankMap.get(row.id) ?? nextFallbackRank();
        return {
          rank,
          ...row,
          displayName: registrationMap.has(row.id) ? row.name : row.name,
        };
      })
      .filter((row) => hasManualRanks || row.rank <= rankLimit)
      .sort((a, b) => a.rank - b.rank);
  }

  /**
   * 小组循环 + 交叉排位赛的最终名次：
   * 每场排位赛 P{2k-1}（matchNo = k）决出第 (2k-1) 名（胜者）与第 2k 名（负者）；
   * 排位赛尚未打完时，未定名次的选手按小组赛战绩接在已定名次之后展示。
   */
  private groupPlusPlayoffStandings(event: any, registrationMap: Map<string, any>): RankedStandingRow[] {
    const rows = this.baseStandingRows(event);
    const rowMap = new Map<string, StandingRow>(rows.map((row) => [row.id, row]));

    // 个人战绩（含小组赛与排位赛的真实对局）用于表格展示；轮空场不计入。
    for (const match of event.matches) {
      if (match.status !== MatchStatus.COMPLETED || !match.winnerSide) continue;
      const side1 = match.side1Id ? rowMap.get(match.side1Id) : null;
      const side2 = match.side2Id ? rowMap.get(match.side2Id) : null;
      if (!side1 || !side2) continue;
      side1.played += 1;
      side2.played += 1;
      if (match.winnerSide === 1) {
        side1.wins += 1;
        side2.losses += 1;
      } else {
        side2.wins += 1;
        side1.losses += 1;
      }
      for (const game of match.games ?? []) {
        side1.gameDiff += game.side1Score - game.side2Score;
        side2.gameDiff += game.side2Score - game.side1Score;
      }
    }

    const rankMap = new Map<string, number>();
    for (const match of event.matches) {
      if (match.roundNo !== 1 || !String(match.round ?? '').startsWith('P')) continue;
      if (match.status !== MatchStatus.COMPLETED || !match.winnerSide) continue;
      const hi = match.matchNo * 2 - 1;
      const winnerId = match.winnerSide === 1 ? match.side1Id : match.side2Id;
      const loserId = match.winnerSide === 1 ? match.side2Id : match.side1Id;
      if (winnerId) rankMap.set(winnerId, hi);
      if (loserId) rankMap.set(loserId, hi + 1);
    }

    const ranked = [...rows].sort((a, b) => {
      const rankA = rankMap.get(a.id) ?? Number.MAX_SAFE_INTEGER;
      const rankB = rankMap.get(b.id) ?? Number.MAX_SAFE_INTEGER;
      return (
        rankA - rankB ||
        b.wins - a.wins ||
        b.gameDiff - a.gameDiff ||
        a.losses - b.losses ||
        a.name.localeCompare(b.name, 'zh-CN')
      );
    });

    const fixedRanks = [...rankMap.values()];
    let fallbackRank = fixedRanks.length ? Math.max(...fixedRanks) + 1 : 1;
    return ranked.map((row) => {
      const fixedRank = rankMap.get(row.id);
      const rank = fixedRank ?? fallbackRank++;
      return {
        rank,
        ...row,
        displayName: registrationMap.has(row.id) ? row.name : row.name,
      };
    });
  }

  private baseStandingRows(event: any) {
    const rows: StandingRow[] = event.registrations.map((registration: any) => ({
      id: registration.id,
      name: this.registrationName(registration),
      affiliation: registration.player2
        ? `${registration.player1.affiliation} / ${registration.player2.affiliation}`
        : registration.player1.affiliation,
      groupName: registration.groupName,
      played: 0,
      wins: 0,
      losses: 0,
      gameDiff: 0,
    }));
    return rows;
  }

  private groupStageStandings(event: any, registrationMap: Map<string, any>) {
    const rows = this.baseStandingRows(event);
    const rowMap = new Map<string, StandingRow>(rows.map((row) => [row.id, row]));

    for (const match of event.matches.filter((item: any) => item.roundNo === 0)) {
      if (match.status !== MatchStatus.COMPLETED || !match.winnerSide) continue;
      const side1 = match.side1Id ? rowMap.get(match.side1Id) : null;
      const side2 = match.side2Id ? rowMap.get(match.side2Id) : null;
      if (!side1 || !side2) continue;

      side1.played += 1;
      side2.played += 1;
      if (match.winnerSide === 1) {
        side1.wins += 1;
        side2.losses += 1;
      } else {
        side2.wins += 1;
        side1.losses += 1;
      }
      for (const game of match.games ?? []) {
        side1.gameDiff += game.side1Score - game.side2Score;
        side2.gameDiff += game.side2Score - game.side1Score;
      }
    }

    return rows
      .sort((a, b) => b.wins - a.wins || b.gameDiff - a.gameDiff || a.losses - b.losses)
      .map((row, index) => ({
        rank: index + 1,
        ...row,
        displayName: registrationMap.has(row.id) ? row.name : row.name,
      }));
  }

  private singleEliminationStandings(event: any, registrationMap: Map<string, any>): RankedStandingRow[] {
    const rows = this.baseStandingRows(event);
    const rowMap = new Map<string, StandingRow>(rows.map((row) => [row.id, row]));
    const rankMap = new Map<string, number>();
    const eliminatedRound = new Map<string, number>();

    for (const match of event.matches) {
      if (match.status !== MatchStatus.COMPLETED || !match.winnerSide) continue;
      const side1 = match.side1Id ? rowMap.get(match.side1Id) : null;
      const side2 = match.side2Id ? rowMap.get(match.side2Id) : null;
      if (!side1 || !side2) continue;

      side1.played += 1;
      side2.played += 1;
      if (match.winnerSide === 1) {
        side1.wins += 1;
        side2.losses += 1;
        eliminatedRound.set(side2.id, match.roundNo);
      } else {
        side2.wins += 1;
        side1.losses += 1;
        eliminatedRound.set(side1.id, match.roundNo);
      }
      for (const game of match.games ?? []) {
        side1.gameDiff += game.side1Score - game.side2Score;
        side2.gameDiff += game.side2Score - game.side1Score;
      }
    }

    const finalMatch = event.matches.find(
      (match: any) => match.round === 'F' && match.status === MatchStatus.COMPLETED && match.winnerSide,
    );
    if (finalMatch) {
      const championId = finalMatch.winnerSide === 1 ? finalMatch.side1Id : finalMatch.side2Id;
      const runnerUpId = finalMatch.winnerSide === 1 ? finalMatch.side2Id : finalMatch.side1Id;
      if (championId) rankMap.set(championId, 1);
      if (runnerUpId) rankMap.set(runnerUpId, 2);
    }

    const bronzeMatch = event.matches.find(
      (match: any) => match.round === 'BRONZE' && match.status === MatchStatus.COMPLETED && match.winnerSide,
    );
    if (bronzeMatch) {
      const thirdId = bronzeMatch.winnerSide === 1 ? bronzeMatch.side1Id : bronzeMatch.side2Id;
      const fourthId = bronzeMatch.winnerSide === 1 ? bronzeMatch.side2Id : bronzeMatch.side1Id;
      if (thirdId) rankMap.set(thirdId, 3);
      if (fourthId) rankMap.set(fourthId, 4);
    }

    const ranked = rows
      .sort((a, b) => {
        const rankA = rankMap.get(a.id) ?? Number.MAX_SAFE_INTEGER;
        const rankB = rankMap.get(b.id) ?? Number.MAX_SAFE_INTEGER;
        return (
          rankA - rankB ||
          (eliminatedRound.get(b.id) ?? 0) - (eliminatedRound.get(a.id) ?? 0) ||
          b.wins - a.wins ||
          a.losses - b.losses ||
          a.name.localeCompare(b.name, 'zh-CN')
        );
      });

    const fixedRanks = [...rankMap.values()];
    let fallbackRank = fixedRanks.length ? Math.max(...fixedRanks) + 1 : 1;
    return ranked.map((row) => {
      const fixedRank = rankMap.get(row.id);
      const rank = fixedRank ?? fallbackRank++;
      return {
        rank,
        ...row,
        displayName: registrationMap.has(row.id) ? row.name : row.name,
      };
    });
  }

  private projectLabels(tournament: {
    projectText: string | null;
    events: Array<{ type: string }>;
  }) {
    const fromText = (tournament.projectText ?? '')
      .split(/[\/、,，|]/)
      .map((item) => item.trim())
      .filter(Boolean);
    if (fromText.length) return fromText;

    const labels = tournament.events.map((event) => EVENT_TYPE_LABELS[event.type] ?? event.type);
    return [...new Set(labels)].slice(0, 4);
  }

  private buildLobbyAnnouncements(
    competitions: Array<{
      title: string;
      status: '报名中' | '即将开始' | '进行中' | '已结束';
      startDate: string;
      endDate: string;
    }>,
  ) {
    const announcements: Array<{ text: string; date: string }> = [];
    const open = competitions.find((item) => item.status === '报名中');
    const upcoming = competitions.find((item) => item.status === '即将开始');
    const ongoing = competitions.find((item) => item.status === '进行中');
    const finished = competitions.find((item) => item.status === '已结束');

    if (open) announcements.push({ text: `${open.title} 正在报名，请及时完成报名信息提交。`, date: '报名' });
    if (ongoing) announcements.push({ text: `${ongoing.title} 正在进行，请参赛选手按赛程到场。`, date: '赛程' });
    if (upcoming) announcements.push({ text: `${upcoming.title} 即将开始，赛程与对阵将陆续公布。`, date: '预告' });
    if (finished) announcements.push({ text: `${finished.title} 已结束，可进入比赛页面查看成绩。`, date: '成绩' });

    if (!announcements.length) {
      announcements.push(
        { text: '欢迎进入校园羽毛球赛事大厅，新的比赛将在后台发布后展示。', date: '公告' },
        { text: '请参赛选手自备球拍和运动鞋，按比赛规程文明参赛。', date: '提醒' },
      );
    }

    return announcements.slice(0, 4);
  }

  private buildAnnouncements(competition: {
    rules: string | null;
    registrationStartDate: Date | null;
    registrationEndDate: Date | null;
    status: TournamentStatus;
  }) {
    const ruleLines = (competition.rules ?? '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, 4);
    if (ruleLines.length) {
      return ruleLines.map((text) => ({ text, date: '规则' }));
    }
    const announcements = [
      '请所有参赛选手提前10分钟到达比赛场地，进行签到检录。',
      '比赛开始后5分钟未到场视为弃权，取消本场比赛资格。',
      '请自备球拍和运动鞋，穿着符合比赛要求的运动服装参赛。',
    ];
    if (competition.registrationEndDate) {
      announcements.unshift(
        `报名截止时间：${competition.registrationEndDate.toLocaleDateString('zh-CN')}。`,
      );
    }
    return announcements.slice(0, 4).map((text) => ({ text, date: '公告' }));
  }
}
