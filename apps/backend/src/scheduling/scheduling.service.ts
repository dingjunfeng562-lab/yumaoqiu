import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { Format, MatchStatus, Prisma, TeamCompetitionFormat, VenueRuleMode } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { TeamCompetitionsService } from '../team-competitions/team-competitions.service';
import { hostDisplayLabel } from '../common/event-mix';
import { isByeMatch } from '../common/knockout-placement';
import {
  knockoutPlaceholderNames,
  knockoutPlaceholderSlots,
  knockoutPlaceholdersOnly,
  knockoutSlotKey,
  skeletonFromGroupMatches,
} from '../common/knockout-skeleton';
import { AutoScheduleDto, ClearScheduleDto, CreateVenueDto, KNOCKOUT_ROUND_CODES, KnockoutPlaceholdersDto, UpdateMatchScheduleDto, UpdateVenueDto, SaveGroupVenuesDto } from './dto/scheduling.dto';
import { ScoringGateway } from '../scoring/scoring.gateway';
import type { Tournament, Venue } from '@prisma/client';
import type { BoardMoveDto } from './dto/scheduling.dto';
import {
  SECOND_STAGE_FORMAL_ROUND_NO_BASE,
  isSecondStageFormalRoundNo,
  secondStageDependencyMatchNos,
  secondStageFormalRoundNo,
} from '../common/second-stage-bracket';

const EVENT_TYPE_LABELS: Record<string, string> = {
  MENS_SINGLES: '男子单打',
  WOMENS_SINGLES: '女子单打',
  MENS_DOUBLES: '男子双打',
  WOMENS_DOUBLES: '女子双打',
  MIXED_DOUBLES: '混合双打',
};

// 单项展示顺序：男单、女单、男双、女双、混双。
const EVENT_TYPE_ORDER = ['MENS_SINGLES', 'WOMENS_SINGLES', 'MENS_DOUBLES', 'WOMENS_DOUBLES', 'MIXED_DOUBLES'];

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

// 先打小组赛、小组赛打完才有第二阶段对阵的赛制。
const GROUP_STAGE_FORMATS: Format[] = [Format.GROUP_PLUS_KNOCKOUT, Format.GROUP_PLUS_KNOCKOUT_STD, Format.GROUP_PLUS_PLAYOFF];

/** 组别比赛日期（TournamentGroup.playDates）：只认 YYYY-MM-DD，去重并按日期排序；空的或格式不对按不限（null）。 */
export function normalizePlayDates(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const days = [...new Set(value.filter((day): day is string => typeof day === 'string' && DAY_PATTERN.test(day)))].sort();
  return days.length ? days : null;
}

/** 2026-11-15 → 11月15日 */
function dayLabel(day: string) {
  const [, month, date] = day.split('-').map(Number);
  return `${month}月${date}日`;
}

/** 提示里列日期：最多列 3 天，多了写「等 N 天」。 */
function daysLabel(days: string[]) {
  const shown = days.slice(0, 3).map(dayLabel).join('、');
  return days.length > 3 ? `${shown}等 ${days.length} 天` : shown;
}

type ScheduleStage = NonNullable<AutoScheduleDto['scheduleStage']>;

type RegistrationView = {
  id: string;
  name: string;
  affiliation: string;
  playerIds: string[];
};

type ScheduleMatch = {
  id: string;
  /** 轮空场：淘汰赛首轮一方没有对手、直接晋级，已结束，不用排场地和时间。 */
  isBye: boolean;
  /** 预排的淘汰赛空位（双方还没定）：双方占位名，如「A组第1名」「待定」。 */
  placeholderNames: [string, string] | null;
  groupId: string | null;
  groupName: string | null;
  scheduleLocked: boolean;
  scheduleOverride: boolean;
  unscheduledReason: string | null;
  allowedVenueIds: string[] | null;
  // 生效的场地规则来源：EVENT 单项指定（覆盖组别）；GROUP 组别规则；null 不限制。
  venueRuleScope: 'EVENT' | 'GROUP' | null;
  // 组别比赛日期（YYYY-MM-DD）；null 表示不限。
  allowedDates: string[] | null;
  // 临时改期：管理员确认本场排在组别比赛日期以外。
  dateOverride: boolean;
  team1Id?: string | null;
  team2Id?: string | null;
  teamMatchId?: string | null;
  team1Name?: string | null;
  team2Name?: string | null;
  eventId: string | null;
  eventType: string;
  eventTypeLabel: string;
  round: string;
  roundNo: number;
  matchNo: number;
  // 单个场地内按时间顺序的连续场次序号（第1场、第2场…）；未分配场地时为 null。
  venueSequence: number | null;
  side1Id: string | null;
  side2Id: string | null;
  side1: RegistrationView | null;
  side2: RegistrationView | null;
  status: MatchStatus;
  venueId: string | null;
  venueName: string | null;
  scheduledAt: Date | null;
  durationMinutes: number;
  startedAt: Date | null;
  finishedAt: Date | null;
  dependenciesReady: boolean;
  dependencyMatchIds: string[];
  scheduleStatus: 'WAITING_SCHEDULE' | 'PENDING' | 'LIVE' | 'COMPLETED' | 'CANCELLED';
};

type ConflictItem = {
  type: 'VENUE' | 'PLAYER' | 'DEPENDENCY' | 'UNSCHEDULED' | 'GROUP_VENUE' | 'GROUP_DATE';
  matchIds: string[];
  message: string;
};

type BoardContext = { tournament: Tournament; all: ScheduleMatch[]; venues: Venue[] };

function boardPlacement(m: ScheduleMatch) {
  return { matchId: m.id, scheduledAt: m.scheduledAt?.toISOString() ?? null, venueId: m.venueId,
    durationMinutes: m.durationMinutes, scheduleLocked: m.scheduleLocked, scheduleOverride: m.scheduleOverride,
    dateOverride: m.dateOverride, unscheduledReason: m.unscheduledReason };
}

function boardVersion({ tournament: t, venues, all }: BoardContext) {
  const matches = [...all].sort((a,b) => a.id.localeCompare(b.id)).map(m => [
    boardPlacement(m), m.status, m.startedAt, m.teamMatchId, m.matchNo, m.isBye,
    m.side1?.playerIds, m.side2?.playerIds, m.team1Id, m.team2Id, m.allowedDates,
    m.allowedVenueIds && [...m.allowedVenueIds].sort(), m.dependencyMatchIds,
  ]);
  return createHash('sha256').update(JSON.stringify([t.id, t.startDate, t.endDate, t.schedulingSettings,
    t.dailyStartTime, t.dailyEndTime, t.breakMinutes, venues.map(v => [v.id,v.isActive]), matches])).digest('hex');
}

type BusyInterval = {
  start: number;
  end: number;
  /** 运动员占用来自哪场团体对阵：同一对阵的各子项连着打，不算两场之间的休息。 */
  teamMatchId?: string | null;
  /** 来自哪个项目（单项 id；团体赛统一记 TEAM），兼项间隔只算不同项目之间。 */
  eventKey?: string | null;
};

type DailyBreakInterval = {
  start: number;
  end: number;
};

type DailyWindow = {
  startMinutes: number;
  endMinutes: number;
  breakPeriods: DailyBreakInterval[];
};

const SCHEDULE_TIME_ZONE = 'Asia/Shanghai';
const SCHEDULE_TIME_ZONE_OFFSET_MINUTES = 8 * 60;

const scheduleDateTimeFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: SCHEDULE_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

@Injectable()
export class SchedulingService {
  constructor(private prisma: PrismaService, @Optional() private gateway?: ScoringGateway) {}

