import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Role, UserStatus } from '@prisma/client';
import { tournamentScope } from '../auth/admin-scope';
import { hasPermission, type PermissionKey } from '../auth/permissions';
import { PrismaService } from '../prisma/prisma.service';

type Entry = {
  code: string;
  label: string;
  path: string;
  permission?: readonly PermissionKey[];
  event?: true;
  bindEvent?: true;
  root?: true;
  aliases?: readonly string[];
};

const entries: readonly Entry[] = [
  { code: 'OPEN_EVENT_CREATE', label: '手动创建赛事', path: '/nicaiyixiahh/tournaments?create=1', permission: ['TOURNAMENTS'], aliases: ['建赛表单', '创建赛事表单'] },
  { code: 'OPEN_SCHEDULE', label: '排程表', path: '/nicaiyixiahh/court-schedule', permission: ['SCHEDULING'], event: true, aliases: ['场地排程表', '赛程表'] },
  { code: 'OPEN_DRAW_BRACKET', label: '抽签编排', path: '/nicaiyixiahh/draws', permission: ['DRAWS'], event: true },
  { code: 'OPEN_SCHEDULE_EDIT', label: '调整赛程', path: '/nicaiyixiahh/scheduling', permission: ['SCHEDULING'], event: true, aliases: ['场地排程'] },
  { code: 'OPEN_CHECK_IN', label: '赛事签到', path: '/nicaiyixiahh/check-in', permission: ['SCHEDULING', 'SCORING'], event: true, bindEvent: true, aliases: ['签到页', '签到看板'] },
  { code: 'OPEN_MATCH_MANAGEMENT', label: '对局管理', path: '/nicaiyixiahh/match-management', permission: ['MATCH_MANAGEMENT'], aliases: ['裁判员对局管理'] },
  { code: 'OPEN_STATISTICS', label: '赛事统计', path: '/nicaiyixiahh/statistics', permission: ['DASHBOARD'] },
  { code: 'OPEN_EXPORTS', label: '秩序册与数据导出', path: '/nicaiyixiahh/exports', permission: ['ORDERBOOK', 'DATA_EXPORT'], aliases: ['数据导出', '秩序册'] },
  { code: 'OPEN_PHOTO_CENTER', label: '图片中心', path: '/nicaiyixiahh/photo-activities' },
  { code: 'OPEN_PHOTO_MANAGEMENT_REVIEW', label: '图片管理申请审核', path: '/nicaiyixiahh/users/photo-management-requests', root: true },
];

export function isAiNavigationEnabled() {
  return process.env.NODE_ENV !== 'production' && process.env.AI_BILLED_EVENT_ENABLED === 'true';
}

function entryForCommand(command: string) {
  const title = /^(?:请|帮我|请帮我)?(?:打开|进入|前往)\s*(?:(?:今天|今日)的?)?(?:(?:男双|女双|男单|女单|混双)的?)?(.+?)[。！!]?$/u.exec(command.trim())?.[1]?.trim();
  return entries.find(entry => entry.label === title || (title && entry.aliases?.includes(title)));
}

@Injectable()
export class AiNavigationService {
  constructor(private readonly prisma: PrismaService) {}

  private async actor(userId: string) {
    const actor = await this.prisma.user.findUnique({ where: { id: userId },
      select: { id: true, role: true, permissions: true, status: true, mustChangePassword: true } });
    if (!actor || (actor.role !== Role.ADMIN && actor.role !== Role.ROOT) || actor.status !== UserStatus.ACTIVE || actor.mustChangePassword) {
      throw new ForbiddenException('当前账号无权使用后台入口');
    }
    return actor;
  }

  private permitted(actor: Awaited<ReturnType<AiNavigationService['actor']>>, entry: Entry) {
    return (!entry.root || actor.role === Role.ROOT) && (!entry.permission || hasPermission(actor, ...entry.permission));
  }

  private async authorizedEvent(actor: Awaited<ReturnType<AiNavigationService['actor']>>, id: string) {
    return Boolean(await this.prisma.tournament.findFirst({ where: { ...tournamentScope(actor), id, isArchived: false }, select: { id: true } }));
  }

  async list(userId: string, tournamentId?: string) {
    const actor = await this.actor(userId);
    const eventAllowed = tournamentId ? await this.authorizedEvent(actor, tournamentId) : false;
    return entries.filter(entry => this.permitted(actor, entry) && (!entry.event || eventAllowed))
      .map(({ code, label }) => ({ code, label }));
  }

  async resolve(userId: string, selector: { code?: string; command?: string; tournamentId?: string }) {
    const actor = await this.actor(userId);
    const { code, command, tournamentId } = selector;
    const entry = code ? entries.find(item => item.code === code) : command ? entryForCommand(command) : undefined;
    if (!entry) throw new BadRequestException('未找到对应后台入口，请选择快捷入口');
    if (!this.permitted(actor, entry)) throw new ForbiddenException('当前账号无权打开该入口');
    if (entry.event) {
      if (!tournamentId) throw new BadRequestException('请先选择要查询的赛事');
      if (!await this.authorizedEvent(actor, tournamentId)) throw new NotFoundException('赛事不存在或无权访问');
    }
    const href = entry.bindEvent && tournamentId ? `${entry.path}?tournamentId=${encodeURIComponent(tournamentId)}` : entry.path;
    return { code: entry.code, label: entry.label, href };
  }
}
