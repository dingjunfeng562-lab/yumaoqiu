import { createHash } from 'node:crypto';
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Format, MatchStatus, Prisma, RegistrationStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { groupFields, type GroupFields } from '../common/age-eligibility';
import { identityForExport } from '../common/registration-eligibility';
import { groupCodeSortValue, isNumericGroupCode } from '../common/group-code';
import { SECOND_STAGE_FORMAL_ROUND_NO_BASE } from '../common/second-stage-bracket';
import * as ExcelJS from 'exceljs';
import { applyFinalRankings, teamStandings } from '../common/final-rankings';
import { isByeMatch, knockoutPlacements } from '../common/knockout-placement';
import { secondStageRankingLimit } from '../common/second-stage-bracket';
import { groupSizesFromGroupMatches } from '../common/knockout-skeleton';
import { buildOrderbookWorkbook, eventImageParts, eventMatchCodes, teamCompetitionEvents, type EventImageStage } from './orderbook-workbook';
import { bracketTreeSection, formatBracketGeneratedAt, renderStagesSvg, sheetSection } from './bracket-svg';
import { applyEventMixes, hasEventMix } from './export-mix';
import { hostDisplayLabel, MIX_CATEGORY_LABELS, mixCategory, mixOriginLabel } from '../common/event-mix';
import { teamCompetitionLabel } from '../common/team-competition-label';

const XLS_CONTENT_TYPE = 'application/vnd.ms-excel';
const XLSX_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const EXPORT_TIME_ZONE = 'Asia/Shanghai';

const exportDateTimeFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: EXPORT_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

export type ExportKind =
  | 'schedule'
  | 'results'
  | 'registrations'
  | 'roster-student'
  | 'roster-social'
  | 'bracket'
  | 'orderbook';
export const EXPORT_KINDS: ExportKind[] = [
  'schedule',
  'results',
  'registrations',
  'roster-student',
  'roster-social',
  'bracket',
  'orderbook',
];
type CellValue = string | number | boolean | null | undefined;
type Worksheet = {
  name: string;
  rows: CellValue[][];
};
export type {
  ExportTournament,
  ExportEvent,
  ExportMatch,
  ExportRegistration,
  ExportVenue,
  ExportSecondStage,
  ExportSecondStageMatch,
  ExportSecondStageSlot,
};
type StandingRow = {
  id: string;
  name: string;
  affiliation: string;
  played: number;
  wins: number;
  losses: number;
  gameDiff: number;
};

type ExportRegistration = {
  finalRank?: number | null;
  /** 混编主项目里的报名：选手的原项目（高一组 · 女子单打），名次表「原项目」列用。 */
  mixOrigin?: string;
  id: string;
  eventId: string;
  entrantType?: string;
  studentId: string | null;
  college?: string | null;
  majorGrade?: string | null;
  partnerStudentId?: string | null;
  partnerSchool?: string | null;
  partnerCollege?: string | null;
  partnerMajorGrade?: string | null;
  partnerClassName?: string | null;
  partnerPhone?: string | null;
  createdAt: Date;
  className: string | null;
  groupName: string | null;
  teamName: string | null;
  isSeed: boolean;
  seedRank: number | null;
  player1: {
    name: string;
    gender: string;
    affiliation: string;
    contact: string | null;
  };
  player2: {
    name: string;
    gender: string;
    affiliation: string;
    contact: string | null;
  } | null;
  /** 报名表导出用：证件信息（含完整号码密文），导出时解密；其它导出不用。 */
  identityData?: Prisma.JsonValue | null;
  partnerIdentityData?: Prisma.JsonValue | null;
  competitionRegistration: {
    school: string | null;
    // 只有报名表导出查询这几列，其它导出不需要。
    age?: number | null;
    shirtSize?: string | null;
    identityData?: Prisma.JsonValue | null;
    guestEmail?: string | null;
    user?: { email: string } | null;
    eventItems: Array<{
      eventId: string;
      partnerStudentId: string | null;
      partnerAge?: number | null;
      partnerShirtSize?: string | null;
      partnerIdentityData?: Prisma.JsonValue | null;
    }>;
  } | null;
};

type ExportMatch = {
  id: string;
  round: string | number | null;
  roundNo: number | null;
  matchNo: number | null;
  venueId: string | null;
  scheduledAt: Date | null;
  scheduledAtLocal?: string | null;
  status: string;
  durationMinutes: number;
  side1Id: string | null;
  side2Id: string | null;
  winnerSide: number | null;
  updatedAt: Date;
  venue: {
    name: string;
    sortOrder: number;
  } | null;
  referee: {
    username: string | null;
  } | null;
  games: Array<{
    gameNo: number;
    side1Score: number;
    side2Score: number;
  }>;
  // 团体赛由子项场次映射而来：项目列/轮次列与双方文字由映射时给定，
  // 使出片与单项秩序册共用同一套版式。
  label?: string;
  roundText?: string;
  // 秩序表用：单位 + 出场名单（未锁定时为占位）。
  side1Text?: { unit: string; name: string };
  side2Text?: { unit: string; name: string };
  // 其它工作表用：对阵显示的参赛方名称（团体赛为队名）。
  side1Name?: string;
  side2Name?: string;
  // 团体赛：场次号文字与团体总比分（子项胜负场）。
  matchNoText?: string;
  scoreText?: string;
};

type ExportSecondStageSlot = {
  slot: string;
  sortOrder: number;
  entrantId: string | null;
  entrantNameSnapshot: string | null;
};

type ExportSecondStageMatch = {
  matchNo: number;
  roundName: string;
  area: string;
  slotInfo: string | null;
  side1Source: string | null;
  side2Source: string | null;
  side1Id: string | null;
  side2Id: string | null;
  side1NameSnapshot: string | null;
  side2NameSnapshot: string | null;
  score: string | null;
  status: string;
  winnerSide: number | null;
  winnerId: string | null;
  winnerNameSnapshot: string | null;
};

type ExportSecondStage = {
  status: string;
  mode: string;
  rankingMode: string;
  rankingLimit?: number | null;
  slots: ExportSecondStageSlot[];
  matches: ExportSecondStageMatch[];
  rankings: Array<{ rank: number; entrantId: string | null; entrantNameSnapshot: string | null }>;
};

type ExportEvent = {
  /** 混编用：并入单项的 mixHostId 指向主项目 id。团体赛映射出的伪项目没有。 */
  id?: string;
  mixHostId?: string | null;
  type: string;
  entrantType?: string;
  groupLabel?: string | null;
  /** 报名表导出用：所属组别的报名字段配置（决定加不加身份证号、邮箱列）。 */
  group?: { fieldRules: Prisma.JsonValue | null } | null;
  format?: string;
  rankingLimit?: number | null;
  qualifiersPerGroup?: number | null;
  /** 各组人数（组别代码 → 人数）。按阶段导出第二阶段时 matches 里没有小组赛场次，出线前的对阵骨架按它画。 */
  groupSizes?: Record<string, number>;
  registrations: ExportRegistration[];
  matches: ExportMatch[];
  secondStage?: ExportSecondStage | null;
  // 团体赛映射出的伪项目：名称与场次号前缀由映射时给定。
  label?: string;
  codePrefix?: string;
  codeStart?: number;
  /** 场次 id → 场次号。按阶段导出时按整个项目预先算好（matches 只有本阶段场次）。 */
  matchCodes?: Record<string, string>;
  teamCompetition?: ExportTeamCompetition;
};

type ExportVenue = {
  id: string;
  name: string;
  sortOrder: number;
  isActive?: boolean;
};

type ExportTeamItem = { id: string; eventType: string; sortOrder: number };

