import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { EventType, Prisma, Role } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { PrismaService } from '../prisma/prisma.service';
import type { AuthActor } from '../auth/admin-scope';
import { hasPermission } from '../auth/permissions';
import { CreateTournamentDto } from '../tournaments/dto/tournament.dto';
import { TournamentsService } from '../tournaments/tournaments.service';

const FIELDS = {
  name: '赛事名称', organizer: '主办方', startDate: '比赛开始日期（含年份）', endDate: '比赛结束日期（含年份）',
  registrationStartDate: '报名开始时间', registrationEndDate: '报名截止时间',
  venueNames: '比赛场地', customGroups: '比赛组别与单项', includeTeamCompetition: '是否设团体赛',
} as const;
const OPTIONAL = ['location', 'teamWinThreshold', 'teamEventTypes', 'dailyStartTime', 'dailyEndTime', 'defaultMatchMinutes', 'breakMinutes', 'allowCrossEventRegistration', 'maxRegistrationEvents', 'needsRegistrationReview'];
const DEFAULTS = {
  maxRegistrationEvents: 2, allowCrossEventRegistration: true, needsRegistrationReview: true,
  defaultMatchMinutes: 45, breakMinutes: 10, dailyStartTime: '09:00', dailyEndTime: '18:00',
};
const MISSING = Object.values(FIELDS).join('、');
export const TOURNAMENT_EXTRACTION_PROMPT = `从正式建赛对话的用户消息提取字段，只返回 JSON 对象。未明确提供或有歧义的字段不写，不得凭空补写信息，不解释、不执行操作。字段：${Object.keys(FIELDS).join(', ')}；可选字段：${OPTIONAL.join(', ')}。日期必须有年份，使用北京时间 +08:00 的 ISO 8601；比赛日期按当天 00:00 和 23:59:59.999 表达。customGroups 每项只含 name 和 eventTypes，项目枚举为 ${Object.values(EventType).join(', ')}。团体赛需有 teamWinThreshold 和 teamEventTypes。`;
const DIRECT_CREATE = /^(?:(?:请|帮我|麻烦你|我要|我想|现在|直接)\s*)*(?:新建|创建|建|办)\s*(?:一[场个项次届]\s*)?[^。！？?!\r\n]{0,60}(?:赛事|比赛|杯赛|邀请赛|公开赛|锦标赛)/u;
const CONSULT_OR_QUOTE = /^(?:怎么|怎样|如何|示例|例如|公告|引用|转发|如果|假如)|[?？]|(?:怎么|怎样|如何|示例|举例|样例|演示|不要|别|不必|不创建|不新建|只想了解)/u;
const CANCEL = /^(?:取消(?:建赛|创建)?|停止建赛|不建了|不用建了|不要创建了)[。！!]?$/u;
// Block obvious personal identifiers, credentials, and links before any provider call.
const PRIVATE_TEXT = /https?:\/\/|[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?<!\d)(?:1[3-9]\d{9}|\d{17}[0-9Xx])(?!\d)|(?:密码|密钥|令牌|token|api[_ -]?key)\s*[:：=]|\b(?:Bearer\s+\S+|sk-[a-z\d_-]{12,})/iu;

type Turn = { id: string; text: string };
type Conversation = { revision: number; turns: Turn[] };
type Extract = (turns: string[]) => Promise<unknown>;
type Audit = (turns: string[], dto: CreateTournamentDto) => Promise<boolean>;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function isDirectTournamentRequest(text: string) {
  return DIRECT_CREATE.test(text.trim()) && !CONSULT_OR_QUOTE.test(text.trim());
}

export async function validateTournamentCandidate(value: unknown) {
  if (!isObject(value) || Object.keys(value).some((key) => !Object.hasOwn(FIELDS, key) && !OPTIONAL.includes(key))) {
    throw new BadRequestException('建赛信息包含不受支持的字段，请重新描述赛事');
  }
  if (PRIVATE_TEXT.test(JSON.stringify(value))) throw new BadRequestException('建赛信息包含联系方式、证件、密钥或链接');
  const missing = Object.entries(FIELDS).filter(([key]) => {
    const field = value[key];
    if (key === 'includeTeamCompetition') return typeof field !== 'boolean';
    if (key === 'venueNames' || key === 'customGroups') return !Array.isArray(field) || !field.length;
    return typeof field !== 'string' || !field.trim();
  }).map(([, label]) => label);
  if (missing.length) return { missing } as const;
  const groups = (value.customGroups as unknown[]).map((group) => {
    if (!isObject(group) || Object.keys(group).some((key) => key !== 'name' && key !== 'eventTypes')) {
      throw new BadRequestException('请提供组别名称和比赛项目，不支持通过对话修改组别权限或收费');
    }
    return { name: typeof group.name === 'string' ? group.name.trim() : group.name, eventTypes: group.eventTypes, enabled: true, fieldRules: {}, ageRule: { mode: 'NONE' } };
  });
  const venues = (value.venueNames as unknown[]).map((venue) => typeof venue === 'string' ? venue.trim() : venue);
  if (venues.some((v) => typeof v !== 'string' || !v) || new Set(venues).size !== venues.length) throw new BadRequestException('请填写不重复的比赛场地名称');
  for (const field of ['startDate', 'endDate', 'registrationStartDate', 'registrationEndDate']) {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(String(value[field]))) {
      throw new BadRequestException(`请补充${FIELDS[field as keyof typeof FIELDS]}的完整日期和时间`);
    }
  }
  if (value.includeTeamCompetition === true && (!value.teamWinThreshold || !Array.isArray(value.teamEventTypes) || !value.teamEventTypes.length)) {
    return { missing: ['团体赛的几项几胜及子项'] } as const;
  }
  const team = value.includeTeamCompetition === true;
  const dto = plainToInstance(CreateTournamentDto, {
    ...DEFAULTS, ...value, name: (value.name as string).trim(), organizer: (value.organizer as string).trim(),
    venueNames: venues, customGroups: groups, includeTeamCompetition: team,
    maxRegistrationEvents: value.allowCrossEventRegistration === false ? 1 : value.maxRegistrationEvents ?? DEFAULTS.maxRegistrationEvents,
    schoolEventTypes: team ? value.teamEventTypes : [],
  });
  const errors = await validate(dto, { whitelist: true, forbidNonWhitelisted: true });
  if (errors.length) throw new BadRequestException('赛事字段无效，请核对日期、场地、组别、项目和时长');
  return { dto } as const;
}