  // Every schedule mutation in a tournament is serialized. Notifications run
  // only after commit, so subscribers never fetch a partially applied schedule.
  private async withScheduleTransaction<T>(tournamentId: string, work: (service: SchedulingService) => Promise<T>, notify = true) {
    const result = await this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM Tournament WHERE id = ${tournamentId} FOR UPDATE`;
      return work(new SchedulingService(tx as PrismaService));
    }, { maxWait: 10000, timeout: 60000 });
    if (notify) this.gateway?.emitBracketUpdate({ tournamentId });
    return result;
  }

  private async audit(tournamentId: string, action: string, before: unknown, after: unknown, actorId?: string) {
    return this.prisma.scheduleOperationLog.create({ data: {
      tournamentId, action, actorId,
      before: JSON.parse(JSON.stringify(before)) as Prisma.InputJsonValue,
      after: JSON.parse(JSON.stringify(after)) as Prisma.InputJsonValue,
    } });
  }

  async getScheduleLogs(tournamentId: string) {
    const logs = await this.prisma.scheduleOperationLog.findMany({ where: { tournamentId }, orderBy: { createdAt: 'desc' }, take: 50 });
    const users = await this.prisma.user.findMany({ where: { id: { in: [...new Set(logs.flatMap(log => log.actorId ? [log.actorId] : []))] } }, select: { id: true, username: true } });
    return logs.map(log => ({ ...log, actorName: log.actorId ? users.find(user => user.id === log.actorId)?.username ?? '已删除用户' : '系统' }));
  }

  /**
   * 计算一场比赛生效的场地范围。单项规则优先于组别；单项为 INHERIT 时沿用组别。
   * 团体赛没有 Event 行，只能由组别规则决定，保持原有行为。
   * 自动排程、人工调场、冲突提示与「需调整」统计都走这里，避免几处口径不一致。
   */
  private resolveVenueRule(
    event: { venueRule: VenueRuleMode; allowedVenues: { venueId: string }[] } | null | undefined,
    group: { restrictVenues: boolean; allowedVenues: { venueId: string }[] } | null | undefined,
  ): { allowedVenueIds: string[] | null; venueRuleScope: 'EVENT' | 'GROUP' | null } {
    if (event && event.venueRule !== VenueRuleMode.INHERIT) {
      return {
        allowedVenueIds: event.venueRule === VenueRuleMode.SPECIFIED ? event.allowedVenues.map(v => v.venueId).sort() : null,
        venueRuleScope: 'EVENT',
      };
    }
    if (group?.restrictVenues) {
      return { allowedVenueIds: group.allowedVenues.map(v => v.venueId).sort(), venueRuleScope: 'GROUP' };
    }
    return { allowedVenueIds: null, venueRuleScope: null };
  }

  /** 未排入时的范围描述：单项规则说单项名，组别规则说组别名。 */
  private venueScopeLabel(match: ScheduleMatch) {
    return match.venueRuleScope === 'EVENT' ? match.eventTypeLabel : match.groupName ?? '本组';
  }

  /** 比赛地日期 YYYY-MM-DD。 */
  private scheduleDay(date: Date | number) {
    return this.formatScheduleDateTime(new Date(date)).slice(0, 10);
  }

  /** 赛事开始到结束的每一天（比赛地日期），组别比赛日期只能从这里面选。 */
  private tournamentDays(tournament: { startDate: Date; endDate: Date }) {
    const start = this.scheduleDateParts(tournament.startDate);
    const last = this.scheduleDay(tournament.endDate);
    const days: string[] = [];
    for (let offset = 0; offset < 366; offset += 1) {
      const { year, month, day } = this.addScheduleDays(start, offset);
      const key = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      if (key > last) break;
      days.push(key);
    }
    return days;
  }

  private tournamentRangeLabel(days: string[]) {
    if (!days.length) return '赛事日期设置有误';
    return days.length === 1 ? dayLabel(days[0]) : `${dayLabel(days[0])}至${dayLabel(days[days.length - 1])}`;
  }

  /** 本场排在组别比赛日期以外的日子。组别不限日期、本场还没排时间都不算。 */
  private outsideGroupDates(allowedDates: string[] | null, scheduledAt: Date | null | undefined) {
    return Boolean(scheduledAt && allowedDates && !allowedDates.includes(this.scheduleDay(scheduledAt)));
  }

  async getGroupVenues(tournamentId: string) {
    await this.ensureTournament(tournamentId);
    const groups = await this.prisma.tournamentGroup.findMany({
      where: { tournamentId },
      include: {
        allowedVenues: true,
        events: { include: { allowedVenues: true } },
      },
      orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
    });
    return groups.map(group => ({
      groupId: group.id, name: group.name, restrictVenues: group.restrictVenues,
      venueIds: group.allowedVenues.map(v => v.venueId).sort(),
      // 本组比赛日期，空数组表示不限。
      playDates: normalizePlayDates(group.playDates) ?? [],
      // 组别下每个单项的场地规则，供「组别场地分配」精确到男子单打等单项。
      events: [...group.events]
        .sort((a, b) => EVENT_TYPE_ORDER.indexOf(a.type) - EVENT_TYPE_ORDER.indexOf(b.type))
        .map(event => ({
          eventId: event.id,
          type: event.type,
          name: EVENT_TYPE_LABELS[event.type] ?? event.type,
          venueRule: event.venueRule,
          venueIds: event.allowedVenues.map(v => v.venueId).sort(),
        })),
    }));
  }

  async saveGroupVenues(tournamentId: string, dto: SaveGroupVenuesDto, actorId?: string) {
    return this.withScheduleTransaction(tournamentId, async service => {
      const before = await service.getGroupVenues(tournamentId);
      const venues = await service.listVenues(tournamentId);
      const groupIds = new Set(before.map(group => group.groupId));
      const eventGroupIds = new Map(before.flatMap(group => group.events.map(event => [event.eventId, group.groupId] as const)));
      if (new Set(dto.groups.map(g => g.groupId)).size !== dto.groups.length) throw new BadRequestException('组别不能重复');
      const eventRules = dto.events ?? [];
      if (new Set(eventRules.map(e => e.eventId)).size !== eventRules.length) throw new BadRequestException('单项不能重复');
      const activeVenueIds = new Set(venues.filter(v => v.isActive).map(v => v.id));
      const checkVenues = (venueIds: string[]) => venueIds.some(id => !activeVenueIds.has(id));
      const tournamentDays = service.tournamentDays(await service.ensureTournament(tournamentId));
      for (const rule of dto.groups) {
        if (!groupIds.has(rule.groupId)) throw new BadRequestException('组别必须属于当前赛事');
        if (rule.restrictVenues && !rule.venueIds.length) throw new BadRequestException('指定场地模式至少选择一片场地');
        if (checkVenues(rule.venueIds)) throw new BadRequestException('请选择当前赛事已启用的场地');
        // 比赛日期只能选赛事日期内的日子；不传（旧客户端）保持原值，空数组为不限。
        const playDates = rule.playDates === undefined ? undefined : normalizePlayDates(rule.playDates);
        const outsideDays = (playDates ?? []).filter(day => !tournamentDays.includes(day));
        if (outsideDays.length) {
          const name = before.find(group => group.groupId === rule.groupId)?.name ?? '';
          throw new BadRequestException(`「${name}」的比赛日期 ${daysLabel(outsideDays)} 不在赛事日期内（${service.tournamentRangeLabel(tournamentDays)}），请重新选择`);
        }
        await service.prisma.tournamentGroup.update({ where: { id: rule.groupId }, data: {
          restrictVenues: rule.restrictVenues,
          ...(playDates === undefined ? {} : { playDates: playDates ?? Prisma.DbNull }),
        } });
        await service.prisma.groupVenue.deleteMany({ where: { groupId: rule.groupId } });
        if (rule.restrictVenues) await service.prisma.groupVenue.createMany({ data: [...new Set(rule.venueIds)].map(venueId => ({ groupId: rule.groupId, venueId })) });
      }
      for (const rule of eventRules) {
        if (!eventGroupIds.has(rule.eventId)) throw new BadRequestException('单项必须属于当前赛事');
        if (rule.venueRule === VenueRuleMode.SPECIFIED && !rule.venueIds.length) throw new BadRequestException('指定场地的单项至少选择一片场地');
        if (rule.venueRule !== VenueRuleMode.INHERIT && checkVenues(rule.venueIds)) throw new BadRequestException('请选择当前赛事已启用的场地');
        await service.prisma.event.update({ where: { id: rule.eventId }, data: { venueRule: rule.venueRule } });
        await service.prisma.eventVenue.deleteMany({ where: { eventId: rule.eventId } });
        if (rule.venueRule === VenueRuleMode.SPECIFIED) {
          await service.prisma.eventVenue.createMany({ data: [...new Set(rule.venueIds)].map(venueId => ({ eventId: rule.eventId, venueId })) });
        }
      }
      const groups = await service.getGroupVenues(tournamentId);
      const matches = await service.loadScheduleMatches(tournamentId);
      // 规则保存不挪比赛：场地或日期不符合新规则的未开始比赛只计数，赛程表里标「需调场」「需改期」。
      const affected = matches.filter(m => m.status === MatchStatus.PENDING && (
        (m.venueId && m.allowedVenueIds && !m.allowedVenueIds.includes(m.venueId) && !m.scheduleOverride)
        || (service.outsideGroupDates(m.allowedDates, m.scheduledAt) && !m.dateOverride)));
      await service.audit(tournamentId, 'GROUP_VENUES', before, groups, actorId);
      return { groups, affectedMatchCount: affected.length };
    }, false);
  }

  listVenues(tournamentId: string) {
    return this.prisma.venue.findMany({
      where: { tournamentId },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
    });
  }

  async createVenue(tournamentId: string, dto: CreateVenueDto) {
    return this.withScheduleTransaction(tournamentId, async service => {
      await service.ensureTournament(tournamentId);
      return service.prisma.venue.create({ data: { tournamentId, name: dto.name, sortOrder: dto.sortOrder ?? 0 } });
    });
  }

  async updateVenue(id: string, dto: UpdateVenueDto) {
    const venue = await this.ensureVenue(id);
    return this.withScheduleTransaction(venue.tournamentId, service => service.prisma.venue.update({
      where: { id },
      data: dto,
    }));
  }

  async removeVenue(id: string) {
    const venue = await this.ensureVenue(id);
    return this.withScheduleTransaction(venue.tournamentId, async service => {
      const linkedMatches = await service.prisma.match.count({ where: { venueId: id } });
      if (linkedMatches > 0) return service.prisma.venue.update({ where: { id }, data: { isActive: false } });
      return service.prisma.venue.delete({ where: { id: venue.id } });
    });
  }

  async getSchedule(tournamentId: string, eventId?: string, actorId?: string) {
    const tournament = await this.ensureTournament(tournamentId);
    const [venues, allMatches, groups] = await Promise.all([
      this.listVenues(tournamentId),
      this.loadScheduleMatches(tournamentId),
      this.getGroupVenues(tournamentId),
    ]);
    const matches = eventId ? allMatches.filter(m => m.eventId === eventId) : allMatches;
    const visibleIds = new Set(matches.map(m => m.id));
    const conflicts = this.detectConflicts(allMatches).filter(c => c.matchIds.some(id => visibleIds.has(id)));
    const conflictMap = new Map<string, ConflictItem[]>();
    for (const conflict of conflicts) {
      for (const matchId of conflict.matchIds) {
        const list = conflictMap.get(matchId) ?? [];
        list.push(conflict);
        conflictMap.set(matchId, list);
      }
    }
    const version = boardVersion({ tournament, venues, all: allMatches });

    return {
      groups,
      // 「组别场地与日期」里比赛日期的可选范围：赛事开始到结束的每一天。
      tournamentDays: this.tournamentDays(tournament),
      teamCourtLimits: eventId ? [] : await this.teamCourtLimits(tournamentId),
      boardVersion: version,
      boardGap: (tournament.schedulingSettings as { breakMinutes?: number } | null)?.breakMinutes ?? tournament.breakMinutes,
      // 刷新后仍能撤回上一步：只有「本人最近一次调场」且排程板没被别人改动过才返回。
      undoable: actorId ? await this.undoableOperation(tournamentId, actorId, version) : null,
      venues,
      matches: matches.map((match) => ({
        ...match,
        scheduledAt: match.scheduledAt?.toISOString() ?? null,
        scheduledAtLocal: match.scheduledAt ? this.formatScheduleDateTime(match.scheduledAt) : null,
        startedAt: match.startedAt?.toISOString() ?? null,
        finishedAt: match.finishedAt?.toISOString() ?? null,
        conflicts: conflictMap.get(match.id) ?? [],
      })),
      conflicts,
    };
  }

  private async teamCourtLimits(tournamentId: string) {
    const competitions = await this.prisma.teamCompetition.findMany({
      where: { tournamentId }, include: { _count: { select: { teams: true, teamMatches: true } } },
    });
    const eventCount = await this.prisma.event.count({ where: { tournamentId } });
    return competitions.filter(c => c.format === 'ROUND_ROBIN' && c._count.teams >= 2 && c._count.teamMatches > 0)
      .map(c => ({ competitionId: c.id, name: c.name, teamCount: c._count.teams,
        maxCourts: Math.floor(c._count.teams / 2), canAdjust: competitions.length === 1 && eventCount === 0 }));
  }

  async autoSchedule(dto: AutoScheduleDto, actorId?: string) {
    return this.withScheduleTransaction(dto.tournamentId, service => service.autoScheduleInternal(dto, actorId), !dto.preview);
  }

  private async autoScheduleInternal(dto: AutoScheduleDto, actorId?: string) {
    const tournament = await this.prisma.tournament.findUnique({
      where: { id: dto.tournamentId },
      select: {
        defaultMatchMinutes: true,
        breakMinutes: true,
        dailyStartTime: true,
        dailyEndTime: true,
        startDate: true,
        endDate: true,
      },
    });
    if (!tournament) throw new NotFoundException('赛事不存在');

    const startAt = this.parseScheduleDate(dto.startAt, dto.startAtLocal, '开始时间无效');
    const matchMinutes = dto.matchMinutes ?? tournament.defaultMatchMinutes;
    const breakMinutes = dto.breakMinutes ?? tournament.breakMinutes;
    const dailyWindow = this.parseDailyWindow(
      dto.dailyStartTime ?? tournament.dailyStartTime,
      dto.dailyEndTime ?? tournament.dailyEndTime,
      dto.breakPeriods,
    );
    if (dto.overrideMatchMinutes && this.longestPlayableMinutes(dailyWindow) < matchMinutes) {
      throw new BadRequestException('每日可排程时段不足以安排一场比赛，请调整起止时间或休息时段');
    }
    const earliestScheduleStart = Math.max(
      startAt.getTime(),
      this.withMinutesOfDay(tournament.startDate, dailyWindow.startMinutes).getTime(),
    );
    const scheduleStage: ScheduleStage = dto.scheduleStage ?? 'all';
    // 「全部场次」可以让第二阶段另起一个开始时间（例如第二天早上），两个阶段不连着排。
    const secondStageStartAt = scheduleStage === 'all' && (dto.secondStageStartAt || dto.secondStageStartAtLocal)
      ? this.parseScheduleDate(dto.secondStageStartAt ?? '', dto.secondStageStartAtLocal, '第二阶段开始时间无效')
      : null;
    if (secondStageStartAt && secondStageStartAt.getTime() < startAt.getTime()) {
      throw new BadRequestException('第二阶段开始时间不能早于首日开始时间');
    }
    const playerRestMs = (dto.playerRestMinutes ?? 0) * 60 * 1000;
    // 兼项：同一人不同项目的两场之间至少隔 N 场比赛的时间（单场预估时长 + 场间间隔）。
    const crossEventRestMs = (dto.crossEventGapMatches ?? 0) * (matchMinutes + breakMinutes) * 60 * 1000;
    const eventKeyOf = (match: { eventId: string | null; teamMatchId?: string | null }) => match.eventId ?? (match.teamMatchId ? 'TEAM' : null);
    // 排程范围：多选单项 > 单个单项 > 全部（含团体赛）。
    const scopeEventIds = dto.eventIds?.length ? dto.eventIds : dto.eventId ? [dto.eventId] : null;
    const inScope = (match: { eventId: string | null }) => !scopeEventIds || (match.eventId !== null && scopeEventIds.includes(match.eventId));

    const venueWhere: Prisma.VenueWhereInput = {
      tournamentId: dto.tournamentId,
      isActive: true,
      ...(dto.venueIds?.length ? { id: { in: dto.venueIds } } : {}),
    };
    const venues = await this.prisma.venue.findMany({
      where: venueWhere,
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
    });
    if (!venues.length) throw new BadRequestException('请先维护至少一个可用场地');
    if (dto.venueIds?.length && venues.length !== new Set(dto.venueIds).size) {
      throw new BadRequestException('所选场地必须来自当前赛事且处于启用状态');
    }

    const scopeMatches = await this.prisma.match.findMany({
      where: this.tournamentMatches(dto.tournamentId, dto.eventId, dto.eventIds),
      include: {
        event: { include: { group: { include: { allowedVenues: true } }, allowedVenues: true } },
        teamMatch: { include: { teamCompetition: { include: { group: { include: { allowedVenues: true } } } } } },
      },
      // 最后按 id 排：多个项目的场次 roundNo、matchNo 会相同，不定死顺序时数据库每次返回的先后可能不同，
      // 预览指纹就对不上，「应用排程」一直提示重新预览（线上 MariaDB 多选单项时出现过）。
      orderBy: [{ roundNo: 'asc' }, { matchNo: 'asc' }, { id: 'asc' }],
    });
    if (!scopeMatches.length) throw new BadRequestException('暂无可排程场次，请先完成抽签编排');
    const courtLimits = scopeEventIds ? [] : await this.teamCourtLimits(dto.tournamentId);
    const limitsByCompetition = new Map(courtLimits.map(limit => [limit.competitionId, limit.maxCourts]));
    const stageOf = (match: (typeof scopeMatches)[number]) => this.matchStage(match);
    // 只排选中的淘汰赛轮次（各项目同名轮次一起排）；小组赛、排位赛等没有轮次代码的场次不排。
    const rounds = dto.rounds?.length ? new Set(dto.rounds) : null;
    const targetMatches = scopeMatches.filter((match) =>
      (scheduleStage === 'all' || stageOf(match) === scheduleStage)
      && (!rounds || (this.knockoutRoundCode(match) !== null && rounds.has(this.knockoutRoundCode(match)!))));
    if (!targetMatches.length) {
      if (rounds) throw new BadRequestException('当前范围没有所选轮次的场次（淘汰赛要等小组赛打完才生成）');
      throw new BadRequestException(
        scheduleStage === 'second'
          ? '当前范围暂无第二阶段可排程场次'
          : scheduleStage === 'first'
            ? '当前范围暂无第一阶段可排程场次'
            : '当前范围暂无可排程场次',
      );
    }

    const matchMap = new Map(
      scopeMatches
        .filter((match) => match.eventId)
        .map((match) => [this.matchKey(match.eventId!, match.roundNo, match.matchNo), match]),
    );
    const groups = await this.getGroupVenues(dto.tournamentId);
    const groupMap = new Map(groups.map(group => [group.groupId, group]));
    const groupFor = (match: (typeof scopeMatches)[number]) => groupMap.get(match.event?.groupId ?? match.teamMatch?.teamCompetition.groupId ?? '');
    // 候选场地与人工调场、冲突提示共用同一套生效规则：单项优先、组别兜底。
    const venueRuleFor = (match: (typeof scopeMatches)[number]) =>
      this.resolveVenueRule(match.event, match.event?.group ?? match.teamMatch?.teamCompetition.group);
    const eligibleVenues = (match: (typeof scopeMatches)[number]) => {
      const allowed = venueRuleFor(match).allowedVenueIds;
      return allowed ? venues.filter(venue => allowed.includes(venue.id)) : venues;
    };
    // 组别比赛日期：只取赛事日期内的日子。设了日期但都不在赛事日期内时为空数组（排不进，提示重新设置）；null 为不限。
    const tournamentDays = this.tournamentDays(tournament);
    const playDaysById = new Map(scopeMatches.map(match => {
      const days = normalizePlayDates((match.event?.group ?? match.teamMatch?.teamCompetition.group)?.playDates);
      return [match.id, days ? days.filter(day => tournamentDays.includes(day)) : null] as const;
    }));
    // 日期限制越紧的越先排，免得不限日期的组别先占满这几天。
    const playDayCount = (match: (typeof scopeMatches)[number]) => playDaysById.get(match.id)?.length ?? Number.MAX_SAFE_INTEGER;
    const allScheduled = await this.loadScheduleMatches(dto.tournamentId);
    const fingerprint = createHash('sha256').update(JSON.stringify({ tournament, groups, venues,
      matches: allScheduled, scopeMatches,
      options: { ...dto, preview: undefined, fingerprint: undefined },
    })).digest('hex');
    if (dto.fingerprint && dto.fingerprint !== fingerprint) throw new ConflictException('赛程、场地或规则已变化，请重新预览后应用');
    const movable = targetMatches.filter(match => match.status === MatchStatus.PENDING && !match.startedAt && !match.scheduleLocked);
    // 「只排还没安排的场次」：已有场地和时间的保持不动，和人工固定的一样当作占用。
    const alreadyPlaced = (match: (typeof scopeMatches)[number]) => Boolean(match.scheduledAt && match.venueId);
    const keptMatches = dto.onlyUnscheduled ? movable.filter(alreadyPlaced) : [];
    const adjustableIds = new Set(movable.filter(match => !dto.onlyUnscheduled || !alreadyPlaced(match)).map(match => match.id));
    if (dto.onlyUnscheduled && !adjustableIds.size && keptMatches.length) {
      throw new BadRequestException(`当前范围内未开始的 ${keptMatches.length} 场比赛都已安排了场地和时间，没有需要新排的场次；如需整体重排，请取消勾选「只排还没安排时间的场次」`);
    }
    const anchors = allScheduled.filter(match => !adjustableIds.has(match.id) && Boolean(match.scheduledAt) && match.status !== MatchStatus.CANCELLED);
    // 淘汰赛等后续场次要等前面的比赛打完：至少隔场间间隔，设了运动员休息时间时取两者较大值。
    const releaseGapMinutes = Math.max(breakMinutes, dto.playerRestMinutes ?? 0);
    const reasons = new Map<string, string>();
    // 每场的「后续比赛最早可开始时间」（结束 + 间隔），按场次 id 记录，已排的和本次新排的都在里面。
    const releaseById = new Map<string, number>();
    const venueBusy = new Map<string, BusyInterval[]>(
      (await this.listVenues(dto.tournamentId)).map((venue) => [venue.id, []]),
    );
    const playerBusy = new Map<string, BusyInterval[]>();
    for (const anchor of anchors) {
      const endAt = this.addMinutes(anchor.scheduledAt!, anchor.durationMinutes).getTime();
      releaseById.set(anchor.id, this.addMinutes(anchor.scheduledAt!, anchor.durationMinutes + releaseGapMinutes).getTime());
      if (anchor.venueId && venueBusy.has(anchor.venueId)) {
        this.addBusyInterval(venueBusy, anchor.venueId, {
          start: anchor.scheduledAt!.getTime(),
          end: this.addMinutes(anchor.scheduledAt!, anchor.durationMinutes + breakMinutes).getTime(),
        });
      }
      for (const playerId of this.matchPlayerIds(anchor)) {
        this.addBusyInterval(playerBusy, playerId, {
          start: anchor.scheduledAt!.getTime(),
          end: endAt,
          teamMatchId: anchor.teamMatchId,
          eventKey: eventKeyOf(anchor),
        });
      }
    }

    const registrationMap = await this.registrationMap(
      scopeMatches.flatMap((match) => [match.side1Id, match.side2Id]),
    );
    const eventTypeRank = new Map((dto.eventTypeOrder ?? []).map((type, index) => [type, index]));
    const scheduledEndByKey = new Map<string, number>();
    const teamRelease = new Map<string, number>();
    const roundRelease = new Map<string, number>();
    const teamVenue = new Map<string, string>();
    const targetTeamMatchIds = new Set(targetMatches.map(match => match.teamMatchId).filter(Boolean));
    for (const fixed of allScheduled.filter(match => match.teamMatchId && targetTeamMatchIds.has(match.teamMatchId) && match.venueId && (match.status === MatchStatus.LIVE || match.status === MatchStatus.COMPLETED || match.scheduleLocked))) {
      const currentVenue = teamVenue.get(fixed.teamMatchId!);
      if (currentVenue && currentVenue !== fixed.venueId) throw new ConflictException('同一团体对阵的已开赛子项使用了不同场地，请先核对原排程');
      teamVenue.set(fixed.teamMatchId!, fixed.venueId!);
    }
    const scopeById = new Map(scopeMatches.map(match => [match.id, match]));
    for (const anchor of anchors) {
      if (anchor.teamMatchId && anchor.scheduledAt) teamRelease.set(anchor.teamMatchId, Math.max(teamRelease.get(anchor.teamMatchId) ?? 0, this.addMinutes(anchor.scheduledAt, anchor.durationMinutes + breakMinutes).getTime()));
      const competitionId = scopeById.get(anchor.id)?.teamMatch?.teamCompetitionId;
      if (competitionId && limitsByCompetition.has(competitionId) && anchor.scheduledAt) {
        const key = `${competitionId}:${anchor.roundNo}`;
        roundRelease.set(key, Math.max(roundRelease.get(key) ?? 0, this.addMinutes(anchor.scheduledAt, anchor.durationMinutes + breakMinutes).getTime()));
      }
      if (!anchor.eventId || !anchor.scheduledAt) continue;
      scheduledEndByKey.set(
        this.matchKey(anchor.eventId, anchor.roundNo, anchor.matchNo),
        this.addMinutes(anchor.scheduledAt, anchor.durationMinutes + releaseGapMinutes).getTime(),
      );
    }

    const schedulableMatches = targetMatches
      .filter((match) => adjustableIds.has(match.id))
      .sort((a, b) => {
        // 第二阶段另定开始时间时，先把第一阶段（含其他项目没打完的小组赛）排完，再排第二阶段；
        // 紧接时沿用原来的做法，A-H 第二阶段的场次在前置比赛排好后优先安排。
        const stagePriority = secondStageStartAt
          ? Number(stageOf(a) === 'second') - Number(stageOf(b) === 'second')
          : (dto.prioritizeSecondStage ?? true)
            ? Number(!isSecondStageFormalRoundNo(a.roundNo)) -
              Number(!isSecondStageFormalRoundNo(b.roundNo))
            : 0;
        const aRank = eventTypeRank.get(a.event?.type ?? '') ?? Number.MAX_SAFE_INTEGER;
        const bRank = eventTypeRank.get(b.event?.type ?? '') ?? Number.MAX_SAFE_INTEGER;
        return stagePriority || aRank - bRank || playDayCount(a) - playDayCount(b) || this.roundOrder(a) - this.roundOrder(b) || eligibleVenues(a).length - eligibleVenues(b).length
          || (a.teamMatchId ?? '').localeCompare(b.teamMatchId ?? '') || a.matchNo - b.matchNo;
      });

    const updates: Array<{ matchId: string; venueId: string; scheduledAt: Date; minutes: number }> = [];
    // Topological selection preserves dependencies even when stage priority
    // places a later round first. Never place a dependent whose upstream did not fit.
    const remaining = [...schedulableMatches];
    // 小组类赛制（小组+淘汰、小组+交叉排位）的第二阶段要等本项目小组赛全部打完才有对阵，
    // 所以排在本项目第一阶段最后一场之后；本次要排的第一阶段场次没排完之前先不排它。
    const waitsForFirstStage = (match: (typeof scopeMatches)[number]) =>
      Boolean(match.event && GROUP_STAGE_FORMATS.includes(match.event.format) && stageOf(match) === 'second');
    const remainingFirstStage = new Map<string, number>();
    for (const item of remaining) {
      if (item.eventId && stageOf(item) === 'first') remainingFirstStage.set(item.eventId, (remainingFirstStage.get(item.eventId) ?? 0) + 1);
    }
    const firstStageRelease = new Map<string, { release: number; missing: boolean }>();
    const firstStageReleaseFor = (eventId: string) => {
      let result = firstStageRelease.get(eventId);
      if (!result) {
        result = { release: 0, missing: false };
        for (const item of scopeMatches) {
          if (item.eventId !== eventId || stageOf(item) !== 'first' || item.status === MatchStatus.CANCELLED) continue;
          const release = releaseById.get(item.id);
          if (release !== undefined) result.release = Math.max(result.release, release);
          // 没开始又没排上的才算缺；已完赛或已开赛但没有排程记录的不挡后面。
          else if (item.status === MatchStatus.PENDING) result.missing = true;
        }
        firstStageRelease.set(eventId, result);
      }
      return result;
    };
    while (remaining.length) {
      const index = remaining.findIndex(item =>
        !(waitsForFirstStage(item) && (remainingFirstStage.get(item.eventId!) ?? 0) > 0)
        && !this.dependencyMatches(item, matchMap).some(dep => remaining.some(m => m.id === dep.id)));
      if (index < 0) { for (const item of remaining) reasons.set(item.id, '前置比赛依赖异常，请核对签表'); break; }
      const [match] = remaining.splice(index, 1);
      if (match.eventId && stageOf(match) === 'first' && remainingFirstStage.has(match.eventId)) {
        remainingFirstStage.set(match.eventId, remainingFirstStage.get(match.eventId)! - 1);
      }
      const missingDependency = this.dependencyMatches(match, matchMap).some(dep =>
        dep.status !== MatchStatus.COMPLETED && !scheduledEndByKey.has(this.matchKey(dep.eventId!, dep.roundNo, dep.matchNo)));
      if (missingDependency) { reasons.set(match.id, '前置比赛尚未排入，请先安排前置比赛'); continue; }
      const firstStage = waitsForFirstStage(match) ? firstStageReleaseFor(match.eventId!) : null;
      if (firstStage?.missing) { reasons.set(match.id, '本项目第一阶段还有比赛没排上，请先安排第一阶段'); continue; }
      const playerIds = [
        ...this.playerIds(registrationMap.get(match.side1Id!)),
        ...this.playerIds(registrationMap.get(match.side2Id!)),
        ...[match.teamMatch?.team1Id, match.teamMatch?.team2Id].filter(Boolean).map(id => `team:${id}`),
      ];
      const perMatchMinutes = dto.overrideMatchMinutes ? matchMinutes : match.durationMinutes ?? match.event?.defaultMatchMinutes ?? matchMinutes;
      if (this.longestPlayableMinutes(dailyWindow) < perMatchMinutes) { reasons.set(match.id, '每日连续可用时段不足以容纳本场比赛'); continue; }
      const playDays = playDaysById.get(match.id) ?? null;
      if (playDays && !playDays.length) {
        reasons.set(match.id, `${groupFor(match)?.name ?? '本组'}设置的比赛日期不在赛事日期内，请在「组别场地与日期」里重新选择`);
        continue;
      }
      const dependencyReleaseTime = this.dependencyReleaseTime(match, matchMap, scheduledEndByKey);
      const competitionId = match.teamMatch?.teamCompetitionId;
      const courtLimit = competitionId ? limitsByCompetition.get(competitionId) : undefined;
      const previousRoundEnd = competitionId && courtLimit ? roundRelease.get(`${competitionId}:${match.roundNo - 1}`) ?? 0 : 0;
      const stageStart = secondStageStartAt && stageOf(match) === 'second' ? secondStageStartAt.getTime() : 0;
      const earliestMatchStart = Math.max(earliestScheduleStart, stageStart, firstStage?.release ?? 0, dependencyReleaseTime, previousRoundEnd, match.teamMatchId ? teamRelease.get(match.teamMatchId) ?? 0 : 0);
      const fixedVenue = match.teamMatchId ? teamVenue.get(match.teamMatchId) : undefined;
      const allowed = eligibleVenues(match);
      // Already-started team encounters remain on their original court even
      // after a group rule changes; preserve that explicit historical exception.
      const fixed = fixedVenue ? (await this.listVenues(dto.tournamentId)).find(v => v.id === fixedVenue && v.isActive) : undefined;
      const candidates = (fixedVenue ? (fixed ? [fixed] : []) : allowed)
        .map(venue => ({ venue, isBorrow: false }))
        .filter(({ venue }) => !fixedVenue || venue.id === fixedVenue)
        .map(({ venue, isBorrow }) => ({
          venue,
          isBorrow,
          startTime: this.findEarliestStart(
            venue.id,
            earliestMatchStart,
            perMatchMinutes,
            breakMinutes,
            dailyWindow,
            tournament.endDate,
            playerIds,
            venueBusy,
            playerBusy,
            playDays,
            playerRestMs,
            match.teamMatchId,
            crossEventRestMs,
            eventKeyOf(match),
          ),
        }))
        .filter(
          (
            candidate,
          ): candidate is { venue: (typeof venues)[number]; isBorrow: boolean; startTime: number } =>
            candidate.startTime !== null,
        );
      // 排不入指定场地的比赛保留待排程并给出原因。
      if (!candidates.length) {
        const scopeName = venueRuleFor(match).venueRuleScope === 'EVENT'
          ? EVENT_TYPE_LABELS[match.event?.type ?? ''] ?? '本单项'
          : groupFor(match)?.name ?? '本组';
        reasons.set(match.id, !allowed.length && !fixedVenue
          ? `${scopeName}指定场地与本次启用场地无交集，请调整场地范围`
          : playDays
            ? `${groupFor(match)?.name ?? '本组'}的比赛日期（${daysLabel(playDays)}）内已无空位，请增加场地、延长每日时间或增加比赛日期`
            : stageStart
              ? '第二阶段开始时间之后，赛事日期内已无空位，请提前第二阶段开始时间、增加场地或延长时间'
              : '指定场地在赛事日期和可用时段内已无空位，请增加场地或延长时间');
        continue;
      }
      // 同一可用范围内优先最早时间，再按场地序号稳定排序。
      candidates.sort(
        (a, b) =>
          this.dayKey(a.startTime) - this.dayKey(b.startTime) ||
          Number(a.isBorrow) - Number(b.isBorrow) ||
          a.startTime - b.startTime ||
          a.venue.sortOrder - b.venue.sortOrder,
      );
      const winner = candidates[0];
      const scheduledAt = new Date(winner.startTime);
      const matchEndAt = this.addMinutes(scheduledAt, perMatchMinutes).getTime();
      if (competitionId && courtLimit) {
        const key = `${competitionId}:${match.roundNo}`;
        roundRelease.set(key, Math.max(roundRelease.get(key) ?? 0, matchEndAt + breakMinutes * 60000));
      }
      if (match.teamMatchId) {
        teamRelease.set(match.teamMatchId, this.addMinutes(scheduledAt, perMatchMinutes + breakMinutes).getTime());
        teamVenue.set(match.teamMatchId, winner.venue.id);
      }

      updates.push({ matchId: match.id, venueId: winner.venue.id, scheduledAt, minutes: perMatchMinutes });
      releaseById.set(match.id, this.addMinutes(scheduledAt, perMatchMinutes + releaseGapMinutes).getTime());
      if (match.eventId) {
        scheduledEndByKey.set(
          this.matchKey(match.eventId, match.roundNo, match.matchNo),
          this.addMinutes(scheduledAt, perMatchMinutes + releaseGapMinutes).getTime(),
        );
      }
      this.addBusyInterval(venueBusy, winner.venue.id, {
        start: scheduledAt.getTime(),
        end: this.addMinutes(scheduledAt, perMatchMinutes + breakMinutes).getTime(),
      });
      for (const playerId of playerIds) {
        this.addBusyInterval(playerBusy, playerId, {
          start: scheduledAt.getTime(),
          end: matchEndAt,
          teamMatchId: match.teamMatchId,
          eventKey: eventKeyOf(match),
        });
      }
    }

    const projected = allScheduled.map(match => {
      if (!adjustableIds.has(match.id)) return match;
      const update = updates.find(item => item.matchId === match.id);
      return { ...match, venueId: update?.venueId ?? null, scheduledAt: update?.scheduledAt ?? null,
        venueName: venues.find(v => v.id === update?.venueId)?.name ?? match.venueName,
        durationMinutes: update?.minutes ?? match.durationMinutes,
        scheduleLocked: false, scheduleOverride: Boolean(update && match.allowedVenueIds && !match.allowedVenueIds.includes(update.venueId)),
        // 自动排程只排在组别比赛日期内，这里正常总是 false。
        dateOverride: this.outsideGroupDates(match.allowedDates, update?.scheduledAt),
        unscheduledReason: reasons.get(match.id) ?? null };
    });
    // A locked downstream match must not be invalidated by a rebuilt upstream.
    const hardConflicts = this.detectPlacementConflicts(projected, breakMinutes)
      .filter(c => c.matchIds.some(id => adjustableIds.has(id)));
    if (hardConflicts.length) throw new ConflictException(hardConflicts[0].message);
    const summaryStats = (items: ScheduleMatch[]) => ({
      scheduled: items.filter(m => m.scheduledAt && m.venueId).length,
      unscheduled: items.filter(m => m.status === MatchStatus.PENDING && (!m.scheduledAt || !m.venueId)).length,
      estimatedEnd: items.some(m => m.scheduledAt) ? new Date(Math.max(...items.filter(m => m.scheduledAt).map(m => this.endTime(m).getTime()))).toISOString() : null,
    });
    const summary = groups.map(group => {
      const items = projected.filter(m => m.groupId === group.groupId && inScope(m));
      return {
        ...group,
        ...summaryStats(items),
        // 精确到单项：男子单打等各自的已排/未排与预计结束。
        events: group.events.map(event => ({
          ...event,
          ...summaryStats(items.filter(m => m.eventId === event.eventId)),
        })),
      };
    });
    const preview = { fingerprint, groups: summary, scheduledCount: updates.length,
      preservedCount: targetMatches.filter(m => m.scheduleLocked).length,
      // 勾了「只排还没安排的场次」时保持原样的已排场次。
      keptCount: keptMatches.length,
      unscheduled: [...reasons].map(([matchId, reason]) => ({ matchId, reason })),
      matches: projected.filter(m => inScope(m)).map(m => ({ ...m, scheduledAt: m.scheduledAt?.toISOString() ?? null })),
    };
    if (dto.preview) return { preview };
    for (const match of projected.filter(m => adjustableIds.has(m.id))) {
      const original = scopeMatches.find(m => m.id === match.id)!;
      const changed = await this.prisma.match.updateMany({
        where: { id: match.id, status: MatchStatus.PENDING, startedAt: null, updatedAt: original.updatedAt },
        data: { venueId: match.venueId, scheduledAt: match.scheduledAt, durationMinutes: match.durationMinutes,
          scheduleLocked: false, scheduleOverride: match.scheduleOverride, dateOverride: match.dateOverride, unscheduledReason: match.unscheduledReason },
      });
      if (changed.count !== 1) throw new ConflictException('比赛状态已变化，请重新预览');
    }
    await this.prisma.tournament.update({ where: { id: dto.tournamentId }, data: {
      schedulingSettings: { dailyStartTime: dto.dailyStartTime ?? tournament.dailyStartTime,
        dailyEndTime: dto.dailyEndTime ?? tournament.dailyEndTime, breakMinutes,
        playerRestMinutes: dto.playerRestMinutes ?? 0, crossEventGapMatches: dto.crossEventGapMatches ?? 0,
        matchMinutes, breakPeriods: (dto.breakPeriods ?? []).map(p => ({ startTime: p.startTime, durationMinutes: p.durationMinutes })) },
    } });
    await this.audit(dto.tournamentId, 'AUTO', allScheduled.filter(m => adjustableIds.has(m.id)).map(m => this.placement(m)),
      projected.filter(m => adjustableIds.has(m.id)).map(m => this.placement(m)), actorId);
    return this.getSchedule(dto.tournamentId, dto.eventId);
  }

  private placeholderEventLabel(event: { type: string; group?: { name: string } | null }) {
    return `${event.group?.name ? `${event.group.name} ` : ''}${EVENT_TYPE_LABELS[event.type] ?? event.type}`;
  }

  private async placeholderEvents(dto: KnockoutPlaceholdersDto) {
    return this.prisma.event.findMany({
      where: { tournamentId: dto.tournamentId, mixHostId: null, ...(dto.eventIds?.length ? { id: { in: dto.eventIds } } : {}) },
      include: {
        group: { select: { name: true } },
        matches: { select: { id: true, round: true, roundNo: true, matchNo: true, side1Id: true, side2Id: true, status: true, startedAt: true } },
      },
      orderBy: [{ id: 'asc' }],
    });
  }

  /**
   * 预排淘汰赛空位：「小组循环+淘汰（标准2023）」出线超过 8 人、淘汰赛还没生成的单项，按出线后同一排法
   * （buildKnockoutSkeleton）先建出各轮非轮空的场次（双方为空、未开始），之后像普通场次一样排时间场地。
   * 小组赛打完后 scoring.fillGroupKnockoutIfReady 按（roundNo、matchNo、round）把出线选手填进这些场次，
   * 时间场地不变；轮空场那时再建。
   */
  async createKnockoutPlaceholders(dto: KnockoutPlaceholdersDto, actorId?: string) {
    return this.withScheduleTransaction(dto.tournamentId, async service => {
      const tournament = await service.ensureTournament(dto.tournamentId);
      const events = await service.placeholderEvents(dto);
      const created: Array<{ eventId: string; label: string; count: number; byes: number; drawSize: number }> = [];
      const skipped: Array<{ eventId: string; label: string; reason: string }> = [];
      for (const event of events) {
        const label = service.placeholderEventLabel(event);
        const skip = (reason: string) => skipped.push({ eventId: event.id, label, reason });
        if (event.format !== Format.GROUP_PLUS_KNOCKOUT_STD) {
          if (dto.eventIds?.length) skip('只有「小组循环+淘汰（标准2023）」赛制可以预排淘汰赛空位');
          continue;
        }
        const groupMatches = event.matches.filter((m) => m.roundNo === 0);
        if (!groupMatches.length) { skip('还没抽签'); continue; }
        if (event.matches.some((m) => m.roundNo >= 1 && m.roundNo < SECOND_STAGE_FORMAL_ROUND_NO_BASE)) { skip('已有淘汰赛场次（已预排过或已生成）'); continue; }
        const { skeleton, qualifierTotal } = skeletonFromGroupMatches(groupMatches, event.qualifiersPerGroup ?? 2);
        if (!skeleton || qualifierTotal <= 8) {
          skip(`出线 ${qualifierTotal} 人，不超过 8 人：第二阶段在抽签编排页确定 A-H 签位，不能预排`);
          continue;
        }
        const slots = knockoutPlaceholderSlots(skeleton);
        const minutes = event.defaultMatchMinutes ?? tournament.defaultMatchMinutes ?? 45;
        await service.prisma.match.createMany({
          data: slots.map((slot) => ({ eventId: event.id, round: slot.round, roundNo: slot.roundNo, matchNo: slot.matchNo, status: MatchStatus.PENDING, durationMinutes: minutes })),
        });
        created.push({ eventId: event.id, label, count: slots.length, byes: skeleton.matches.length - slots.length, drawSize: skeleton.bracketSize });
      }
      if (created.length) await service.audit(dto.tournamentId, 'KNOCKOUT_PLACEHOLDERS', [], created, actorId);
      return { created, skipped };
    });
  }

  /** 删除淘汰赛空位：只删双方都还空着、没开打的淘汰赛场次（预排的空位或清空成绩后留下的骨架）。 */
  async removeKnockoutPlaceholders(dto: KnockoutPlaceholdersDto, actorId?: string) {
    return this.withScheduleTransaction(dto.tournamentId, async service => {
      await service.ensureTournament(dto.tournamentId);
      const events = await service.placeholderEvents(dto);
      const removed: Array<{ eventId: string; label: string; count: number }> = [];
      const skipped: Array<{ eventId: string; label: string; reason: string }> = [];
      for (const event of events) {
        const knockout = event.matches.filter((m) => m.roundNo >= 1 && m.roundNo < SECOND_STAGE_FORMAL_ROUND_NO_BASE);
        if (!knockout.length) continue;
        const label = service.placeholderEventLabel(event);
        if (event.format !== Format.GROUP_PLUS_KNOCKOUT_STD || !knockoutPlaceholdersOnly(knockout) || knockout.some((m) => m.startedAt)) {
          if (dto.eventIds?.length) skipped.push({ eventId: event.id, label, reason: '淘汰赛已经有选手或已开打，不是空位，不能删除' });
          continue;
        }
        const result = await service.prisma.match.deleteMany({
          where: { id: { in: knockout.map((m) => m.id) }, side1Id: null, side2Id: null, status: MatchStatus.PENDING, startedAt: null },
        });
        if (result.count !== knockout.length) throw new ConflictException('比赛状态已变化，请刷新后重试');
        removed.push({ eventId: event.id, label, count: result.count });
      }
      if (removed.length) await service.audit(dto.tournamentId, 'KNOCKOUT_PLACEHOLDERS_REMOVE', [], removed, actorId);
      return { removed, skipped };
    });
  }

  /**
   * 取消场地排程:把所选范围内「未开始」场次的场地与时间清空,使其回到待排程状态。
   * 自动排程的逆操作。只清空 PENDING 场次,已完赛 / 进行中的场次(及其结果、所在场地)保持不动,
   * 这样清空后重新自动排程时它们仍作为锚点被避让。durationMinutes(单场预估时长)保留。
   */
  async clearSchedule(dto: ClearScheduleDto, actorId?: string) {
    return this.withScheduleTransaction(dto.tournamentId, async service => {
      await service.ensureTournament(dto.tournamentId);
      const matches = await service.prisma.match.findMany({ where: {
        ...service.tournamentMatches(dto.tournamentId, dto.eventId), status: MatchStatus.PENDING, startedAt: null,
        ...(dto.includeLocked ? {} : { scheduleLocked: false }),
      } });
      const result = await service.prisma.match.updateMany({
        where: { id: { in: matches.map(m => m.id) }, status: MatchStatus.PENDING, startedAt: null,
          ...(dto.includeLocked ? {} : { scheduleLocked: false }) },
        data: { venueId: null, scheduledAt: null, scheduleLocked: false, scheduleOverride: false, dateOverride: false, unscheduledReason: null },
      });
      if (result.count !== matches.length) throw new ConflictException('比赛状态已变化，请刷新后重试');
      await service.audit(dto.tournamentId, 'CLEAR', matches.map(m => service.placement(m)), { includeLocked: dto.includeLocked ?? false, count: result.count }, actorId);
      return service.getSchedule(dto.tournamentId, dto.eventId);
    });
  }

  private placement(match: { id: string; venueId: string | null; scheduledAt: Date | null; durationMinutes: number; scheduleLocked: boolean }) {
    return { matchId: match.id, venueId: match.venueId, scheduledAt: match.scheduledAt, durationMinutes: match.durationMinutes, scheduleLocked: match.scheduleLocked };
  }

  private async matchTournamentId(matchId: string) {
    const match = await this.prisma.match.findUnique({ where: { id: matchId }, include: { event: true } });
    if (!match) throw new NotFoundException('场次不存在');
    return match.event?.tournamentId ?? this.resolveTeamMatchTournamentId(match.teamMatchId);
  }

  // This read-only preview deliberately proposes at most one singles/doubles match.
  // The caller must check tournament access and obtain sign-ins from the staff board.
  async previewDispatch(tournamentId: string, signIns: ReadonlyMap<string, readonly [string, string]>, now = new Date()) {
    const { tournament, all, venues } = await this.boardContext(tournamentId);
    const day = this.scheduleDay(now);
    const snapshotAt = now.toISOString();
    const noCandidate = (reason: string) => ({ snapshotAt, candidate: null, reason });
    if (!this.tournamentDays(tournament).includes(day)) return noCandidate('当前日期不在赛事比赛日期内');
    const courtOptions = venues.filter(v => v.isActive);
    if (!courtOptions.length) return noCandidate('没有已启用的场地');

    const settings = (tournament.schedulingSettings ?? {}) as {
      dailyStartTime?: string; dailyEndTime?: string; breakPeriods?: AutoScheduleDto['breakPeriods']; breakMinutes?: number;
      playerRestMinutes?: number; crossEventGapMatches?: number; matchMinutes?: number;
    };
    const window = this.parseDailyWindow(settings.dailyStartTime ?? tournament.dailyStartTime,
      settings.dailyEndTime ?? tournament.dailyEndTime, settings.breakPeriods);
    const gap = settings.breakMinutes ?? tournament.breakMinutes;
    const rest = Math.max(gap, settings.playerRestMinutes ?? 0) * 60_000;
    const crossRest = (settings.crossEventGapMatches ?? 0) * ((settings.matchMinutes ?? tournament.defaultMatchMinutes) + gap) * 60_000;
    const start = Math.ceil(+now / 60_000) * 60_000;
    if (this.scheduleDay(start) !== day) return noCandidate('当天已没有可复核时段');
    const candidates = all.filter(m => m.eventId && !m.teamMatchId && m.status === MatchStatus.PENDING && !m.startedAt
      && !m.isBye && !m.scheduleLocked && m.dependenciesReady && m.side1 && m.side2 && m.scheduledAt
      && this.scheduleDay(m.scheduledAt) === day && +m.scheduledAt <= +now && signIns.has(m.id))
      .sort((a, b) => +a.scheduledAt! - +b.scheduledAt! || a.roundNo - b.roundNo || a.matchNo - b.matchNo || a.id.localeCompare(b.id));
    if (!candidates.length) return noCandidate('没有已到计划时间、双方签到且前序就绪的未锁定单项场次');

    const refs = await this.prisma.match.findMany({ where: { id: { in: candidates.map(match => match.id) } },
      select: { id: true, refereeId: true, status: true, scheduledAt: true, durationMinutes: true, side1Id: true, side2Id: true,
      startedAt: true, forfeitedSide: true, checkIns: { select: { side: true, entrantKey: true } },
      referee: { select: { role: true, status: true, mustChangePassword: true,
        refereeTournamentGrants: { where: { tournamentId }, select: { tournamentId: true } },
        refereeCourtAssignments: { where: { venue: { tournamentId } }, select: { venueId: true } },
      } },
    } });
    const refereeIds = [...new Set(refs.flatMap(row => row.refereeId ? [row.refereeId] : []))];
    const refereeMatches = refereeIds.length ? await this.prisma.match.findMany({
      where: { refereeId: { in: refereeIds }, OR: [
        { status: MatchStatus.LIVE },
        { status: MatchStatus.PENDING, OR: [{ startedAt: { not: null } }, { scheduledAt: { not: null } }] },
      ] },
      select: { id: true, refereeId: true, status: true, startedAt: true, scheduledAt: true, durationMinutes: true },
    }) : [];
    const byId = new Map(refs.map(row => [row.id, row]));
    for (const match of candidates) {
      if (!Number.isInteger(match.durationMinutes) || match.durationMinutes < 1 || match.durationMinutes > this.longestPlayableMinutes(window)
        || this.normalizeToDailyWindow(start, match.durationMinutes, window) !== start
        || this.outsideGroupDates(match.allowedDates, new Date(start))) continue;
      const end = start + match.durationMinutes * 60_000;
      const players = new Set(this.matchPlayerIds(match));
      if (!players.size || match.side1!.playerIds.some(id => match.side2!.playerIds.includes(id))) continue;
      const referee = byId.get(match.id);
      const signed = signIns.get(match.id)!;
      if (!referee || referee.status !== MatchStatus.PENDING || referee.startedAt || referee.forfeitedSide !== null
        || referee.side1Id !== match.side1Id || referee.side2Id !== match.side2Id
        || referee.scheduledAt?.getTime() !== match.scheduledAt?.getTime() || referee.durationMinutes !== match.durationMinutes) continue;
      const currentKeys = [match.side1!, match.side2!].map(side =>
        createHash('sha256').update(JSON.stringify([side.id, ...side.playerIds])).digest('hex'));
      if (!currentKeys.every((key, i) => key === signed[i] && referee.checkIns.some(checkIn => checkIn.side === i + 1 && checkIn.entrantKey === key))) continue;
      if (!referee.refereeId || referee.referee?.role !== 'REFEREE' || referee.referee.status !== 'ACTIVE'
        || referee.referee.mustChangePassword || !referee.referee.refereeTournamentGrants.length) continue;
      const hasOverlap = (begin: number, finish: number, padding = 0) => start < finish + padding && begin - padding < end;
      if (refereeMatches.some(item => item.id !== match.id && item.refereeId === referee.refereeId
        && (item.status === MatchStatus.LIVE || item.startedAt || (item.scheduledAt
          && hasOverlap(+item.scheduledAt, +item.scheduledAt + item.durationMinutes * 60_000))))) continue;
      const others = all.filter(item => item.id !== match.id && item.status !== MatchStatus.CANCELLED && !item.isBye);
      const blocked = others.some(item => {
        const sharesPlayer = this.matchPlayerIds(item).some(id => players.has(id));
        const isRunning = item.status === MatchStatus.LIVE || (!!item.startedAt && item.status === MatchStatus.PENDING);
        const plannedOverlap = Boolean(item.scheduledAt && hasOverlap(+item.scheduledAt, +item.scheduledAt + item.durationMinutes * 60_000));
        // The legacy scheduler does not resolve team lineups into individual player IDs.
        if (item.teamMatchId && (isRunning || (item.status === MatchStatus.PENDING && plannedOverlap)
          || (item.status === MatchStatus.COMPLETED && item.finishedAt && +item.finishedAt + Math.max(rest, crossRest) > start))) return true;
        if (!sharesPlayer) return false;
        if (isRunning) return true;
        const padding = Math.max(rest, item.eventId !== match.eventId ? crossRest : 0);
        if (item.status === MatchStatus.COMPLETED) {
          if (item.finishedAt) return +item.finishedAt + padding > start;
          return !item.scheduledAt || this.scheduleDay(item.scheduledAt) === day;
        }
        return Boolean(item.scheduledAt && hasOverlap(+item.scheduledAt, +item.scheduledAt + item.durationMinutes * 60_000, padding));
      });
      if (blocked) continue;
      for (const venue of courtOptions) {
        if (match.allowedVenueIds && !match.allowedVenueIds.includes(venue.id)) continue;
        const assignedCourts = referee.referee.refereeCourtAssignments;
        if (assignedCourts.length && !assignedCourts.some(assignment => assignment.venueId === venue.id)) continue;
        if (others.some(item => item.venueId === venue.id && (item.status === MatchStatus.LIVE
          || (!!item.startedAt && item.status === MatchStatus.PENDING)
          || (item.status === MatchStatus.COMPLETED && item.finishedAt && +item.finishedAt + gap * 60_000 > start)
          || (item.scheduledAt && hasOverlap(+item.scheduledAt, +item.scheduledAt + item.durationMinutes * 60_000, gap * 60_000))))) continue;
        return { snapshotAt, candidate: {
          matchId: match.id, matchNo: match.matchNo, eventLabel: match.eventTypeLabel,
          venueId: venue.id, venueName: venue.name, plannedAt: match.scheduledAt!.toISOString(),
          proposedAt: new Date(start).toISOString(), status: 'NEEDS_MANUAL_REVIEW' as const,
        }, reason: '需核对现场占用、场地保留及裁判到岗；未修改现有赛程' };
      }
    }
    return noCandidate('没有通过已知场地、选手休息和裁判校验的候选，请在排程页复核');
  }

  async previewMatchSchedule(matchId: string, dto: UpdateMatchScheduleDto) {
    const tournamentId = await this.matchTournamentId(matchId);
    const plan = await this.manualPlan(tournamentId, matchId, dto);
    return this.manualPreview(plan);
  }

  private manualPreview(plan: Awaited<ReturnType<SchedulingService['manualPlan']>>) {
    return { changes: plan.changes.map(m => ({ ...this.placement(m), venueName: m.venueName,
      scheduledAtLocal: m.scheduledAt ? this.formatScheduleDateTime(m.scheduledAt) : null })),
      conflicts: plan.conflicts, outsideGroup: plan.outsideGroup, outsideVenue: plan.outsideVenue, outsideDate: plan.outsideDate,
      outsideMessage: plan.outsideGroup ? this.outsideRuleMessage(plan) : null, venues: plan.venueOptions };
  }

  /** 超出组别规则（范围外场地、组别日期以外的日子）时的提示，三个手动调整入口共用。 */
  private outsideRuleMessage(plan: { outsideVenue: boolean; outsideDate: boolean; changes: ScheduleMatch[] }) {
    const confirm = '请勾选「允许本场临时超出组别规则」后保存';
    if (plan.outsideVenue && plan.outsideDate) return `所选场地和日期都超出组别规则，${confirm}`;
    if (plan.outsideDate) {
      const match = plan.changes[0];
      return `所选日期不在${match?.groupName ?? '本组'}的比赛日期（${daysLabel(match?.allowedDates ?? [])}）内，${confirm}`;
    }
    return `所选场地超出组别范围，${confirm}`;
  }

  async updateMatchSchedule(matchId: string, dto: UpdateMatchScheduleDto, actorId?: string) {
    if (dto.findNextAvailable) throw new BadRequestException('请先预览可用时间，再保存明确的场地和时间');
    const tournamentId = await this.matchTournamentId(matchId);
    return this.withScheduleTransaction(tournamentId, async service => {
      const plan = await service.manualPlan(tournamentId, matchId, dto);
      if (plan.conflicts.length) throw new ConflictException(plan.conflicts[0].message);
      if (plan.outsideGroup && !dto.allowOutsideGroup) throw new BadRequestException(service.outsideRuleMessage(plan));
      for (const match of plan.changes) {
        const original = plan.before.find(m => m.id === match.id)!;
        const result = await service.prisma.match.updateMany({ where: {
          id: match.id, status: MatchStatus.PENDING, startedAt: null,
          venueId: original.venueId, scheduledAt: original.scheduledAt, durationMinutes: original.durationMinutes,
          scheduleLocked: original.scheduleLocked,
        }, data: { venueId: match.venueId, scheduledAt: match.scheduledAt, durationMinutes: match.durationMinutes,
          scheduleLocked: match.scheduleLocked, scheduleOverride: match.scheduleOverride, dateOverride: match.dateOverride, unscheduledReason: null } });
        if (result.count !== 1) throw new ConflictException('比赛安排或状态已变化，请刷新后重试');
      }
      await service.audit(tournamentId, 'MANUAL', plan.before.map(m => service.placement(m)), plan.changes.map(m => ({ ...service.placement(m), scheduleOverride: m.scheduleOverride, dateOverride: m.dateOverride })), actorId);
      return service.getSchedule(tournamentId);
    });
  }

  private async boardContext(tournamentId: string): Promise<BoardContext> {
    const [tournament, all, venues] = await Promise.all([
      this.ensureTournament(tournamentId), this.loadScheduleMatches(tournamentId), this.listVenues(tournamentId),
    ]);
    return { tournament, all, venues };
  }

  private async writeBoardRows(before: ScheduleMatch[], changes: ReturnType<typeof boardPlacement>[]) {
    const originals = new Map(before.map(m => [m.id, m]));
    for (const { matchId, ...data } of changes) {
      const original = originals.get(matchId);
      if (!original || original.isBye) throw new ConflictException('场次已变化，请刷新排程板');
      const { count } = await this.prisma.match.updateMany({ where: {
        id: matchId, status: MatchStatus.PENDING, startedAt: null, venueId: original.venueId,
        scheduledAt: original.scheduledAt, durationMinutes: original.durationMinutes, scheduleLocked: original.scheduleLocked,
        scheduleOverride: original.scheduleOverride, dateOverride: original.dateOverride,
      }, data });
      if (count !== 1) throw new ConflictException('场次已开赛或被其他管理员调整，请刷新排程板');
    }
  }

  async moveOnBoard(tournamentId: string, dto: BoardMoveDto, actorId: string) {
    return this.withScheduleTransaction(tournamentId, async service => {
      const ctx = await service.boardContext(tournamentId);
      if (boardVersion(ctx) !== dto.version) throw new ConflictException('排程板已有更新，请重新选择比赛');
      const source = ctx.all.find(m => m.id === dto.matchId);
      const target = dto.targetMatchId ? ctx.all.find(m => m.id === dto.targetMatchId) : undefined;
      if (!source || (dto.targetMatchId && !target)) throw new NotFoundException('场次不属于当前赛事');
      if (source.isBye || target?.isBye) throw new BadRequestException('轮空场次无需排程');
      if (target && (target.id === source.id || (source.teamMatchId && target.teamMatchId === source.teamMatchId))) {
        throw new BadRequestException('同一场对阵不能与自身互换');
      }
      if (!target && (!dto.venueId || !dto.scheduledAt)) throw new BadRequestException('请选择目标场地和开始时间');
      const plan = (m: ScheduleMatch, venueId: string | null, scheduledAt: string | null) =>
        service.manualPlan(tournamentId, m.id, { venueId, scheduledAt, allowOutsideGroup: dto.allowOutsideGroup }, ctx);
      const forward = await plan(source, target ? target.venueId : dto.venueId!, target ? target.scheduledAt?.toISOString() ?? null : dto.scheduledAt!);
      const plans = [forward];
      if (target) plans.push(await plan(target, source.venueId, source.scheduledAt?.toISOString() ?? null));
      const changes = plans.flatMap(p => p.changes);
      const changed = new Map(changes.map(m => [m.id, m]));
      const final = ctx.all.map(m => changed.get(m.id) ?? m);
      const gap = (ctx.tournament.schedulingSettings as { breakMinutes?: number } | null)?.breakMinutes ?? ctx.tournament.breakMinutes;
      const conflicts = [...plans.flatMap(p => p.conflicts), ...service.detectPlacementConflicts(final, gap).filter(c => c.matchIds.some(id => changed.has(id)))];
      const uniqueConflicts = [...new Map(conflicts.filter(c => c.type === 'VENUE' || c.type === 'PLAYER')
        .map(c => [`${c.type}:${[...c.matchIds].sort().join(',')}:${c.message}`, c])).values()];
      const hardConflict = conflicts.find(c => c.type === 'DEPENDENCY');
      if (hardConflict) throw new ConflictException(hardConflict.message);
      if (uniqueConflicts.length && !dto.confirmConflicts) {
        throw new ConflictException({
          code: 'SCHEDULE_CONFLICT_CONFIRMATION_REQUIRED',
          message: '调整后存在排程冲突，确认后仍可保存',
          conflicts: uniqueConflicts,
        });
      }
      const outside = plans.find(p => p.outsideGroup);
      if (outside && !dto.allowOutsideGroup) throw new BadRequestException(service.outsideRuleMessage(outside));
      const before = plans.flatMap(p => p.before);
      const rows = changes.map(boardPlacement);
      await service.writeBoardRows(before, rows);
      const version = boardVersion({ ...ctx, all: final });
      const log = await service.audit(tournamentId, target ? 'BOARD_SWAP' : 'BOARD_MOVE', before.map(boardPlacement), { version, rows }, actorId);
      return { operationId: log.id, version, count: rows.length };
    });
  }

  /** 排程板「撤回上一步」：仅当赛事最新一条操作是本人做的调场、且排程板版本未变时可用。 */
  private async undoableOperation(tournamentId: string, actorId: string, version: string) {
    const log = await this.prisma.scheduleOperationLog.findFirst({
      where: { tournamentId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { id: true, actorId: true, action: true, after: true },
    });
    if (!log || log.actorId !== actorId || !['BOARD_SWAP', 'BOARD_MOVE'].includes(log.action)) return null;
    const after = log.after as { version?: string } | null;
    return after?.version === version ? { operationId: log.id, version } : null;
  }

  async undoBoardMove(tournamentId: string, operationId: string, actorId: string) {
    return this.withScheduleTransaction(tournamentId, async service => {
      const log = await service.prisma.scheduleOperationLog.findFirst({ where: { tournamentId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
      if (log?.id !== operationId || log.actorId !== actorId || !['BOARD_SWAP','BOARD_MOVE'].includes(log.action)) {
        throw new ConflictException('只能撤销本人最近一次且尚未被后续操作更改的调场');
      }
      const ctx = await service.boardContext(tournamentId);
      const after = log.after as { version: string; rows: ReturnType<typeof boardPlacement>[] };
      if (boardVersion(ctx) !== after.version) throw new ConflictException('比赛状态、排程或规则已变化，无法撤销');
      const rows = log.before as ReturnType<typeof boardPlacement>[];
      await service.writeBoardRows(ctx.all, rows);
      await service.audit(tournamentId, 'BOARD_UNDO', after.rows, rows, actorId);
      return { count: rows.length };
    });
  }

  private async manualPlan(tournamentId: string, matchId: string, dto: UpdateMatchScheduleDto, board?: BoardContext) {
    const { tournament, all, venues } = board ?? await this.boardContext(tournamentId);
    const selected = all.find(m => m.id === matchId);
    if (!selected) throw new NotFoundException('场次不存在');
    if (selected.status !== MatchStatus.PENDING || selected.startedAt) throw new ConflictException('只能调整尚未开始的比赛');
    const related = (selected.teamMatchId ? all.filter(m => m.teamMatchId === selected.teamMatchId) : [selected]).sort((a,b) => a.matchNo - b.matchNo);
    const before = related.filter(m => m.status === MatchStatus.PENDING && !m.startedAt);
    const fixed = related.filter(m => m.status === MatchStatus.LIVE || m.status === MatchStatus.COMPLETED || m.startedAt);
    const fixedIds = new Set(fixed.map(m => m.venueId).filter(Boolean));
    if (fixedIds.size > 1) throw new ConflictException('已开赛团体子项使用不同场地，请核对原排程');
    const fixedVenue = [...fixedIds][0];
    const venueId = dto.venueId !== undefined ? dto.venueId : fixedVenue ?? selected.venueId;
    if (fixedVenue && venueId !== fixedVenue) throw new ConflictException('团体对阵已有子项开赛，后续子项须继续使用同一场地');
    if (venueId && !venues.some(v => v.id === venueId && v.isActive)) throw new BadRequestException('请选择当前赛事已启用的场地');
    const settings = (tournament.schedulingSettings ?? {}) as { dailyStartTime?: string; dailyEndTime?: string; breakMinutes?: number; breakPeriods?: AutoScheduleDto['breakPeriods'] };
    const gap = settings.breakMinutes ?? tournament.breakMinutes;
    const window = this.parseDailyWindow(settings.dailyStartTime ?? tournament.dailyStartTime, settings.dailyEndTime ?? tournament.dailyEndTime, settings.breakPeriods);
    const parsed = dto.scheduledAt !== undefined || dto.scheduledAtLocal !== undefined
      ? this.parseNullableScheduleDate(dto.scheduledAt, dto.scheduledAtLocal, '比赛时间无效') : undefined;
    const reflow = parsed !== undefined || (dto.durationMinutes !== undefined && dto.durationMinutes !== selected.durationMinutes);
    const gaps = new Map(before.map((m, i) => {
      const next = before[i + 1];
      return [m.id, m.scheduledAt && next?.scheduledAt ? Math.max(0, (next.scheduledAt.getTime() - this.endTime(m).getTime()) / 60000) : gap];
    }));
    const ids = new Set(before.map(m => m.id));
    const others = all.filter(m => !ids.has(m.id));
    const lockOnly = dto.venueId === undefined && dto.scheduledAt === undefined && dto.scheduledAtLocal === undefined && dto.durationMinutes === undefined && dto.scheduleLocked !== undefined;
    const project = (court: string | null, start: Date | null | undefined, forceReflow = reflow) => {
      let cursor = start === undefined ? before[0].scheduledAt : start;
      return before.map(item => {
        const durationMinutes = item.id === matchId ? dto.durationMinutes ?? item.durationMinutes : item.durationMinutes;
        const scheduledAt = forceReflow ? cursor ?? null : item.scheduledAt;
        const full = Boolean(court && scheduledAt);
        const outside = Boolean(court && item.allowedVenueIds && !item.allowedVenueIds.includes(court));
        // 组别比赛日期：日子没变的，原来确认过的临时改期继续保留；换到组别日期以外的日子要勾选确认。
        const dateOutside = this.outsideGroupDates(item.allowedDates, scheduledAt);
        const sameDay = Boolean(scheduledAt && item.scheduledAt && this.scheduleDay(scheduledAt) === this.scheduleDay(item.scheduledAt));
        const match = { ...item, venueId: court, venueName: venues.find(v => v.id === court)?.name ?? null, scheduledAt, durationMinutes,
          scheduleLocked: full && (dto.scheduleLocked ?? true), scheduleOverride: outside && (dto.allowOutsideGroup === true || (item.scheduleOverride && item.venueId === court)),
          dateOverride: dateOutside && (dto.allowOutsideGroup === true || (sameDay && item.dateOverride)), unscheduledReason: null };
        if (cursor) cursor = this.addMinutes(cursor, durationMinutes + (gaps.get(item.id) ?? gap));
        return match;
      });
    };
    const validate = (changes: ScheduleMatch[]): ConflictItem[] => {
      if (lockOnly) return [];
      // A board swap validates occupancy against both final placements together.
      const conflicts = board ? [] as ConflictItem[] : this.detectPlacementConflicts([...others, ...changes], gap).filter(c => c.matchIds.some(id => ids.has(id)));
      if (selected.teamMatchId && changes[0]?.scheduledAt) {
        const lastFixed = fixed.filter(m => m.scheduledAt).sort((a, b) => this.endTime(b).getTime() - this.endTime(a).getTime())[0];
        const preservedGap = lastFixed?.scheduledAt && before[0]?.scheduledAt
          ? Math.max(0, before[0].scheduledAt.getTime() - this.endTime(lastFixed).getTime()) : gap * 60000;
        if (lastFixed && changes[0].scheduledAt.getTime() < this.endTime(lastFixed).getTime() + preservedGap) {
          conflicts.push({ type: 'DEPENDENCY', matchIds: [lastFixed.id, changes[0].id], message: '后续团体子项不能早于已开赛子项结束时间及原有间隔' });
        }
      }
      for (const m of changes) {
        if (!m.scheduledAt) continue;
        const t = m.scheduledAt.getTime();
        if (t < this.withMinutesOfDay(tournament.startDate, window.startMinutes).getTime() || this.endTime(m).getTime() > this.endOfDay(tournament.endDate).getTime() ||
          this.longestPlayableMinutes(window) < m.durationMinutes || this.normalizeToDailyWindow(t, m.durationMinutes, window) !== t) {
          conflicts.push({ type: 'DEPENDENCY', matchIds: [m.id], message: '比赛时间超出赛事日期、每日可用时段或跨越休息时段' });
        }
      }
      return conflicts;
    };
    let start = parsed;
    if (board && start && selected.teamMatchId) {
      // The dragged card is the anchor, even when it is a later child.
      for (const m of before) {
        if (m.id === selected.id) break;
        start = this.addMinutes(start, -(m.durationMinutes + (gaps.get(m.id) ?? gap)));
      }
    }
    if (dto.findNextAvailable) {
      if (!venueId) throw new BadRequestException('请先选择场地');
      const minutes = before.reduce((sum, item, i) => sum + (item.id === matchId ? dto.durationMinutes ?? item.durationMinutes : item.durationMinutes) + (i < before.length - 1 ? gaps.get(item.id) ?? gap : 0), 0);
      if (minutes > this.longestPlayableMinutes(window)) throw new BadRequestException('本场团体对阵无法连续排入每日可用时段，请手动调整子项时间');
      const venueBusy = new Map<string, BusyInterval[]>([[venueId, []]]);
      const playerBusy = new Map<string, BusyInterval[]>();
      for (const m of others.filter(m => m.scheduledAt && m.status !== MatchStatus.CANCELLED)) {
        const interval = { start: m.scheduledAt!.getTime(), end: this.endTime(m).getTime() + gap * 60000 };
        if (m.venueId === venueId) this.addBusyInterval(venueBusy, venueId, interval);
        for (const player of this.matchPlayerIds(m)) this.addBusyInterval(playerBusy, player, interval);
      }
      const dependencyIds = before.flatMap(m => m.dependencyMatchIds);
      const dependencyEnd = Math.max(0, ...others.filter(m => dependencyIds.includes(m.id) || (selected.teamMatchId && m.teamMatchId === selected.teamMatchId)).filter(m => m.scheduledAt).map(m => this.endTime(m).getTime() + gap * 60000));
      const earliest = Math.max((parsed ?? before[0].scheduledAt ?? tournament.startDate).getTime(), this.withMinutesOfDay(tournament.startDate, window.startMinutes).getTime(), dependencyEnd);
      // 只在组别比赛日期里找；要排到别的日子请手动填时间并勾选确认。
      const tournamentDays = this.tournamentDays(tournament);
      const playDays = selected.allowedDates ? selected.allowedDates.filter(day => tournamentDays.includes(day)) : null;
      const groupName = selected.groupName ?? '本组';
      if (playDays && !playDays.length) throw new BadRequestException(`${groupName}设置的比赛日期不在赛事日期内，请在「组别场地与日期」里重新选择`);
      const found = this.findEarliestStart(venueId, earliest, minutes, gap, window, tournament.endDate, before.flatMap(m => this.matchPlayerIds(m)), venueBusy, playerBusy, playDays);
      if (found === null) {
        throw new BadRequestException(playDays
          ? `${groupName}的比赛日期（${daysLabel(playDays)}）内没有可用时段，请更换场地或手动指定时间`
          : '赛事时间内无可用时段，请更换场地或延长时间');
      }
      start = new Date(found);
    }
    const changes = project(venueId, start, reflow || dto.findNextAvailable);
    const conflicts = validate(changes);
    const outsideVenue = !lockOnly && changes.some(m => m.venueId && m.allowedVenueIds && !m.allowedVenueIds.includes(m.venueId) && !(before.find(b => b.id === m.id)?.scheduleOverride && before.find(b => b.id === m.id)?.venueId === m.venueId));
    // 改到组别日期以外的另一天才要确认；日子不变（只改场地、时长或当天时间）不用确认，原来的「需改期」提示照旧。
    const outsideDate = !lockOnly && changes.some(m => {
      const original = before.find(b => b.id === m.id)?.scheduledAt;
      return this.outsideGroupDates(m.allowedDates, m.scheduledAt)
        && !(original && m.scheduledAt && this.scheduleDay(original) === this.scheduleDay(m.scheduledAt));
    });
    const venueOptions = board ? [] : venues.filter(v => v.isActive).map(v => {
      const unavailable = fixedVenue && fixedVenue !== v.id ? '团体对阵已开赛，不能换场' : validate(project(v.id, start, reflow || dto.findNextAvailable))[0]?.message;
      return { id: v.id, name: v.name, inGroup: !selected.allowedVenueIds || selected.allowedVenueIds.includes(v.id), available: !unavailable, reason: unavailable ?? null };
    });
    return { before, changes, conflicts, outsideGroup: outsideVenue || outsideDate, outsideVenue, outsideDate, venueOptions };
  }

  private async loadScheduleMatches(tournamentId: string, eventId?: string) {
    const matches = await this.prisma.match.findMany({
      where: this.tournamentMatches(tournamentId, eventId),
      include: {
        event: { include: { group: { include: { allowedVenues: true } }, allowedVenues: true, mixMembers: { select: { type: true, groupLabel: true } } } },
        teamCompetitionItem: true,
        teamMatch: { include: { team1: true, team2: true, teamCompetition: { include: { group: { include: { allowedVenues: true } } } } } },
        venue: true,
      },
      orderBy: [
        { scheduledAt: 'asc' },
        { roundNo: 'asc' },
        { matchNo: 'asc' },
        { id: 'asc' },
      ],
    });
    const registrationMap = await this.registrationMap(
      matches.flatMap((match) => [match.side1Id, match.side2Id]),
    );
    const matchMap = new Map(
      matches
        .filter((match) => match.eventId)
        .map((match) => [this.matchKey(match.eventId!, match.roundNo, match.matchNo), match]),
    );

    // 预排的淘汰赛空位：按出线前骨架给双方占位名（A组第1名 / 待定），每个项目算一次。
    const placeholderNamesByEvent = new Map<string, Map<string, [string, string]> | null>();
    const placeholderNamesFor = (match: (typeof matches)[number]) => {
      if (!match.eventId || match.event?.format !== Format.GROUP_PLUS_KNOCKOUT_STD || match.roundNo < 1 || match.roundNo >= SECOND_STAGE_FORMAL_ROUND_NO_BASE) return null;
      if (!placeholderNamesByEvent.has(match.eventId)) {
        const own = matches.filter((item) => item.eventId === match.eventId);
        const skeleton = knockoutPlaceholdersOnly(own)
          ? skeletonFromGroupMatches(own.filter((item) => item.roundNo === 0), match.event.qualifiersPerGroup ?? 2).skeleton
          : null;
        placeholderNamesByEvent.set(match.eventId, skeleton ? knockoutPlaceholderNames(skeleton) : null);
      }
      return placeholderNamesByEvent.get(match.eventId)?.get(knockoutSlotKey(match)) ?? null;
    };

    // 场次按场地连续编号：matches 已按 scheduledAt 升序，故同一场地内依次为第1场、第2场……
    const venueSequence = new Map<string, number>();
    return matches.map<ScheduleMatch>((match) => {
      const dependencyMatchIds = this.dependencyMatches(match, matchMap).map((item) => item.id);
      const dependenciesReady = this.dependenciesReady(match, matchMap);
      // Dependency readiness is informational only — future-round matches can
      // be auto-scheduled before upstream finishes (autoSchedule projects the
      // release time from upstream scheduledAt + duration + break). We only
      // flag the truly inconsistent "COMPLETED without ready dependencies"
      // case as WAITING_SCHEDULE; everything else just tracks slot+time
      // assignment, which is what the bracket fill / referee actually depends
      // on.
      const hasFullSchedule = Boolean(match.scheduledAt && match.venueId);
      const scheduleStatus =
        match.status === MatchStatus.PENDING && !hasFullSchedule
          ? 'WAITING_SCHEDULE'
          : match.status === MatchStatus.COMPLETED && !dependenciesReady
            ? 'WAITING_SCHEDULE'
            : match.status;
      let venueOrder: number | null = null;
      if (match.venueId) {
        venueOrder = (venueSequence.get(match.venueId) ?? 0) + 1;
        venueSequence.set(match.venueId, venueOrder);
      }
      const group = match.event?.group ?? match.teamMatch?.teamCompetition.group;
      // 单项规则优先于组别；团体赛无 Event，回落组别规则。
      const venueRule = this.resolveVenueRule(match.event, group);
      // 混编主项目的场次：组别列显示「混编」，项目列显示混编名。
      const mixMembers = (match.event as { mixMembers?: Array<{ type: string; groupLabel: string | null }> } | null)?.mixMembers ?? [];
      const mixName = match.event && mixMembers.length ? hostDisplayLabel({ ...match.event, mixMembers }) : null;
      return {
        id: match.id,
        groupId: group?.id ?? null,
        groupName: mixName ? '混编' : group?.name ?? null,
        allowedVenueIds: venueRule.allowedVenueIds,
        venueRuleScope: venueRule.venueRuleScope,
        // 比赛日期只按组别设置（团体赛同样按所属组别）。
        allowedDates: normalizePlayDates(group?.playDates),
        dateOverride: match.dateOverride,
        scheduleLocked: match.scheduleLocked,
        scheduleOverride: match.scheduleOverride,
        unscheduledReason: match.unscheduledReason,
        teamMatchId: match.teamMatchId,
        team1Id: match.teamMatch?.team1Id,
        team2Id: match.teamMatch?.team2Id,
        team1Name: match.teamMatch?.team1?.name,
        team2Name: match.teamMatch?.team2?.name,
        eventId: match.eventId,
        eventType: match.event?.type ?? 'TEAM_COMPETITION',
        eventTypeLabel: mixName ?? (match.event ? (EVENT_TYPE_LABELS[match.event.type] ?? match.event.type) : `团体赛 · ${EVENT_TYPE_LABELS[match.teamCompetitionItem?.eventType ?? ''] ?? ''}`),
        round: match.round,
        roundNo: match.roundNo,
        matchNo: match.matchNo,
        venueSequence: venueOrder,
        side1Id: match.side1Id,
        side2Id: match.side2Id,
        side1: match.side1Id ? this.registrationView(registrationMap.get(match.side1Id) ?? null) : null,
        side2: match.side2Id ? this.registrationView(registrationMap.get(match.side2Id) ?? null) : null,
        status: match.status,
        venueId: match.venueId,
        venueName: match.venue?.name ?? null,
        scheduledAt: match.scheduledAt,
        durationMinutes: match.durationMinutes,
        startedAt: match.startedAt,
        finishedAt: match.finishedAt,
        dependenciesReady,
        dependencyMatchIds,
        isBye: Boolean(match.eventId) && isByeMatch(match),
        placeholderNames: placeholderNamesFor(match),
        scheduleStatus,
      };
    });
  }

  private detectConflicts(matches: ScheduleMatch[]) {
    const conflicts: ConflictItem[] = [];

    for (const match of matches) {
      // Real data inconsistency: a match was recorded as finished but the
      // upstream slot is no longer ready (e.g. an earlier match got reset).
      if (match.status === MatchStatus.COMPLETED && !match.dependenciesReady) {
        conflicts.push({
          type: 'DEPENDENCY',
          matchIds: [match.id],
          message: `${match.eventTypeLabel} ${match.round} 第${match.matchNo}场被标记为已结束，但前置比赛尚未完成`,
        });
        continue;
      }

      if (match.status !== MatchStatus.PENDING) continue;
      if (match.venueId && match.allowedVenueIds && !match.allowedVenueIds.includes(match.venueId) && !match.scheduleOverride) {
        conflicts.push({ type: 'GROUP_VENUE', matchIds: [match.id], message: `${this.venueScopeLabel(match)}的场地规则已变化，本场需调整或明确设置为临时借场` });
      }
      if (this.outsideGroupDates(match.allowedDates, match.scheduledAt) && !match.dateOverride) {
        conflicts.push({ type: 'GROUP_DATE', matchIds: [match.id], message: `${match.groupName ?? '本组'}只在${daysLabel(match.allowedDates ?? [])}比赛，本场需改期或明确设置为临时改期` });
      }

      // Future-round matches are allowed to lack side1/side2 — they will be
      // filled by advanceSingleEliminationWinner once upstream finishes. Only
      // surface UNSCHEDULED when neither a time slot nor a venue is assigned,
      // so admins still see what's truly waiting for a manual / auto slot.
      const lacksSchedule = !match.scheduledAt || !match.venueId;
      if (lacksSchedule) {
        conflicts.push({
          type: 'UNSCHEDULED',
          matchIds: [match.id],
          message: match.unscheduledReason ?? `${match.eventTypeLabel} ${match.round} 第${match.matchNo}场尚未分配时间和场地`,
        });
      }
    }

    const scheduled = matches.filter((match) => match.scheduledAt && match.venueId && match.status !== MatchStatus.CANCELLED);

    for (let i = 0; i < scheduled.length; i += 1) {
      for (let j = i + 1; j < scheduled.length; j += 1) {
        const a = scheduled[i];
        const b = scheduled[j];
        if (!this.overlaps(a, b)) continue;

        if (a.venueId && a.venueId === b.venueId) {
          conflicts.push({
            type: 'VENUE',
            matchIds: [a.id, b.id],
            message: `${a.venueName ?? '同一场地'} 同一时间段存在多场比赛`,
          });
        }

        const sharedPlayers = this.matchPlayerIds(a).filter((playerId) =>
          this.matchPlayerIds(b).includes(playerId),
        );
        if (sharedPlayers.length) {
          conflicts.push({
            type: 'PLAYER',
            matchIds: [a.id, b.id],
            message: '同一选手被安排在重叠时间段的多场比赛中',
          });
        }
      }
    }

    return conflicts;
  }

  private detectPlacementConflicts(matches: ScheduleMatch[], gap: number): ConflictItem[] {
    const conflicts = this.detectConflicts(matches).filter(c => c.type === 'VENUE' || c.type === 'PLAYER');
    const scheduled = matches.filter(m => m.scheduledAt && m.venueId && m.status !== MatchStatus.CANCELLED);
    for (const match of scheduled) {
      for (const dependencyId of match.dependencyMatchIds) {
        const dependency = matches.find(m => m.id === dependencyId);
        if (dependency && dependency.status !== MatchStatus.COMPLETED && !dependency.scheduledAt) {
          conflicts.push({ type: 'DEPENDENCY', matchIds: [dependency.id, match.id], message: '前置比赛尚未安排时间，不能安排后续比赛' });
        } else if (dependency?.scheduledAt && match.scheduledAt!.getTime() < this.endTime(dependency).getTime() + gap * 60000) {
          conflicts.push({ type: 'DEPENDENCY', matchIds: [dependency.id, match.id], message: '后续比赛早于前置比赛结束或未留足场间间隔，请调整时间或取消人工固定' });
        }
      }
    }
    for (let i = 0; i < scheduled.length; i++) {
      for (let j = i + 1; j < scheduled.length; j++) {
        const a = scheduled[i], b = scheduled[j];
        // Existing team encounter gaps are preserved by manual adjustments.
        const sameEncounter = a.teamMatchId && a.teamMatchId === b.teamMatchId;
        const overlapsWithGap = a.scheduledAt!.getTime() < this.endTime(b).getTime() + gap * 60000 && b.scheduledAt!.getTime() < this.endTime(a).getTime() + gap * 60000;
        if (!sameEncounter && a.venueId === b.venueId && overlapsWithGap && !this.overlaps(a,b)) {
          conflicts.push({ type: 'VENUE', matchIds: [a.id,b.id], message: `${a.venueName ?? '所选场地'}未留足场间间隔` });
        }
      }
    }
    return conflicts;
  }

  private findEarliestStart(
    venueId: string,
    earliest: number,
    matchMinutes: number,
    breakMinutes: number,
    dailyWindow: DailyWindow,
    tournamentEndDate: Date,
    playerIds: string[],
    venueBusy: Map<string, BusyInterval[]>,
    playerBusy: Map<string, BusyInterval[]>,
    // 组别比赛日期（已按日期排序）；null 或不传为不限。
    allowedDays?: readonly string[] | null,
    // 同一运动员两场之间至少休息（毫秒）；同一团体对阵的各子项之间不算。
    playerRestMs = 0,
    teamMatchId: string | null = null,
    // 兼项：同一人不同项目的两场之间至少隔开的时间（毫秒），只算不同项目之间。
    crossEventRestMs = 0,
    eventKey: string | null = null,
  ): number | null {
    let start = this.normalizeToDailyWindow(earliest, matchMinutes, dailyWindow, allowedDays);
    const latestEnd = this.endOfDay(tournamentEndDate).getTime();
    while (true) {
      if (start + matchMinutes * 60 * 1000 > latestEnd) {
        // 已无法在赛事结束日期（或组别最后一个比赛日）前安排:返回 null,交由上层留空并标记为冲突。
        return null;
      }

      const venueConflict = this.findOverlap(venueBusy.get(venueId) ?? [], {
        start,
        end: start + (matchMinutes + breakMinutes) * 60 * 1000,
      });
      if (venueConflict) {
        start = this.normalizeToDailyWindow(venueConflict.end, matchMinutes, dailyWindow, allowedDays);
        continue;
      }

      // 运动员的占用时段前后各留出休息时间：本场开始前、结束后都要隔开这么久。
      const playerConflict = playerIds
        .flatMap((playerId) => playerBusy.get(playerId) ?? [])
        .map((interval) => {
          const sameEncounter = Boolean(interval.teamMatchId && interval.teamMatchId === teamMatchId);
          const crossEvent = Boolean(interval.eventKey && eventKey && interval.eventKey !== eventKey);
          const rest = sameEncounter ? 0 : Math.max(playerRestMs, crossEvent ? crossEventRestMs : 0);
          return { start: interval.start - rest, end: interval.end + rest };
        })
        .sort((a, b) => a.start - b.start)
        .find((interval) =>
          this.intervalsOverlap(interval, {
            start,
            end: start + matchMinutes * 60 * 1000,
          }),
        );
      if (playerConflict) {
        start = this.normalizeToDailyWindow(playerConflict.end, matchMinutes, dailyWindow, allowedDays);
        continue;
      }

      return start;
    }
  }

  private dependencyReleaseTime<T extends {
    eventId: string | null;
    round?: string | null;
    roundNo: number;
    matchNo: number;
  }>(
    match: { eventId: string | null; round?: string | null; roundNo: number; matchNo: number },
    matchMap: Map<string, T>,
    scheduledEndByKey: Map<string, number>,
  ) {
    const dependencies = this.dependencyMatches(match, matchMap);
    if (!dependencies.length) return 0;
    return Math.max(
      ...dependencies.map((dependency) =>
        dependency.eventId
          ? scheduledEndByKey.get(this.matchKey(dependency.eventId, dependency.roundNo, dependency.matchNo)) ?? 0
          : 0,
      ),
    );
  }

  /** 单项淘汰赛（含单淘汰）场次的轮次代码（R4…R1、QF、SF、BRONZE、F）；小组赛、排位赛、团体赛为 null。 */
  private knockoutRoundCode(match: { eventId: string | null; roundNo: number; round: string }) {
    if (!match.eventId || match.roundNo < 1 || match.roundNo >= SECOND_STAGE_FORMAL_ROUND_NO_BASE) return null;
    return KNOCKOUT_ROUND_CODES.includes(match.round) ? match.round : null;
  }

  /**
   * 排程先后：淘汰赛按轮次大小统一排（各项目先 1/8、再 1/4、半决赛，季军赛、决赛最后），
   * 不按 roundNo（签数不同的项目同一 roundNo 是不同轮次）；其他场次照旧按 roundNo。
   */
  private roundOrder(match: { eventId: string | null; roundNo: number; round: string }) {
    const code = this.knockoutRoundCode(match);
    return code ? 1000 + KNOCKOUT_ROUND_CODES.indexOf(code) : match.roundNo;
  }

  /**
   * 场次属于第一还是第二阶段。第二阶段：小组后的淘汰赛 / 交叉排位赛（roundNo ≥ 1）、
   * 淘汰+分组排名的排位赛和 A-H 第二阶段（roundNo ≥ 100）、团体「小组+淘汰」的淘汰赛。
   * 其余都算第一阶段，包括单循环、单淘汰这类只有一个阶段的赛制。
   */
  private matchStage(match: {
    roundNo: number;
    event?: { format: Format } | null;
    teamMatch?: { stage: string | null; teamCompetition: { format: TeamCompetitionFormat } } | null;
  }): 'first' | 'second' {
    if (match.event) {
      switch (match.event.format) {
        case Format.ROUND_ROBIN:
        case Format.SINGLE_ELIMINATION:
          return 'first';
        case Format.SINGLE_ELIMINATION_PLUS_GROUP_RANKING:
          return match.roundNo >= SECOND_STAGE_FORMAL_ROUND_NO_BASE ? 'second' : 'first';
        default:
          return match.roundNo >= 1 ? 'second' : 'first';
      }
    }
    if (match.teamMatch?.teamCompetition.format === TeamCompetitionFormat.GROUP_PLUS_KNOCKOUT) {
      return match.teamMatch.stage === 'KNOCKOUT' || match.teamMatch.stage === 'FINAL' ? 'second' : 'first';
    }
    return 'first';
  }

  private parseScheduleDate(value: string, localValue: string | undefined, errorMessage: string) {
    const parsed = this.parseNullableScheduleDate(value, localValue, errorMessage);
    if (!parsed) throw new BadRequestException(errorMessage);
    return parsed;
  }

  private parseNullableScheduleDate(
    value: string | null | undefined,
    localValue: string | null | undefined,
    errorMessage: string,
  ) {
    if (localValue === null || value === null) return null;
    const local = localValue?.trim();
    if (local) {
      const parsedLocal = this.parseScheduleLocalDate(local);
      if (!parsedLocal) throw new BadRequestException(errorMessage);
      return parsedLocal;
    }
    if (!value) return undefined;
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) throw new BadRequestException(errorMessage);
    return parsed;
  }

  private parseScheduleLocalDate(value: string) {
    const match = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?$/.exec(value);
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4] ?? 0);
    const minute = Number(match[5] ?? 0);
    const second = Number(match[6] ?? 0);
    if (
      month < 1 ||
      month > 12 ||
      day < 1 ||
      day > 31 ||
      hour < 0 ||
      hour > 23 ||
      minute < 0 ||
      minute > 59 ||
      second < 0 ||
      second > 59
    ) {
      return null;
    }
    return this.dateFromScheduleParts(year, month, day, hour * 60 + minute, second, 0);
  }

  private parseDailyWindow(
    startTime: string,
    endTime: string,
    breakPeriods: AutoScheduleDto['breakPeriods'] = [],
  ): DailyWindow {
    const startMinutes = this.timeToMinutes(startTime);
    const endMinutes = this.timeToMinutes(endTime);
    if (endMinutes <= startMinutes) {
      throw new BadRequestException('每日比赛结束时间必须晚于开始时间');
    }

    const parsedBreaks = (breakPeriods ?? [])
      .map((period) => {
        const start = this.timeToMinutes(period.startTime);
        const end = start + period.durationMinutes;
        if (start < startMinutes || end > endMinutes) {
          throw new BadRequestException('休息时段必须完整位于每日排程起止时间内');
        }
        return { start, end };
      })
      .sort((a, b) => a.start - b.start);

    for (let index = 1; index < parsedBreaks.length; index += 1) {
      if (parsedBreaks[index].start < parsedBreaks[index - 1].end) {
        throw new BadRequestException('休息时段不能重叠');
      }
    }

    return { startMinutes, endMinutes, breakPeriods: parsedBreaks };
  }

  private timeToMinutes(value: string) {
    const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
    if (!match) {
      throw new BadRequestException('每日比赛时段设置无效');
    }
    const hour = Number(match[1]);
    const minute = Number(match[2]);
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
      throw new BadRequestException('每日比赛时段设置无效');
    }
    return hour * 60 + minute;
  }

  private normalizeToDailyWindow(
    timestamp: number,
    matchMinutes: number,
    window: DailyWindow,
    allowedDays?: readonly string[] | null,
  ) {
    let candidate = timestamp;
    while (true) {
      const date = new Date(candidate);
      const parts = this.scheduleDateParts(date);
      // 组别只在指定日期比赛：不是指定日期就跳到下一个指定日期的开始时间；
      // 后面没有指定日期了返回 Infinity，上层按「排不进」处理。allowedDays 须按日期升序。
      if (allowedDays?.length) {
        const day = `${parts.year}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`;
        if (!allowedDays.includes(day)) {
          const next = allowedDays.find((item) => item > day);
          if (!next) return Number.POSITIVE_INFINITY;
          const [year, month, dayOfMonth] = next.split('-').map(Number);
          candidate = this.dateFromScheduleParts(year, month, dayOfMonth, window.startMinutes).getTime();
          continue;
        }
      }
      const minutes = parts.hour * 60 + parts.minute;
      if (minutes < window.startMinutes) {
        candidate = this.withMinutesOfDay(date, window.startMinutes).getTime();
        continue;
      }
      if (minutes + matchMinutes > window.endMinutes) {
        const nextDay = this.addScheduleDays(parts, 1);
        candidate = this.dateFromScheduleParts(
          nextDay.year,
          nextDay.month,
          nextDay.day,
          window.startMinutes,
        ).getTime();
        continue;
      }

      const overlappingBreak = window.breakPeriods.find(
        (period) => minutes < period.end && minutes + matchMinutes > period.start,
      );
      if (overlappingBreak) {
        candidate = this.withMinutesOfDay(date, overlappingBreak.end).getTime();
        continue;
      }
      return candidate;
    }
  }

  private longestPlayableMinutes(window: DailyWindow) {
    let longest = 0;
    let cursor = window.startMinutes;
    for (const period of window.breakPeriods) {
      longest = Math.max(longest, period.start - cursor);
      cursor = period.end;
    }
    return Math.max(longest, window.endMinutes - cursor);
  }

  private withMinutesOfDay(date: Date, minutes: number) {
    const parts = this.scheduleDateParts(date);
    return this.dateFromScheduleParts(parts.year, parts.month, parts.day, minutes);
  }

  private endOfDay(date: Date) {
    const parts = this.scheduleDateParts(date);
    return this.dateFromScheduleParts(parts.year, parts.month, parts.day, 23 * 60 + 59, 59, 999);
  }

  // 把时间戳折算成「比赛地自然日」的可比较序号,用于判断两个候选是否落在不同的比赛日。
  private dayKey(timestamp: number) {
    const { year, month, day } = this.scheduleDateParts(new Date(timestamp));
    return Date.UTC(year, month - 1, day);
  }

  private scheduleDateParts(date: Date) {
    const parts = new Map(scheduleDateTimeFormatter.formatToParts(date).map((part) => [part.type, part.value]));
    const year = Number(parts.get('year') ?? date.getUTCFullYear());
    const month = Number(parts.get('month') ?? date.getUTCMonth() + 1);
    const day = Number(parts.get('day') ?? date.getUTCDate());
    const hour = Number(parts.get('hour') ?? date.getUTCHours()) % 24;
    const minute = Number(parts.get('minute') ?? date.getUTCMinutes());
    return { year, month, day, hour, minute };
  }

  private formatScheduleDateTime(date: Date) {
    const { year, month, day, hour, minute } = this.scheduleDateParts(date);
    return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')} ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  }

  private dateFromScheduleParts(
    year: number,
    month: number,
    day: number,
    minutes: number,
    seconds = 0,
    milliseconds = 0,
  ) {
    const hour = Math.floor(minutes / 60);
    const minute = minutes % 60;
    return new Date(
      Date.UTC(year, month - 1, day, hour, minute, seconds, milliseconds) -
        SCHEDULE_TIME_ZONE_OFFSET_MINUTES * 60 * 1000,
    );
  }

  private addScheduleDays(parts: { year: number; month: number; day: number }, days: number) {
    const shifted = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days));
    return {
      year: shifted.getUTCFullYear(),
      month: shifted.getUTCMonth() + 1,
      day: shifted.getUTCDate(),
    };
  }

  private findOverlap(intervals: BusyInterval[], target: BusyInterval) {
    return intervals
      .sort((a, b) => a.start - b.start)
      .find((interval) => this.intervalsOverlap(interval, target));
  }

  private intervalsOverlap(a: BusyInterval, b: BusyInterval) {
    return a.start < b.end && b.start < a.end;
  }

  private addBusyInterval(map: Map<string, BusyInterval[]>, key: string, interval: BusyInterval) {
    const intervals = map.get(key) ?? [];
    intervals.push(interval);
    intervals.sort((a, b) => a.start - b.start);
    map.set(key, intervals);
  }

  private dependenciesReady<T extends {
    eventId: string | null;
    round: string;
    roundNo: number;
    matchNo: number;
    status: MatchStatus;
    winnerSide: number | null;
  }>(
    match: { eventId: string | null; round?: string | null; roundNo: number; matchNo: number },
    matchMap: Map<string, T>,
  ) {
    if (!match.eventId) return true;
    if (isSecondStageFormalRoundNo(match.roundNo)) {
      const expectedDependencies = secondStageDependencyMatchNos(match.matchNo);
      if (!expectedDependencies.length) return true;
      const dependencies = this.dependencyMatches(match, matchMap);
      return dependencies.length === expectedDependencies.length && dependencies.every(
        (dependency) =>
          dependency?.status === MatchStatus.COMPLETED && Boolean(dependency.winnerSide),
      );
    }
    if (match.roundNo <= 1) return true;
    const dependencies = this.dependencyMatches(match, matchMap);
    return dependencies.length === 2 && dependencies.every(
      (dependency) =>
        dependency?.status === MatchStatus.COMPLETED && Boolean(dependency.winnerSide),
    );
  }

  private dependencyMatches<T extends { eventId: string | null; round?: string | null; roundNo: number; matchNo: number }>(
    match: { eventId: string | null; round?: string | null; roundNo: number; matchNo: number },
    matchMap: Map<string, T>,
  ) {
    if (!match.eventId) return [];
    if (isSecondStageFormalRoundNo(match.roundNo)) {
      return secondStageDependencyMatchNos(match.matchNo)
        .map((matchNo) =>
          matchMap.get(this.matchKey(match.eventId!, secondStageFormalRoundNo(matchNo), matchNo)),
        )
        .filter((item): item is T => Boolean(item));
    }
    if (match.roundNo <= 1) return [];
    if (match.round === 'BRONZE') {
      return [
        matchMap.get(this.matchKey(match.eventId, match.roundNo - 1, 1)),
        matchMap.get(this.matchKey(match.eventId, match.roundNo - 1, 2)),
      ].filter((item): item is T => Boolean(item));
    }
    return [
      matchMap.get(this.matchKey(match.eventId, match.roundNo - 1, match.matchNo * 2 - 1)),
      matchMap.get(this.matchKey(match.eventId, match.roundNo - 1, match.matchNo * 2)),
    ].filter((item): item is T => Boolean(item));
  }

  private matchKey(eventId: string, roundNo: number, matchNo: number) {
    return `${eventId}:${roundNo}:${matchNo}`;
  }

  private overlaps(a: ScheduleMatch, b: ScheduleMatch) {
    if (!a.scheduledAt || !b.scheduledAt) return false;
    return a.scheduledAt < this.endTime(b) && b.scheduledAt < this.endTime(a);
  }

  private endTime(match: ScheduleMatch) {
    return this.addMinutes(match.scheduledAt!, match.durationMinutes);
  }

  private addMinutes(date: Date, minutes: number) {
    return new Date(date.getTime() + minutes * 60 * 1000);
  }

  private matchPlayerIds(match: ScheduleMatch) {
    return [...(match.side1?.playerIds ?? []), ...(match.side2?.playerIds ?? []),
      ...[match.team1Id, match.team2Id].filter(Boolean).map(id => `team:${id}`)];
  }

  private playerIds(registration: any) {
    if (!registration) return [];
    if (registration.playerIds) return registration.playerIds as string[];
    return [registration.player1Id, registration.player2Id].filter(Boolean) as string[];
  }

  private async registrationMap(ids: Array<string | null>) {
    const compactIds = [...new Set(ids.filter(Boolean) as string[])];
    if (!compactIds.length) return new Map<string, any>();
    const registrations = await this.prisma.registration.findMany({
      where: { id: { in: compactIds.filter(id => !id.startsWith('lineup:')) } },
      include: { player1: true, player2: true },
    });
    const map = new Map<string, any>(registrations.map((registration) => [registration.id, registration]));
    const lineups = await new TeamCompetitionsService(this.prisma).buildLineupRegistrationMap(compactIds);
    for (const [key, value] of lineups) map.set(key, value);
    return map;
  }

  private registrationView(registration: any): RegistrationView | null {
    if (!registration) return null;
    if (registration.playerIds) return { id: registration.id, name: registration.name, affiliation: registration.affiliation, playerIds: registration.playerIds };
    return {
      id: registration.id,
      name: registration.player2
        ? `${registration.player1.name} / ${registration.player2.name}`
        : registration.player1.name,
      affiliation: registration.player2
        ? `${registration.player1.affiliation} / ${registration.player2.affiliation}`
        : registration.player1.affiliation,
      playerIds: this.playerIds(registration),
    };
  }

  private async resolveTeamMatchTournamentId(teamMatchId?: string | null) {
    if (!teamMatchId) throw new BadRequestException('无法确定该场次所属赛事');
    const teamMatch = await this.prisma.teamMatch.findUnique({
      where: { id: teamMatchId },
      include: { teamCompetition: true },
    });
    if (!teamMatch) throw new NotFoundException('团体赛对阵不存在');
    return teamMatch.teamCompetition.tournamentId;
  }

  private tournamentMatches(tournamentId: string, eventId?: string, eventIds?: string[]): Prisma.MatchWhereInput {
    if (eventIds?.length) return { event: { tournamentId, id: { in: eventIds } } };
    if (eventId) return { event: { tournamentId, id: eventId } };
    return { OR: [{ event: { tournamentId } }, { teamMatch: { teamCompetition: { tournamentId } } }] };
  }

  private async ensureTournament(id: string) {
    const tournament = await this.prisma.tournament.findUnique({ where: { id } });
    if (!tournament) throw new NotFoundException('赛事不存在');
    return tournament;
  }

  private async ensureVenue(id: string) {
    const venue = await this.prisma.venue.findUnique({ where: { id } });
    if (!venue) throw new NotFoundException('场地不存在');
    return venue;
  }
}