type ExportTeamMatchChild = {
  id: string;
  matchNo?: number;
  finishedAt?: Date | string | null;
  status: string;
  winnerSide: number | null;
  scheduledAt: Date | null;
  scheduledAtLocal?: string | null;
  lineupLocked: boolean;
  teamCompetitionItemId: string | null;
  teamCompetitionItem: { eventType: string; sortOrder: number } | null;
  venue: { id: string; name: string; sortOrder: number } | null;
  games?: Array<{ gameNo: number; side1Score: number; side2Score: number }>;
};

type ExportTeamLineup = {
  teamId: string;
  teamCompetitionItemId: string;
  player1: { name: string };
  player2: { name: string } | null;
};

type ExportTeamMatch = {
  id: string;
  round: string;
  roundNo: number;
  matchNo: number;
  stage?: string | null;
  groupId?: string | null;
  status: string;
  team1Id: string | null;
  team2Id: string | null;
  winnerTeamId: string | null;
  team1Wins: number;
  team2Wins: number;
  lineups?: ExportTeamLineup[];
  matches?: ExportTeamMatchChild[];
};

type ExportTeamCompetition = {
  name: string;
  entrantType?: string;
  winThreshold?: number;
  format?: string | null;
  groupCount?: number | null;
  advancePerGroup?: number | null;
  groups?: Array<{ id: string; groupNo: number; groupName: string; teams?: Array<{ teamId: string }> }>;
  items?: ExportTeamItem[];
  teams: Array<{ id: string; name: string; affiliation: string; finalRank?: number | null }>;
  teamMatches: ExportTeamMatch[];
};

type ExportTournament = {
  teamCompetitions?: ExportTeamCompetition[];
  name: string;
  startDate: Date;
  endDate: Date;
  events: ExportEvent[];
  venues?: ExportVenue[];
};

const EVENT_TYPE_LABELS: Record<string, string> = {
  MENS_SINGLES: '男子单打',
  WOMENS_SINGLES: '女子单打',
  MENS_DOUBLES: '男子双打',
  WOMENS_DOUBLES: '女子双打',
  MIXED_DOUBLES: '混合双打',
};

const STATUS_LABELS: Record<string, string> = {
  PENDING: '未开始',
  LIVE: '进行中',
  COMPLETED: '已结束',
};

const GENDER_LABELS: Record<string, string> = {
  MALE: '男',
  FEMALE: '女',
};

const ENTRANT_LABELS: Record<string, string> = {
  SCHOOL: '学生组',
  SOCIAL: '第三方',
};

function eventExportLabel(event: { type: string; groupLabel?: string | null; label?: string | null }) {
  const base = event.label ?? EVENT_TYPE_LABELS[event.type] ?? event.type;
  return event.groupLabel ? `${event.groupLabel} · ${base}` : base;
}

function entrantExportLabel(value?: string | null) {
  return value ? ENTRANT_LABELS[value] ?? value : '';
}

/** 淘汰赛轮次代码 → 中文阶段名。导出文件里直接显示代码（R1/QF/SF/F）看不出是哪一轮。 */
const KNOCKOUT_ROUND_LABELS: Record<string, string> = {
  F: '决赛',
  SF: '半决赛',
  QF: '1/4决赛',
  R1: '1/8决赛',
  R2: '1/16决赛',
  R3: '1/32决赛',
  R4: '1/64决赛',
  BRONZE: '季军赛',
};

/** 导出里的「轮次/阶段」列：淘汰赛代码翻成中文，排位赛 P5 → 5-6名决赛，其余原样。 */
export function exportRoundLabel(match: ExportMatch): string {
  if (match.roundText) return match.roundText;
  const roundNo = match.roundNo ?? 0;
  const round = typeof match.round === 'string' ? match.round : match.round != null ? String(match.round) : '';
  if (roundNo >= 1 && roundNo < 100) {
    if (KNOCKOUT_ROUND_LABELS[round]) return KNOCKOUT_ROUND_LABELS[round];
    const playoff = /^P(\d+)$/.exec(round);
    if (playoff) return `${playoff[1]}-${Number(playoff[1]) + 1}名决赛`;
    return round || '淘汰赛';
  }
  if (roundNo === 0 && !round) return '小组循环';
  // 数字编号单写「1」会被看成第 1 轮，写成「1组」；字母编号照旧只写 A。
  if (roundNo === 0 && isNumericGroupCode(round)) return `${round}组`;
  return round;
}

@Injectable()
export class ExportsService {
  constructor(private prisma: PrismaService) {}

  async exportTournament(tournamentId: string, kind: string) {
    const snapshot = await this.tournamentSnapshot(tournamentId, kind);
    return this.buildTournamentExport(snapshot.tournament, snapshot.kind);
  }

  /**
   * 读取导出所需的全部赛事数据并计算指纹：数据任何变动（赛程、比分、报名、名次、赛事名称等）都会让指纹变化，
   * 已生成的导出文件据此判断是否需要重建。
   */
  async tournamentSnapshot(tournamentId: string, kind: string) {
    if (!this.isExportKind(kind)) {
      throw new BadRequestException('导出类型必须是 schedule、results、registrations、bracket 或 orderbook');
    }

    const found = await this.findTournamentForExport(tournamentId, kind);
    if (!found) throw new NotFoundException('赛事不存在');
    // 混编：秩序册、对阵表、赛程、成绩按主项目合并；报名表和回导模板仍按原单项列出。
    const tournament = kind === 'registrations' || kind === 'roster-student' || kind === 'roster-social'
      ? found
      : applyEventMixes(found);

    // 生成器版本也进指纹：改了出片逻辑（如淘汰赛名次折算）后，旧缓存文件会在下次下载/巡检时自动重建。
    const fingerprint = createHash('sha256').update(kind === 'orderbook' ? 'team-orderbook-v11-stage-titles' : 'team-standings-v7-r4-label').update(kind).update(JSON.stringify(tournament)).digest('hex');
    return { kind, tournament, fingerprint };
  }

  async buildTournamentExport(tournament: ExportTournament, kind: ExportKind) {
    if (kind === 'roster-student' || kind === 'roster-social') {
      return this.buildRosterTemplate(tournament, kind);
    }
    // 秩序册走高保真 .xlsx（含日程表、秩序表、各项目流程表）；其余沿用轻量 .xls。
    if (kind === 'orderbook') {
      return {
        filename: this.exportFilename(tournament.name, '秩序册', 'xlsx'),
        content: await buildOrderbookWorkbook(this.withScheduledAtLocal(tournament)),
        contentType: XLSX_CONTENT_TYPE,
      };
    }

    const worksheets = this.buildWorksheets(tournament, kind);
    const label = this.exportLabel(kind);

    return {
      filename: this.exportFilename(tournament.name, label, 'xls'),
      content: this.toWorkbookXml(worksheets),
      contentType: XLS_CONTENT_TYPE,
    };
  }