@Injectable()
export class AiTournamentDraftService {
  constructor(private readonly prisma: PrismaService, private readonly tournaments: TournamentsService) {}

  private assertCanCreate(actor: AuthActor) {
    if ((actor.role !== Role.ADMIN && actor.role !== Role.ROOT) || !hasPermission(actor, 'TOURNAMENTS')) {
      throw new ForbiddenException('当前账号没有创建赛事权限');
    }
  }

  private async completedResult(tournamentId: string) {
    const tournament = await this.prisma.tournament.findUniqueOrThrow({
      where: { id: tournamentId },
      select: { id: true, name: true, startDate: true, endDate: true, dailyStartTime: true, dailyEndTime: true, approvalStatus: true, isPublished: true },
    });
    return { kind: 'created' as const, tournamentId: tournament.id, name: tournament.name, startDate: tournament.startDate,
      endDate: tournament.endDate, dailyStartTime: tournament.dailyStartTime, dailyEndTime: tournament.dailyEndTime,
      status: tournament.approvalStatus, isPublished: tournament.isPublished,
      reviewUrl: `/nicaiyixiahh/tournaments?edit=${encodeURIComponent(tournament.id)}` };
  }

  async recover(key: string, actor: AuthActor) {
    this.assertCanCreate(actor);
    const draft = await this.prisma.aiTournamentDraft.findFirst({ where: { confirmationKey: key, userId: actor.id } });
    if (!draft) throw new NotFoundException('建赛草稿不存在');
    if (draft.status === 'COMPLETED' && draft.tournamentId) return this.completedResult(draft.tournamentId);
    return { kind: draft.status === 'CANCELLED' ? 'cancelled' as const : 'collecting' as const };
  }

  async advance(key: string, turn: Turn, actor: AuthActor, extract: Extract, audit: Audit, signal: AbortSignal,
    onCreate?: (tx: Prisma.TransactionClient, tournamentId: string) => Promise<void>,
  ) {
    this.assertCanCreate(actor);
    const text = turn.text.trim();
    if (!text || text.length > 2000 || PRIVATE_TEXT.test(text)) throw new BadRequestException('请输入不含联系方式、证件、密钥或链接的建赛信息，每条最多 2000 字');
    const snapshot = await this.prisma.$transaction(async (tx) => {
      // Lock the account before the draft, including first creation of this key.
      await tx.$queryRaw`SELECT id FROM \`User\` WHERE id = ${actor.id} FOR UPDATE`;
      const existing = await tx.aiTournamentDraft.findUnique({ where: { confirmationKey: key } });
      if (existing && existing.userId !== actor.id) throw new NotFoundException('建赛草稿不存在');
      if (existing?.status === 'COMPLETED' || existing?.status === 'CANCELLED') return existing;
      if (!existing && !isDirectTournamentRequest(text)) throw new BadRequestException('请直接说明要创建什么比赛；咨询、引用和示例不会创建赛事');
      if (existing && existing.status !== 'COLLECTING') throw new ConflictException('请重新发起一次建赛对话');
      const saved = existing ? existing.payload as unknown as Conversation : { revision: 0, turns: [] };
      const prior = saved.turns.find((item) => item.id === turn.id);
      if (prior) {
        if (prior.text !== text || saved.turns.at(-1)?.id !== turn.id) throw new ConflictException('请继续最新一轮建赛对话');
        return existing!;
      }
      if (CANCEL.test(text) && existing) return tx.aiTournamentDraft.update({ where: { id: existing.id }, data: { status: 'CANCELLED' } });
      if (saved.turns.length >= 10) throw new BadRequestException('本次建赛对话已达 10 轮，请整理资料后重新发起');
      const payload = { revision: saved.revision + 1, turns: [...saved.turns, { id: turn.id, text }] };
      return existing
        ? tx.aiTournamentDraft.update({ where: { id: existing.id }, data: { payload } })
        : tx.aiTournamentDraft.create({ data: { userId: actor.id, confirmationKey: key, payload, status: 'COLLECTING' } });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
    if (snapshot.status === 'COMPLETED' && snapshot.tournamentId) return this.completedResult(snapshot.tournamentId);
    if (snapshot.status === 'CANCELLED') return { kind: 'cancelled' as const };
    const { turns, revision } = snapshot.payload as unknown as Conversation;
    const answers = turns.map((item) => item.text);
    const candidate = await validateTournamentCandidate(await extract(answers));
    if (!candidate.dto) return { kind: 'missing' as const, fields: candidate.missing.length ? candidate.missing : [MISSING], first: revision === 1 };
    this.tournaments.validateCreateInput(candidate.dto);
    if (!await audit(answers, candidate.dto)) throw new ForbiddenException('建赛审核未通过，未创建赛事。请核对所填信息');
    signal.throwIfAborted();
    const created = await this.tournaments.create(candidate.dto, actor, { id: snapshot.id, revision, signal, ...(onCreate ? { onCreate } : {}) });
    return this.completedResult(created.id);
  }
}
