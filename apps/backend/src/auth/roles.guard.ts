import { Injectable, CanActivate, ExecutionContext, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Role } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AuthActor } from './admin-scope';
import { assertCanManagePhotoTarget, hasPermission, requiredPermissions } from './permissions';

export const ROLES_KEY = 'roles';

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private reflector: Reflector, private prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const user = req.user as AuthActor | undefined;
    if (!user) return false;
    if (user.role === Role.ROOT) return true;
    // A ROOT-only action remains a role boundary even when its controller
    // otherwise grants access through feature permissions.
    const actionRoles = this.reflector.get<Role[]>(ROLES_KEY, context.getHandler());
    if (actionRoles?.length === 1 && actionRoles[0] === Role.ROOT) return false;
    const controller = context.getClass().name;
    if (controller === 'SchedulingController' && user.role !== Role.ADMIN) return false;
    const action = context.getHandler().name;
    const params = req.params ?? {};
    const features = requiredPermissions(controller, action, params.kind);
    if (features) {
      if (!features.length || !hasPermission(user, ...features)) return false;
    } else {
      const roles = this.reflector.getAllAndOverride<Role[]>(ROLES_KEY, [context.getHandler(), context.getClass()]);
      if (roles && !roles.includes(user.role)) return false;
    }
    // Native workflows retain public access and their own referee grants.
    if (['AuthController', 'PhotosController', 'CompetitionsController'].includes(controller)) return true;
    if (controller === 'ScoringController' && ((features?.length === 1 && features[0] === 'REFEREE') || !hasPermission(user, 'SCORING'))) return true;
    // A manager may officiate another manager's tournament after scanning its referee code.
    // Shared scoring actions must accept the assigned-referee scope as well as ownership.
    if (controller === 'ScoringController' && features?.includes('REFEREE') && features.includes('SCORING') && hasPermission(user, 'REFEREE') && params.id) {
      const assigned = await this.prisma.match.findUnique({
        where: { id: params.id },
        select: {
          refereeId: true, refereeClaimExpiresAt: true, status: true,
          event: { select: { tournamentId: true } },
          teamMatch: { select: { teamCompetition: { select: { tournamentId: true } } } },
        },
      });
      const tournamentId = assigned?.event?.tournamentId ?? assigned?.teamMatch?.teamCompetition.tournamentId;
      if (assigned?.refereeId === user.id && tournamentId) {
        const grant = await this.prisma.refereeTournamentGrant.findUnique({
          where: { tournamentId_userId: { tournamentId, userId: user.id } },
          select: { tournament: { select: { isArchived: true } } },
        });
        const expired = assigned.refereeClaimExpiresAt && assigned.refereeClaimExpiresAt <= new Date()
          && ['PENDING', 'LIVE'].includes(assigned.status);
        if (!expired) {
          const tournament = grant?.tournament ?? await this.prisma.tournament.findUnique({ where: { id: tournamentId }, select: { isArchived: true } });
          if (tournament && !tournament.isArchived) return true;
        }
      }
    }
    if (controller === 'DrawsController' && !hasPermission(user, 'DRAWS')) {
      const event = await this.prisma.event.findUnique({ where: { id: params.eventId }, select: { tournamentId: true } });
      const grant = event && await this.prisma.refereeTournamentGrant.findUnique({ where: { tournamentId_userId: { tournamentId: event.tournamentId, userId: user.id } } });
      if (!grant) throw new ForbiddenException('尚未获得该赛事的裁判授权');
      return true;
    }
    const tournament = async (id: unknown) => {
      const found = typeof id === 'string' && await this.prisma.tournament.findFirst({ where: { id, submittedById: user.id }, select: { id: true } });
      if (!found) throw new NotFoundException('赛事不存在或不属于你');
    };
    const activity = async (id: string) => {
      const found = await this.prisma.photoActivity.findFirst({
        where: { id, submittedById: user.id }, select: { id: true },
      });
      if (!found) throw new NotFoundException('活动图片不存在或不属于你');
    };
    const event = async (id: string) => {
      const item = await this.prisma.event.findUnique({ where: { id }, select: { tournamentId: true } });
      await tournament(item?.tournamentId);
    };
    const match = async (id: string) => {
      const item = await this.prisma.match.findUnique({ where: { id }, include: { event: true, teamMatch: { include: { teamCompetition: true } } } });
      await tournament(item?.event?.tournamentId ?? item?.teamMatch?.teamCompetition.tournamentId);
    };
    // 追分赛接口里的 :competitionId 是 TeamCompetition、:matchId 是 TeamMatch，
    // 不能按赛事 id / 场次 id 解析，否则整组接口一律 404。
    // 追分赛给裁判用：裁判不是赛事创建者，按“已扫码授权”放行，与场地接口一致。
    const chaseTournament = async (tournamentId?: string | null) => {
      if (!tournamentId) throw new NotFoundException('赛事不存在或不属于你');
      const owned = await this.prisma.tournament.findFirst({ where: { id: tournamentId, submittedById: user.id }, select: { id: true } });
      if (owned) return;
      const grant = await this.prisma.refereeTournamentGrant.findUnique({
        where: { tournamentId_userId: { tournamentId, userId: user.id } },
        select: { tournamentId: true },
      });
      if (!grant) throw new NotFoundException('赛事不存在或不属于你');
    };
    const teamCompetitionScope = async (id: string) => {
      const item = await this.prisma.teamCompetition.findUnique({ where: { id }, select: { tournamentId: true } });
      await chaseTournament(item?.tournamentId);
    };
    const chaseMatch = async (id: string) => {
      const item = await this.prisma.teamMatch.findUnique({ where: { id }, select: { teamCompetition: { select: { tournamentId: true } } } });
      await chaseTournament(item?.teamCompetition.tournamentId);
    };
    const venue = async (id: string) => {
      const item = await this.prisma.venue.findUnique({ where: { id }, select: { tournamentId: true } });
      await tournament(item?.tournamentId);
    };
    const team = async (id: string) => {
      const item = await this.prisma.team.findUnique({ where: { id }, include: { teamCompetition: true } });
      await tournament(item?.teamCompetition.tournamentId);
    };
    const registration = async (id: string) => {
      const item = await this.prisma.registration.findUnique({ where: { id }, include: { event: true } });
      await tournament(item?.event.tournamentId);
    };
    const photo = async (id: string) => {
      const item = await this.prisma.photo.findUnique({ where: { id }, select: { tournamentId: true, activityId: true } });
      if (item?.activityId) {
        await activity(item.activityId);
        assertCanManagePhotoTarget(user, 'ACTIVITY', item.activityId);
      } else if (item?.tournamentId) {
        await tournament(item.tournamentId);
        assertCanManagePhotoTarget(user, 'TOURNAMENT', item.tournamentId);
      } else {
        throw new NotFoundException('图片不存在或不属于你');
      }
    };
    const player = async (id: string) => {
      const item = await this.prisma.player.findFirst({ where: { id, ownerId: user.id }, select: { id: true } });
      if (!item) throw new NotFoundException('选手不存在或不属于你');
    };
    // 载荷里的选手引用（出场名单、抽签、编排）只校验存在性：
    // 这些流程由 service 校验“选手属于该队/该赛事”。若仍按 ownerId 校验，
    // 由后台导入或 SQL 初始化出来的选手（ownerId 为空）会让整份名单提交 404。
    const playerExists = async (id: string) => {
      const item = await this.prisma.player.findUnique({ where: { id }, select: { id: true } });
      if (!item) throw new NotFoundException('选手不存在');
    };
    if (params.tournamentId) await tournament(params.tournamentId);
    const chaseController = controller.startsWith('TeamChase');
    if (params.competitionId) await (chaseController ? teamCompetitionScope(params.competitionId) : tournament(params.competitionId));
    if (params.eventId) await (controller === 'AdminEmailController' ? tournament : event)(params.eventId);
    if (params.matchId) await (chaseController ? chaseMatch(params.matchId) : match(params.matchId));
    if (params.teamId) await team(params.teamId);
    if (params.teamMatchId) {
      const item = await this.prisma.teamMatch.findUnique({ where: { id: params.teamMatchId }, include: { teamCompetition: true } });
      await tournament(item?.teamCompetition.tournamentId);
    }
    if (params.registrationId) {
      if (params.competitionId) await registration(params.registrationId);
      else {
        const item = await this.prisma.competitionRegistration.findUnique({ where: { id: params.registrationId }, select: { competitionId: true } });
        await tournament(item?.competitionId);
      }
    }
    if (params.id) {
      if (['TournamentsController', 'AdminCompetitionsController', 'ExportsController'].includes(controller)) await tournament(params.id);
      if (controller === 'AdminCompetitionsController' && action === 'createPhotoAccess') {
        assertCanManagePhotoTarget(user, 'TOURNAMENT', params.id);
      }
      if (controller === 'PlayersController') await player(params.id);
      if (controller === 'EventsController') await event(params.id);
      if (controller === 'ScoringController') await match(params.id);
      // 裁判员对局管理：按场次 id 改时间/比分/结束/重开/解除裁判、看操作记录，场次必须属于自己的赛事。
      if (controller === 'MatchManagementController') await match(params.id);
      if (controller === 'SchedulingController') await (['updateMatchSchedule', 'previewMatchSchedule'].includes(action) ? match : venue)(params.id);
      if (controller === 'TeamCompetitionsController') {
        const item = await this.prisma.teamCompetition.findUnique({ where: { id: params.id }, select: { tournamentId: true } });
        await tournament(item?.tournamentId);
      }
      if (controller === 'AdminPhotosController') {
        if (String(req.route.path).includes('tournaments/')) {
          await tournament(params.id);
          assertCanManagePhotoTarget(user, 'TOURNAMENT', params.id);
        } else {
          await photo(params.id);
        }
      }
      if (controller === 'PhotoActivitiesController' && action !== 'update') {
        await activity(params.id);
        assertCanManagePhotoTarget(user, 'ACTIVITY', params.id);
      }
      if (controller === 'DrawsController') {
        if (String(req.route.path).includes('redraw-requests')) {
          const item = await this.prisma.drawRedrawRequest.findUnique({ where: { id: params.id }, select: { eventItemId: true } });
          if (!item) throw new NotFoundException('重抽申请不存在');
          await event(item.eventItemId);
        } else await registration(params.id);
      }
    }
    // Validate foreign keys even in bulk payloads before any mutation.
    const inspect = async (value: unknown): Promise<void> => {
      if (!value || typeof value !== 'object') return;
      if (Array.isArray(value)) { for (const item of value) await inspect(item); return; }
      for (const [key, id] of Object.entries(value)) {
        if (typeof id === 'string' && id) {
          if (key === 'tournamentId' || key === 'competitionId') await tournament(id);
          if (key === 'eventId') await (controller === 'AdminEmailController' ? tournament : event)(id);
          if (key === 'venueId') await venue(id);
          if (key === 'matchId') await match(id);
          if (key === 'teamId') await team(id);
          if (key === 'registrationId') await registration(id);
          if (['playerId', 'player1Id', 'player2Id'].includes(key)) {
            // 只有“我的选手”自助接口要求选手挂在当前账号名下，其余按赛事/队伍归属校验。
            if (controller === 'PlayersController') await player(id);
            else await playerExists(id);
          }
          if (key === 'refereeId') {
            const referee = await this.prisma.user.findFirst({ where: { id, managerId: user.id }, select: { id: true } });
            if (!referee) throw new NotFoundException('裁判不属于你管理的账号');
          }
        } else if (typeof id === 'object') await inspect(id);
      }
    };
    await inspect(req.query);
    await inspect(req.body);
    if (controller === 'AdminPhotosController' && action === 'deletePhotos' && Array.isArray(req.body?.ids)) {
      for (const id of req.body.ids) await photo(id);
    }
    return true;
  }
}