  /**
   * 单项「按阶段」秩序册（高保真 .xlsx）：场地排程页「按阶段导出秩序册」用。
   * 复用全量秩序册的同一套生成器（日程表 + 秩序表 + 流程表），与数据导出页「秩序册」格式内容一致；
   * stage 仅决定流程表只画第一阶段或第二阶段，日程表/秩序表按该阶段场次（含未排程的，流程表会完整呈现）。
   */
  async exportEventStageOrder(eventId: string, stage: 'first' | 'second') {
    const { event, eventRegistrations, mixed, codePrefix, allMatches } = await this.loadEventExport(eventId);

    // 只取目标阶段的场次喂给日程表/秩序表；流程表会按 stage 完整呈现该阶段结构（含未排程的）。
    const stageMatches = this.orderStageMatches(
      allMatches.filter((match) => this.isStageMatch(event.format, match.roundNo ?? 0, stage)),
    );
    // 场次号按整个项目编（小组赛也参与编号），和整本秩序册、对阵图（PNG）一致。
    const matchCodes = Object.fromEntries(eventMatchCodes({ type: event.type, codePrefix, matches: allMatches }));

    const tournament: ExportTournament = {
      name: event.tournament.name,
      startDate: event.tournament.startDate,
      endDate: event.tournament.endDate,
      venues: event.tournament.venues,
      events: [
        {
          type: event.type,
          format: event.format,
          qualifiersPerGroup: event.qualifiersPerGroup,
          registrations: eventRegistrations as unknown as ExportRegistration[],
          ...(mixed ? { label: hostDisplayLabel(event), groupLabel: null } : {}),
          ...(codePrefix ? { codePrefix } : {}),
          matchCodes,
          matches: stageMatches,
          secondStage: event.secondStage as unknown as ExportSecondStage | null,
          // 第二阶段只带淘汰场次；出线前的对阵骨架要按各组人数画，单独带上。
          ...(stage === 'second'
            ? { groupSizes: Object.fromEntries(groupSizesFromGroupMatches(event.matches)) }
            : {}),
        },
      ],
    };

    const eventLabel = mixed ? hostDisplayLabel(event) : (EVENT_TYPE_LABELS[event.type] ?? event.type);
    const stageLabel = stage === 'first' ? '第一阶段' : '第二阶段';
    return {
      filename: this.exportFilename(`${event.tournament.name}-${eventLabel}`, `${stageLabel}秩序册`, 'xlsx'),
      content: await buildOrderbookWorkbook(tournament, { stage }),
      contentType: XLSX_CONTENT_TYPE,
    };
  }

  /**
   * 后台「数据导出 → 对阵图（PNG）」：按阶段把单项的秩序册流程表内容画成 SVG，浏览器转成 PNG 下载。
   * 第一阶段 = 小组赛成绩表（淘汰+分组排名为淘汰对阵树），第二阶段 = 淘汰对阵树 / A-H 晋级赛 / 交叉排位赛，
   * 全部阶段 = 两段上下排在一张图里；单淘汰、单循环只有一个阶段。出线前（标准2023）淘汰赛按「X组第N名」预排。
   */
  async exportEventBracketImage(eventId: string, stage: EventImageStage = 'all') {
    const { event, eventRegistrations, mixed, codePrefix, allMatches } = await this.loadEventExport(eventId);
    const exportEvent: ExportEvent = {
      type: event.type,
      format: event.format,
      qualifiersPerGroup: event.qualifiersPerGroup,
      registrations: eventRegistrations as unknown as ExportRegistration[],
      ...(codePrefix ? { codePrefix } : {}),
      // 全部场次：场次号与整本秩序册一致（小组赛也参与编号），骨架按小组赛场次统计各组人数。
      matches: allMatches,
      secondStage: event.secondStage as unknown as ExportSecondStage | null,
    };
    const result = eventImageParts(exportEvent, stage);
    if ('reason' in result) throw new BadRequestException(result.reason);

    const typeLabel = EVENT_TYPE_LABELS[event.type] ?? event.type;
    const eventLabel = mixed ? hostDisplayLabel(event) : [event.groupLabel, typeLabel].filter(Boolean).join(' · ');
    const { tree } = result;
    const subtitle = [
      tree ? `淘汰赛 ${tree.drawSize} 签` : '',
      tree?.preview ? '小组赛结束前预排，签位按小组名次占位，出线后自动填入' : '',
      `生成于 ${formatBracketGeneratedAt(new Date())}`,
    ].filter(Boolean).join(' · ');
    const many = result.parts.length > 1;
    const sections = result.parts.map((part) => ({
      ...(many ? { heading: part.label } : {}),
      ...(part.tree ? bracketTreeSection(part.tree) : sheetSection(part.sheet!)),
    }));
    const image = renderStagesSvg({ title: `${event.tournament.name} · ${eventLabel} · ${result.label}`, subtitle }, sections);
    return {
      filename: this.exportFilename(`${event.tournament.name}-${eventLabel.replace(/ · /g, '')}`, result.label.replace(/[（）]/g, ''), 'png'),
      ...image,
    };
  }

  /** 单项导出（按阶段秩序册、对阵图）共用：单项、全部场次、第二阶段与已审核报名（混编连同并入单项的选手）。 */
  private async loadEventExport(eventId: string) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: {
        type: true,
        format: true,
        qualifiersPerGroup: true,
        tournament: {
          select: {
            name: true,
            startDate: true,
            endDate: true,
            venues: {
              orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
              select: { id: true, name: true, sortOrder: true },
            },
          },
        },
        id: true,
        groupLabel: true,
        mixHostId: true,
        mixMembers: { select: { id: true, type: true, groupLabel: true } },
        matches: {
          orderBy: [{ scheduledAt: 'asc' }, { roundNo: 'asc' }, { matchNo: 'asc' }],
          select: {
            id: true,
            round: true,
            roundNo: true,
            matchNo: true,
            venueId: true,
            scheduledAt: true,
            status: true,
            durationMinutes: true,
            side1Id: true,
            side2Id: true,
            winnerSide: true,
            updatedAt: true,
            venue: { select: { name: true, sortOrder: true } },
            referee: { select: { username: true } },
            games: {
              orderBy: { gameNo: 'asc' },
              select: { gameNo: true, side1Score: true, side2Score: true },
            },
          },
        },
        // 第二阶段（前8/前6晋级赛）后台指定的签位与对阵，用于流程表第二阶段对阵图。
        secondStage: {
          select: {
            status: true,
            mode: true,
            rankingMode: true,
            rankingLimit: true,
            slots: {
              orderBy: { sortOrder: 'asc' },
              select: { slot: true, sortOrder: true, entrantId: true, entrantNameSnapshot: true },
            },
            matches: {
              orderBy: { matchNo: 'asc' },
              select: {
                matchNo: true,
                roundName: true,
                area: true,
                slotInfo: true,
                side1Source: true,
                side2Source: true,
                side1Id: true,
                side2Id: true,
                side1NameSnapshot: true,
                side2NameSnapshot: true,
                score: true,
                status: true,
                winnerSide: true,
                winnerId: true,
                winnerNameSnapshot: true,
              },
            },
            rankings: {
              orderBy: { rank: 'asc' },
              select: { rank: true, entrantId: true, entrantNameSnapshot: true },
            },
          },
        },
      },
    });
    if (!event) throw new NotFoundException('单项不存在');
    // 混编：并入单项没有自己的场次，到主项目导出；主项目连同并入单项的选手一起导出，并用混编名。
    if (event.mixHostId) throw new BadRequestException('该单项已并入混编，请在主项目导出秩序册');
    const registrations = await this.prisma.registration.findMany({
      where: { eventId: { in: [event.id, ...event.mixMembers.map((member) => member.id)] }, status: RegistrationStatus.APPROVED },
      select: {
        id: true,
        eventId: true,
        studentId: true,
        createdAt: true,
        className: true,
        groupName: true,
        teamName: true,
        isSeed: true,
        seedRank: true,
        finalRank: true,
        player1: { select: { name: true, gender: true, affiliation: true, contact: true } },
        player2: { select: { name: true, gender: true, affiliation: true, contact: true } },
        competitionRegistration: {
          select: {
            school: true,
            age: true,
            shirtSize: true,
            eventItems: { select: { eventId: true, partnerStudentId: true, partnerAge: true, partnerShirtSize: true } },
          },
        },
      },
    });
    const ownerOf = new Map([event, ...event.mixMembers].map((owner) => [owner.id, owner]));
    const mixed = event.mixMembers.length > 0;
    const eventRegistrations = registrations.map((registration) => (mixed
      ? { ...registration, mixOrigin: mixOriginLabel(ownerOf.get(registration.eventId) ?? event) }
      : registration));
    // 不同项目混编（男单 + 女单）时场次号前缀用「单打 / 双打」，同整本秩序册（export-mix.ts）。
    const codePrefix = event.mixMembers.some((member) => member.type !== event.type)
      ? MIX_CATEGORY_LABELS[mixCategory(event.type)]
      : undefined;
    const allMatches = (event.matches as unknown as ExportMatch[]).map((match) => this.withMatchScheduledAtLocal(match));
    return { event, eventRegistrations, mixed, codePrefix, allMatches };
  }

  /**
   * 阶段归属判定（按赛制）：
   * - 单淘汰+小组排位(SINGLE_ELIMINATION_PLUS_GROUP_RANKING)：第一阶段=单淘汰(1≤roundNo<100)，第二阶段=排位赛(roundNo≥100)；
   * - 其余含小组的赛制（含标准2023）：第一阶段=小组循环(roundNo=0)，第二阶段=淘汰/排位(roundNo≥1)。
   */
  private isStageMatch(format: Format, roundNo: number, stage: 'first' | 'second') {
    if (format === Format.SINGLE_ELIMINATION_PLUS_GROUP_RANKING) {
      return stage === 'first'
        ? roundNo >= 1 && roundNo < SECOND_STAGE_FORMAL_ROUND_NO_BASE
        : roundNo >= SECOND_STAGE_FORMAL_ROUND_NO_BASE;
    }
    return stage === 'first' ? roundNo === 0 : roundNo >= 1;
  }

  private orderStageMatches(matches: ExportMatch[]) {
    return [...matches].sort(
      (a, b) =>
        Number(!a.scheduledAt) - Number(!b.scheduledAt) ||
        this.matchSortValue(a) - this.matchSortValue(b) ||
        (a.venue?.sortOrder ?? Number.MAX_SAFE_INTEGER) -
          (b.venue?.sortOrder ?? Number.MAX_SAFE_INTEGER) ||
        (a.venue?.name ?? '').localeCompare(b.venue?.name ?? '', 'zh-CN') ||
        (a.roundNo ?? 0) - (b.roundNo ?? 0) ||
        (a.matchNo ?? 0) - (b.matchNo ?? 0) ||
        a.id.localeCompare(b.id),
    );
  }

  private withScheduledAtLocal(tournament: ExportTournament): ExportTournament {
    return {
      ...tournament,
      events: tournament.events.map((event) => ({
        ...event,
        matches: event.matches.map((match) => this.withMatchScheduledAtLocal(match)),
      })),
    };
  }

  private withMatchScheduledAtLocal(match: ExportMatch): ExportMatch {
    return {
      ...match,
      scheduledAtLocal: match.scheduledAt ? this.formatDateTime(match.scheduledAt) : null,
    };
  }

  private async findTournamentForExport(tournamentId: string, kind: ExportKind): Promise<ExportTournament | null> {
    const baseSelect = {
      name: true,
      startDate: true,
      endDate: true,
    } as const;

    if (kind === 'registrations' || kind === 'roster-student' || kind === 'roster-social') {
      return this.prisma.tournament.findUnique({
        where: { id: tournamentId },
        select: {
          ...baseSelect,
          events: {
            orderBy: [{ entrantType: 'asc' }, { type: 'asc' }],
            select: {
              id: true,
              mixHostId: true,
              type: true,
              entrantType: true,
              groupLabel: true,
              // 报名表：按组别的报名字段决定加不加身份证号、邮箱列。
              group: { select: { fieldRules: true } },
              registrations: {
                where: { status: RegistrationStatus.APPROVED },
                orderBy: [{ groupName: 'asc' }, { isSeed: 'desc' }, { seedRank: 'asc' }, { createdAt: 'asc' }],
                select: {
                  id: true,
                  eventId: true,
                  entrantType: true,
                  // 报名表：证件信息（含完整号码密文），导出时解密。
                  identityData: true,
                  partnerIdentityData: true,
                  studentId: true,
                  college: true,
                  majorGrade: true,
                  partnerStudentId: true,
                  partnerSchool: true,
                  partnerCollege: true,
                  partnerMajorGrade: true,
                  partnerClassName: true,
                  partnerPhone: true,
                  createdAt: true,
                  className: true,
                  groupName: true,
                  teamName: true,
                  isSeed: true,
                  seedRank: true,
                  finalRank: true,
                  player1: {
                    select: {
                      name: true,
                      gender: true,
                      affiliation: true,
                      contact: true,
                    },
                  },
                  player2: {
                    select: {
                      name: true,
                      gender: true,
                      affiliation: true,
                      contact: true,
                    },
                  },
                  competitionRegistration: {
                    select: {
                      school: true,
                      // 报名表末尾追加的年龄、衣服尺寸、身份证号、邮箱列。
                      age: true,
                      shirtSize: true,
                      identityData: true,
                      guestEmail: true,
                      user: { select: { email: true } },
                      eventItems: {
                        select: {
                          eventId: true,
                          partnerStudentId: true,
                          partnerCollege: true,
                          partnerMajorGrade: true,
                          partnerAge: true,
                          partnerShirtSize: true,
                          partnerIdentityData: true,
                        },
                      },
                    },
                  },
                },
              },
              matches: {
                select: {
                  id: true,
                  round: true,
                  roundNo: true,
                  matchNo: true,
                  venueId: true,
                  scheduledAt: true,
                  status: true,
                  durationMinutes: true,
                  side1Id: true,
                  side2Id: true,
                  winnerSide: true,
                  updatedAt: true,
                  venue: { select: { name: true, sortOrder: true } },
                  referee: { select: { username: true } },
                  games: {
                    orderBy: { gameNo: 'asc' },
                    select: {
                      gameNo: true,
                      side1Score: true,
                      side2Score: true,
                    },
                  },
                },
                orderBy: [{ scheduledAt: 'asc' }, { roundNo: 'asc' }, { matchNo: 'asc' }],
              },
            },
          },
          teamCompetitions: {
            select: {
              name: true,
              entrantType: true,
              groups: {
                orderBy: { groupNo: 'asc' },
                select: {
                  id: true,
                  groupName: true,
                  teams: { select: { teamId: true } },
                },
              },
              teams: {
                select: {
                  id: true,
                  name: true,
                  affiliation: true,
                  finalRank: true,
                },
              },
            },
          },
        },
      }) as Promise<ExportTournament | null>;
    }

    return this.prisma.tournament.findUnique({
      where: { id: tournamentId },
      select: {
        ...baseSelect,
        teamCompetitions: { include: {
          teams: true,
          items: { orderBy: { sortOrder: 'asc' } },
          groups: { orderBy: { groupNo: 'asc' }, include: { teams: { select: { teamId: true } } } },
          teamMatches: { orderBy: [{ roundNo: 'asc' }, { matchNo: 'asc' }], include: {
            lineups: { include: { player1: true, player2: true } },
            matches: {
              orderBy: { matchNo: 'asc' },
              include: {
                teamCompetitionItem: true,
                venue: { select: { id: true, name: true, sortOrder: true } },
                games: { orderBy: { gameNo: 'asc' } },
              },
            },
          } },
        } },
        venues: {
          orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
          select: { id: true, name: true, sortOrder: true, isActive: true },
        },
        events: {
          orderBy: [{ entrantType: 'asc' }, { type: 'asc' }],
          select: {
            id: true,
            mixHostId: true,
            type: true,
            entrantType: true,
            groupLabel: true,
            format: true,
            rankingLimit: true,
            qualifiersPerGroup: true,
            registrations: {
              where: { status: RegistrationStatus.APPROVED },
              orderBy: [{ groupName: 'asc' }, { isSeed: 'desc' }, { seedRank: 'asc' }, { createdAt: 'asc' }],
              select: {
                id: true,
                eventId: true,
                entrantType: true,
                studentId: true,
                college: true,
                majorGrade: true,
                partnerStudentId: true,
                partnerSchool: true,
                partnerCollege: true,
                partnerMajorGrade: true,
                partnerClassName: true,
                partnerPhone: true,
                createdAt: true,
                className: true,
                groupName: true,
                teamName: true,
                isSeed: true,
                seedRank: true,
                finalRank: true,
                player1: {
                  select: {
                    name: true,
                    gender: true,
                    affiliation: true,
                    contact: true,
                  },
                },
                player2: {
                  select: {
                    name: true,
                    gender: true,
                    affiliation: true,
                    contact: true,
                  },
                },
                competitionRegistration: {
                  select: {
                    school: true,
                    eventItems: {
                      select: {
                        eventId: true,
                        partnerStudentId: true,
                        partnerCollege: true,
                        partnerMajorGrade: true,
                      },
                    },
                  },
                },
              },
            },
            matches: {
              orderBy: [{ scheduledAt: 'asc' }, { roundNo: 'asc' }, { matchNo: 'asc' }],
              select: {
                id: true,
                round: true,
                roundNo: true,
                matchNo: true,
                venueId: true,
                scheduledAt: true,
                status: true,
                durationMinutes: true,
                side1Id: true,
                side2Id: true,
                winnerSide: true,
                updatedAt: true,
                venue: { select: { name: true, sortOrder: true } },
                referee: { select: { username: true } },
                games: {
                  orderBy: { gameNo: 'asc' },
                  select: {
                    gameNo: true,
                    side1Score: true,
                    side2Score: true,
                  },
                },
              },
            },
            // 第二阶段（前8/前6晋级赛）由后台手动指定的签位与对阵，用于秩序册流程图。
            secondStage: {
              select: {
                status: true,
                mode: true,
                rankingMode: true,
                rankingLimit: true,
                slots: {
                  orderBy: { sortOrder: 'asc' },
                  select: { slot: true, sortOrder: true, entrantId: true, entrantNameSnapshot: true },
                },
                matches: {
                  orderBy: { matchNo: 'asc' },
                  select: {
                    matchNo: true,
                    roundName: true,
                    area: true,
                    slotInfo: true,
                    side1Source: true,
                    side2Source: true,
                    side1Id: true,
                    side2Id: true,
                    side1NameSnapshot: true,
                    side2NameSnapshot: true,
                    score: true,
                    status: true,
                    winnerSide: true,
                    winnerId: true,
                    winnerNameSnapshot: true,
                  },
                },
                rankings: {
                  orderBy: { rank: 'asc' },
                  select: { rank: true, entrantId: true, entrantNameSnapshot: true },
                },
              },
            },
          },
        },
      },
    }) as Promise<ExportTournament | null>;
  }

  private exportEventsWithTeams(tournament: ExportTournament): ExportEvent[] {
    const teamEvents = teamCompetitionEvents(tournament);
    return teamEvents.length ? [...tournament.events, ...teamEvents] : tournament.events;
  }

  private eventExportLabel(event: ExportEvent) {
    const base = event.label ?? EVENT_TYPE_LABELS[event.type] ?? event.type;
    return event.groupLabel ? `${event.groupLabel} · ${base}` : base;
  }

  private eventMatchLabel(event: ExportEvent, match: ExportMatch) {
    const base = this.eventExportLabel(event);
    return match.label ? `${base} · ${match.label}` : base;
  }

  private matchSideLabel(
    match: ExportMatch,
    side: 1 | 2,
    registrationMap: Map<string, ExportRegistration>,
  ) {
    const snapshot = side === 1 ? match.side1Name : match.side2Name;
    if (snapshot) return snapshot;
    // 轮空场（已结束、只有一方）空的一方写「轮空」，不写「待定」。
    const id = side === 1 ? match.side1Id : match.side2Id;
    if (!id && isByeMatch(match)) return '轮空';
    return this.sideName(id, registrationMap);
  }

  private matchWinnerLabel(
    match: ExportMatch,
    registrationMap: Map<string, ExportRegistration>,
  ) {
    if (!match.winnerSide) return '未产生';
    return this.matchSideLabel(
      match,
      match.winnerSide === 1 ? 1 : 2,
      registrationMap,
    );
  }

  /**
   * 导出可回导的名单模板：
   * - 学生组 9 列，和学生导入模板一致；
   * - 第三方 6 列，和第三方导入模板一致；
   * - 双打按两行导出，并合并「单位」列，导入时可直接按合并单元格配对。
   */
  private async buildRosterTemplate(
    tournament: ExportTournament,
    kind: 'roster-student' | 'roster-social',
  ) {
    const isStudent = kind === 'roster-student';
    const entrantType = isStudent ? 'SCHOOL' : 'SOCIAL';
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet(isStudent ? '学生组' : '第三方');
    const headers = isStudent
      ? ['序号', '姓名', '性别', '学号', '学院', '年级专业', '联系方式（电话号码）', '单位（学校/名字）', '项目']
      : ['序号', '姓名', '性别', '联系方式（电话号码）', '单位（学校/名字）', '项目'];
    sheet.addRow(headers);
    const headerRow = sheet.getRow(1);
    headerRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    headerRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF2563EB' } };
    headerRow.alignment = { vertical: 'middle', horizontal: 'center' };

    let seq = 0;
    for (const event of tournament.events) {
      if ((event.entrantType ?? 'SCHOOL') !== entrantType) continue;
      const project = EVENT_TYPE_LABELS[event.type] ?? event.type;
      for (const registration of event.registrations) {
        const primary = registration.player1;
        const unit = registration.competitionRegistration?.school?.trim()
          || primary.affiliation
          || '';
        const college = registration.college?.trim()
          || registration.className?.trim()
          || '';
        seq += 1;
        const firstRow = sheet.rowCount + 1;
        if (isStudent) {
          sheet.addRow([
            seq,
            primary.name,
            GENDER_LABELS[primary.gender] ?? primary.gender,
            registration.studentId ?? '',
            college,
            registration.majorGrade ?? '',
            primary.contact ?? '',
            unit,
            project,
          ]);
        } else {
          sheet.addRow([
            seq,
            primary.name,
            GENDER_LABELS[primary.gender] ?? primary.gender,
            primary.contact ?? '',
            unit,
            project,
          ]);
        }

        if (!registration.player2) continue;
        seq += 1;
        const partner = registration.player2;
        const partnerUnit = registration.partnerSchool?.trim() || partner.affiliation || unit;
        const partnerCollege = registration.partnerCollege?.trim()
          || registration.partnerClassName?.trim()
          || college;
        const partnerContact = registration.partnerPhone?.trim() || partner.contact || '';
        if (isStudent) {
          sheet.addRow([
            seq,
            partner.name,
            GENDER_LABELS[partner.gender] ?? partner.gender,
            registration.partnerStudentId?.trim() || this.partnerStudentId(registration),
            partnerCollege,
            registration.partnerMajorGrade ?? '',
            partnerContact,
            partnerUnit,
            project,
          ]);
        } else {
          sheet.addRow([
            seq,
            partner.name,
            GENDER_LABELS[partner.gender] ?? partner.gender,
            partnerContact,
            partnerUnit,
            project,
          ]);
        }
        // 导入器按「单位」列的合并区域配对双打；这里与官方模板保持一致。
        const unitColumn = isStudent ? 8 : 5;
        sheet.mergeCells(firstRow, unitColumn, sheet.rowCount, unitColumn);
      }
    }

    sheet.columns.forEach((column, index) => {
      const width = isStudent
        ? [8, 14, 8, 16, 20, 18, 20, 22, 16][index]
        : [8, 14, 8, 20, 22, 16][index];
      if (width) column.width = width;
    });

    const buffer = await workbook.xlsx.writeBuffer();
    return {
      filename: this.exportFilename(
        tournament.name,
        isStudent ? '学生组回导模板' : '第三方回导模板',
        'xlsx',
      ),
      content: Buffer.from(buffer),
      contentType: XLSX_CONTENT_TYPE,
    };
  }

  private buildWorksheets(tournament: ExportTournament, kind: ExportKind): Worksheet[] {
    if (kind === 'schedule') return [this.scheduleWorksheet(tournament)];
    if (kind === 'registrations') return [this.registrationsWorksheet(tournament)];
    if (kind === 'bracket') return [this.bracketWorksheet(tournament)];
    return [this.resultsWorksheet(tournament), this.standingsWorksheet(tournament)];
  }

  private scheduleWorksheet(tournament: ExportTournament): Worksheet {
    const rows: CellValue[][] = [
      [
        '赛事',
        '项目',
        '轮次',
        '场次',
        '比赛时间',
        '场地',
        '对阵',
        '状态',
        '裁判',
        '预计时长',
      ],
    ];
    const venueMatchNoMap = this.venueSequentialMatchNoMap(tournament);

    for (const event of this.exportEventsWithTeams(tournament)) {
      const registrationMap = this.registrationMap(event.registrations);
      for (const match of event.matches) {
        rows.push([
          tournament.name,
          this.eventMatchLabel(event, match),
          exportRoundLabel(match),
          match.matchNoText ?? this.exportMatchNo(match, venueMatchNoMap),
          this.formatDateTime(match.scheduledAt),
          match.venue?.name ?? '未分配',
          `${this.matchSideLabel(match, 1, registrationMap)} VS ${this.matchSideLabel(match, 2, registrationMap)}`,
          STATUS_LABELS[match.status] ?? match.status,
          match.referee?.username ?? '未分配',
          `${match.durationMinutes} 分钟`,
        ]);
      }
    }

    if (rows.length === 1) rows.push([tournament.name, '', '', '', '', '', '暂无赛程', '', '', '']);
    return { name: '赛程表', rows };
  }

  private resultsWorksheet(tournament: ExportTournament): Worksheet {
    const rows: CellValue[][] = [
      ['赛事', '项目', '轮次', '场次', '对阵', '局分', '团体比分', '胜方', '状态', '场地', '更新时间'],
    ];

    for (const event of this.exportEventsWithTeams(tournament)) {
      const registrationMap = this.registrationMap(event.registrations);
      for (const match of event.matches) {
        rows.push([
          tournament.name,
          this.eventMatchLabel(event, match),
          exportRoundLabel(match),
          match.matchNoText ?? match.matchNo,
          `${this.matchSideLabel(match, 1, registrationMap)} VS ${this.matchSideLabel(match, 2, registrationMap)}`,
          this.gamesText(match.games),
          match.scoreText ?? '',
          this.matchWinnerLabel(match, registrationMap),
          STATUS_LABELS[match.status] ?? match.status,
          match.venue?.name ?? '未分配',
          this.formatDateTime(match.updatedAt),
        ]);
      }
    }

    if (rows.length === 1) rows.push([tournament.name, '', '', '', '暂无成绩', '', '', '', '', '', '']);
    return { name: '成绩明细', rows };
  }

  private standingsWorksheet(tournament: ExportTournament): Worksheet {
    // 有混编时多一列「原项目」：混编排名里每个人来自哪个组别、哪个项目。
    const showOrigin = hasEventMix(tournament);
    const rows: CellValue[][] = [
      ['赛事', '项目', '名次', '参赛方', '院系/班级', '场次', '胜场', '负场', '小分差', ...(showOrigin ? ['原项目'] : [])],
    ];

    for (const event of tournament.events) {
      const origins = new Map(event.registrations.map((registration) => [registration.id, registration.mixOrigin ?? '']));
      const rankingLimit = event.rankingLimit ?? 8;
      for (const row of this.eventStandings(event)) {
        // 成绩册只列前 1-8 名；没设上限的项目保持原样。
        if (rankingLimit != null && (row.rank == null || row.rank > rankingLimit)) continue;
        rows.push([
          tournament.name,
          eventExportLabel(event),
          row.rank ?? '未设置',
          row.name,
          row.affiliation,
          row.played,
          row.wins,
          row.losses,
          row.gameDiff,
          ...(showOrigin ? [origins.get(row.id) ?? ''] : []),
        ]);
      }
    }

    for (const competition of tournament.teamCompetitions ?? []) {
      for (const row of teamStandings(competition)) {
        rows.push([tournament.name, teamCompetitionLabel(competition.name, entrantExportLabel(competition.entrantType)), row.rank ?? '未设置', row.name, row.affiliation, row.played, row.wins, row.losses, row.gameDiff]);
      }
    }
    if (rows.length === 1) rows.push([tournament.name, '', '', '暂无名次', '', '', '', '', '']);
    return { name: '名次汇总', rows };
  }

  private registrationsWorksheet(tournament: ExportTournament): Worksheet {
    // 身份证号、邮箱列按报名字段加：只要有一个组别收集（必填或选填）就加在最后；
    // 每行按自己组别的设置，不收集的留空。
    const fieldsByEvent = new Map(tournament.events.map((event) => [event, this.exportGroupFields(event)]));
    const withIdentity = [...fieldsByEvent.values()].some((fields) => fields.identityNumber !== 'hidden');
    const withEmail = [...fieldsByEvent.values()].some((fields) => fields.email !== 'hidden');
    const rows: CellValue[][] = [
      [
        '赛事',
        '项目',
        '参赛方',
        '学校',
        '选手1',
        '学号1',
        '性别1',
        '院系/班级1',
        '联系方式1',
        '选手2',
        '学号2',
        '性别2',
        '院系/班级2',
        '联系方式2',
        '种子',
        '种子序',
        '分组',
        '报名时间',
        // 前 18 列保持原格式，年龄和衣服尺寸追加在最后。
        '年龄1',
        '衣服尺寸1',
        '年龄2',
        '衣服尺寸2',
        // 原来的 22 列不动，身份证号、邮箱再往后加。
        ...(withIdentity ? ['身份证号1', '出生日期1', '身份证号2', '出生日期2'] : []),
        ...(withEmail ? ['邮箱1'] : []),
      ],
    ];

    for (const event of tournament.events) {
      const fields = fieldsByEvent.get(event) ?? this.exportGroupFields(event);
      for (const registration of this.byGroupCode(event.registrations)) {
        const school =
          registration.competitionRegistration?.school ??
          registration.player1.affiliation ??
          registration.className ??
          '';
        rows.push([
          tournament.name,
          eventExportLabel(event),
          this.registrationName(registration),
          school,
          registration.player1.name,
          registration.studentId ?? '',
          GENDER_LABELS[registration.player1.gender] ?? registration.player1.gender,
          this.registrationClassText(registration),
          registration.player1.contact ?? '',
          registration.player2?.name ?? '',
          registration.player2 ? this.partnerStudentId(registration) : '',
          registration.player2 ? (GENDER_LABELS[registration.player2.gender] ?? registration.player2.gender) : '',
          registration.player2 ? this.partnerClassText(registration) : '',
          registration.player2?.contact ?? '',
          registration.isSeed ? '是' : '否',
          registration.seedRank ?? '',
          this.groupCell(registration.groupName),
          this.formatDateTime(registration.createdAt),
          registration.competitionRegistration?.age ?? '',
          registration.competitionRegistration?.shirtSize ?? '',
          registration.player2 ? this.partnerItem(registration)?.partnerAge ?? '' : '',
          registration.player2 ? this.partnerItem(registration)?.partnerShirtSize ?? '' : '',
          ...(withIdentity ? this.identityCells(registration, fields) : []),
          ...(withEmail ? [fields.email === 'hidden' ? '' : this.registrationEmail(registration)] : []),
        ]);
      }
    }

    for (const competition of tournament.teamCompetitions ?? []) {
      const groupByTeam = new Map<string, string>();
      for (const group of competition.groups ?? []) {
        for (const member of group.teams ?? []) {
          groupByTeam.set(member.teamId, group.groupName);
        }
      }
      for (const team of competition.teams) {
        rows.push([
          tournament.name,
          teamCompetitionLabel(competition.name, entrantExportLabel(competition.entrantType)),
          team.name,
          team.affiliation,
          team.name,
          '',
          '',
          team.affiliation,
          '',
          '',
          '',
          '',
          '',
          '',
          '否',
          '',
          groupByTeam.get(team.id) ?? '',
          '',
        ]);
      }
    }

    if (rows.length === 1) {
      rows.push([tournament.name, '', '暂无报名', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '']);
    }
    return { name: '报名表', rows };
  }

  private bracketWorksheet(tournament: ExportTournament): Worksheet {
    const rows: CellValue[][] = [
      ['赛事', '场地', '场次', '比赛时间', '项目', '组别', '轮次', '对阵', '状态'],
    ];
    const venueMatchNoMap = this.venueSequentialMatchNoMap(tournament);
    const matchRows = this.exportEventsWithTeams(tournament)
      .flatMap((event) => {
        const registrationMap = this.registrationMap(event.registrations);
        return event.matches.map((match) => ({ event, match, registrationMap }));
      })
      .sort((a, b) =>
        this.bracketExportSort(a.match, b.match) ||
        this.eventExportLabel(a.event).localeCompare(
          this.eventExportLabel(b.event),
          'zh-CN',
        ),
      );

    for (const { event, match, registrationMap } of matchRows) {
      rows.push([
        tournament.name,
        match.venue?.name ?? '未分配',
        match.matchNoText ?? this.exportMatchNo(match, venueMatchNoMap),
        this.formatDateTime(match.scheduledAt),
        this.eventMatchLabel(event, match),
        this.matchGroupLabel(match),
        exportRoundLabel(match),
        `${this.matchSideLabel(match, 1, registrationMap)} VS ${this.matchSideLabel(match, 2, registrationMap)}`,
        STATUS_LABELS[match.status] ?? match.status,
      ]);
    }

    if (rows.length === 1) rows.push([tournament.name, '', '', '', '', '', '', '暂无对阵', '']);
    return { name: '对阵表', rows };
  }

  // 组内循环赛 roundNo=0，round 即组别代码(A/B/…)；淘汰赛/排位赛 roundNo≥1，无固定组别。
  private matchGroupLabel(match: ExportMatch): string {
    if (match.roundNo === 0 && match.round != null && match.round !== '') {
      return `${match.round} 组`;
    }
    return '';
  }

  private venueSequentialMatchNoMap(tournament: ExportTournament) {
    const matches = tournament.events
      .flatMap((event) => event.matches)
      .filter((match) => this.venueSequenceKey(match));
    const sortedMatches = [...matches].sort((a, b) => {
      const venueCompare = this.venueSequenceKey(a)!.localeCompare(this.venueSequenceKey(b)!, 'zh-CN');
      if (venueCompare !== 0) return venueCompare;
      return this.matchSortValue(a) - this.matchSortValue(b)
        || (a.roundNo ?? 0) - (b.roundNo ?? 0)
        || (a.matchNo ?? 0) - (b.matchNo ?? 0)
        || a.id.localeCompare(b.id);
    });
    const counters = new Map<string, number>();
    const result = new Map<string, number>();
    for (const match of sortedMatches) {
      const key = this.venueSequenceKey(match);
      if (!key) continue;
      const next = (counters.get(key) ?? 0) + 1;
      counters.set(key, next);
      result.set(match.id, next);
    }
    return result;
  }

  private bracketExportSort(a: ExportMatch, b: ExportMatch) {
    const assignedCompare = Number(!a.venueId) - Number(!b.venueId);
    if (assignedCompare !== 0) return assignedCompare;
    return (a.venue?.sortOrder ?? Number.MAX_SAFE_INTEGER) - (b.venue?.sortOrder ?? Number.MAX_SAFE_INTEGER)
      || (a.venue?.name ?? '').localeCompare(b.venue?.name ?? '', 'zh-CN')
      || this.matchSortValue(a) - this.matchSortValue(b)
      || (a.roundNo ?? 0) - (b.roundNo ?? 0)
      || (a.matchNo ?? 0) - (b.matchNo ?? 0)
      || a.id.localeCompare(b.id);
  }

  private exportMatchNo(match: ExportMatch, venueMatchNoMap: Map<string, number>) {
    return venueMatchNoMap.get(match.id) ?? match.matchNo ?? '';
  }

  private venueSequenceKey(match: ExportMatch) {
    return match.venueId || match.venue?.name || '';
  }

  private matchSortValue(match: ExportMatch) {
    return match.scheduledAt?.getTime() ?? Number.MAX_SAFE_INTEGER;
  }

  private exportLabel(kind: ExportKind) {
    if (kind === 'schedule') return '赛程表';
    if (kind === 'results') return '成绩册';
    if (kind === 'bracket') return '对阵表';
    if (kind === 'orderbook') return '秩序册';
    if (kind === 'roster-student') return '学生组回导模板';
    if (kind === 'roster-social') return '第三方回导模板';
    return '报名表';
  }

  private exportFilename(tournamentName: string, label: string, ext: 'xls' | 'xlsx' | 'png') {
    const safeName = this.sanitizeFilenamePart(tournamentName) || '赛事';
    return `${safeName}-${this.formatFileDate(new Date())}-${label}.${ext}`;
  }

  private formatFileDate(value: Date | string) {
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return 'unknown-date';
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}${month}${day}`;
  }

  private sanitizeFilenamePart(value: string) {
    return value.trim().replace(/[\\/:*?"<>|]/g, '-').replace(/\s+/g, ' ');
  }

  private registrationMap(registrations: ExportRegistration[]) {
    return new Map(registrations.map((registration) => [registration.id, registration]));
  }

  private sideName(
    id: string | null,
    registrationMap: Map<string, ExportRegistration>,
    withTeam = false,
  ) {
    if (!id) return '待定';
    const registration = registrationMap.get(id);
    if (!registration) return '待定';
    return withTeam
      ? this.teamRegistrationName(registration)
      : this.registrationName(registration);
  }

  private registrationName(registration: ExportRegistration) {
    return registration.player2
      ? `${registration.player1.name} / ${registration.player2.name}`
      : registration.player1.name;
  }

  // 对阵表用：有队伍名称时显示「队伍名称（队员名）」，否则仅队员名。
  private teamRegistrationName(registration: ExportRegistration) {
    const players = this.registrationName(registration);
    const team = registration.teamName?.trim();
    return team ? `${team}（${players}）` : players;
  }

  /**
   * 报名表按小组顺序列：数据库按字符串排，数字编号会排成 1、10、11…2，字母超过 26 组时 AA 会排到 B 前面。
   * 没分组的排最前（与原来数据库排序一致），同组内保持原顺序（种子在前、先报名在前）。
   */
  private byGroupCode(registrations: ExportRegistration[]) {
    const key = (value: string | null) => (value?.trim() ? groupCodeSortValue(value) : -1);
    return [...registrations].sort((a, b) => key(a.groupName) - key(b.groupName));
  }

  /** 报名表「分组」列：字母编号照旧写 A；数字编号写「1组」，免得被看成序号。 */
  private groupCell(groupName: string | null) {
    if (!groupName) return '';
    return isNumericGroupCode(groupName) ? `${groupName.trim()}组` : groupName;
  }

  /** 与报名时 groupFields(group.fieldRules, 学生组, 没有组别) 一致；配置损坏时按默认值。 */
  private exportGroupFields(event: ExportEvent): GroupFields {
    const school = event.entrantType === 'SCHOOL';
    try {
      return groupFields(event.group?.fieldRules, school, !event.group);
    } catch {
      return groupFields(null, school, !event.group);
    }
  }

  /**
   * 身份证号1、出生日期1、身份证号2、出生日期2。能解密就是完整号码；
   * 2026-11-19 之前的报名库里只有打码号码，照样导出打码号码。
   */
  private identityCells(registration: ExportRegistration, fields: GroupFields): CellValue[] {
    if (fields.identityNumber === 'hidden') return ['', '', '', ''];
    const own = identityForExport(registration.identityData ?? registration.competitionRegistration?.identityData);
    const partner = registration.player2
      ? identityForExport(registration.partnerIdentityData ?? this.partnerItem(registration)?.partnerIdentityData)
      : null;
    return [own?.number ?? '', own?.birthDate ?? '', partner?.number ?? '', partner?.birthDate ?? ''];
  }

  /** 邮箱：登录报名用账号邮箱，游客报名用填写的邮箱（与后台选手列表一致）。 */
  private registrationEmail(registration: ExportRegistration) {
    const application = registration.competitionRegistration;
    return application?.user?.email ?? application?.guestEmail ?? '';
  }

  private partnerItem(registration: ExportRegistration) {
    return registration.competitionRegistration?.eventItems.find((item) => item.eventId === registration.eventId);
  }

  private partnerStudentId(registration: ExportRegistration) {
    return (
      registration.competitionRegistration?.eventItems.find((item) => item.eventId === registration.eventId)
        ?.partnerStudentId
      ?? registration.partnerStudentId
      ?? ''
    );
  }

  /** 沿用旧报名表的「院系/班级1」列：学校组把学院+年级专业拼进去，第三方留空。 */
  private registrationClassText(registration: ExportRegistration) {
    const combined = [registration.college, registration.majorGrade].filter(Boolean).join(' ');
    return combined || registration.className || '';
  }

  private partnerClassText(registration: ExportRegistration) {
    const combined = [registration.partnerCollege, registration.partnerMajorGrade].filter(Boolean).join(' ');
    return combined || registration.partnerClassName || '';
  }

  private gamesText(games: ExportMatch['games']) {
    if (!games.length) return '-';
    return games.map((game) => `${game.side1Score}:${game.side2Score}`).join(' / ');
  }

  private eventStandings(event: ExportEvent) {
    const rows: StandingRow[] = event.registrations.map((registration) => ({
      id: registration.id,
      name: this.registrationName(registration),
      affiliation: registration.player2
        ? `${registration.player1.affiliation} / ${registration.player2.affiliation}`
        : registration.player1.affiliation,
      played: 0,
      wins: 0,
      losses: 0,
      gameDiff: 0,
    }));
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
      for (const game of match.games) {
        side1.gameDiff += game.side1Score - game.side2Score;
        side2.gameDiff += game.side2Score - game.side1Score;
      }
    }

    if (event.secondStage?.rankingLimit != null) {
      const limit = secondStageRankingLimit(event.secondStage);
      const ranks = new Map(event.secondStage.rankings.map((entry) => [entry.entrantId, entry.rank]));
      return applyFinalRankings(
        rows.map((row) => ({ ...row, rank: ranks.get(row.id) ?? null })),
        event.registrations,
      ).filter((row) => row.rank != null && row.rank <= limit)
        .sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity));
    }

    // 淘汰赛名次优先：按决赛/季军赛/各轮负者折算，而不是按胜场数排
    //（小组赛全胜、淘汰赛首轮出局的人不该排在冠军前面）。
    if (!event.registrations.some((registration) => registration.finalRank != null)) {
      // 没有最后名次时才回退到淘汰赛推算；有 finalRank 时一律以最后名次为准。
      const placements = knockoutPlacements(event.matches);
      if (placements.decided) {
        const byId = new Map(rows.map((row) => [row.id, row]));
        const ordered: Array<StandingRow & { rank: number | null }> = [];
        for (const item of placements.rows) {
          const row = item.entrantId ? byId.get(item.entrantId) : null;
          if (!row) continue;
          byId.delete(row.id);
          ordered.push({ ...row, rank: item.rank });
        }
        for (const row of byId.values()) ordered.push({ ...row, rank: null });
        return ordered;
      }
    }

    return applyFinalRankings(rows
      .sort((a, b) => b.wins - a.wins || b.gameDiff - a.gameDiff || a.losses - b.losses)
      .map((row, index) => ({ rank: index + 1, ...row })), event.registrations);
  }

  private formatDateTime(value?: Date | string | null) {
    if (!value) return '未安排';
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    const parts = new Map(exportDateTimeFormatter.formatToParts(date).map((part) => [part.type, part.value]));
    const year = parts.get('year') ?? String(date.getUTCFullYear());
    const month = parts.get('month') ?? String(date.getUTCMonth() + 1).padStart(2, '0');
    const day = parts.get('day') ?? String(date.getUTCDate()).padStart(2, '0');
    const hour = String(Number(parts.get('hour') ?? date.getUTCHours()) % 24).padStart(2, '0');
    const minute = parts.get('minute') ?? String(date.getUTCMinutes()).padStart(2, '0');
    return `${year}-${month}-${day} ${hour}:${minute}`;
  }

  private isExportKind(kind: string): kind is ExportKind {
    return (EXPORT_KINDS as string[]).includes(kind);
  }

  private toWorkbookXml(worksheets: Worksheet[]) {
    return `<?xml version="1.0" encoding="UTF-8"?>
<?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet"
  xmlns:o="urn:schemas-microsoft-com:office:office"
  xmlns:x="urn:schemas-microsoft-com:office:excel"
  xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet"
  xmlns:html="http://www.w3.org/TR/REC-html40">
  <Styles>
    <Style ss:ID="Header">
      <Font ss:Bold="1" ss:Color="#FFFFFF"/>
      <Interior ss:Color="#2563EB" ss:Pattern="Solid"/>
      <Alignment ss:Horizontal="Center"/>
    </Style>
  </Styles>
${worksheets.map((worksheet) => this.toWorksheetXml(worksheet)).join('\n')}
</Workbook>`;
  }

  private toWorksheetXml(worksheet: Worksheet) {
    return `  <Worksheet ss:Name="${this.escapeXml(worksheet.name).slice(0, 31)}">
    <Table>
${worksheet.rows.map((row, index) => this.toRowXml(row, index === 0)).join('\n')}
    </Table>
  </Worksheet>`;
  }

  private toRowXml(row: CellValue[], isHeader: boolean) {
    return `      <Row>
${row.map((cell) => this.toCellXml(cell, isHeader)).join('\n')}
      </Row>`;
  }

  private toCellXml(value: CellValue, isHeader: boolean) {
    const type = typeof value === 'number' ? 'Number' : 'String';
    const text = value === null || value === undefined ? '' : String(value);
    const style = isHeader ? ' ss:StyleID="Header"' : '';
    return `        <Cell${style}><Data ss:Type="${type}">${this.escapeXml(text)}</Data></Cell>`;
  }

  private escapeXml(value: string) {
    return value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }
}
