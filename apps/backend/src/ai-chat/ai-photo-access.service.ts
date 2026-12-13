import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { PhotoManagementRequestStatus, PhotoManagementTargetType, Prisma, Role, UserStatus } from '@prisma/client';
import { tournamentScope } from '../auth/admin-scope';
import { canManagePhotoTarget } from '../auth/permissions';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class AiPhotoAccessService {
  constructor(private readonly prisma: PrismaService) {}

  private async activeActor(tx: Prisma.TransactionClient, userId: string) {
    const user = await tx.user.findUnique({
      where: { id: userId }, select: { id: true, role: true, status: true, mustChangePassword: true },
    });
    if (!user || user.status !== UserStatus.ACTIVE || user.mustChangePassword || (user.role !== Role.ADMIN && user.role !== Role.ROOT)) {
      throw new ForbiddenException('当前账号无权查询图片管理状态');
    }
    return user;
  }

  async listActivities(userId: string, search: string) {
    return this.prisma.$transaction(async tx => {
      const user = await this.activeActor(tx, userId);
      return tx.photoActivity.findMany({
        where: { ...tournamentScope(user), ...(search ? { title: { contains: search } } : {}) },
        select: { id: true, title: true }, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], take: 30,
      });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }

  async summary(userId: string, targetType: PhotoManagementTargetType, targetId: string) {
    return this.prisma.$transaction(async tx => {
      const user = await this.activeActor(tx, userId);
      const ownerScope = tournamentScope(user);
      const tournament = targetType === 'TOURNAMENT';
      const target = tournament
        ? await tx.tournament.findFirst({ where: { ...ownerScope, id: targetId, isArchived: false }, select: { name: true } })
        : await tx.photoActivity.findFirst({ where: { ...ownerScope, id: targetId }, select: { title: true } });
      if (!target) throw new NotFoundException('目标不存在或无权访问');

      const application = user.role === Role.ADMIN ? await tx.photoManagementRequest.findFirst({
        where: { applicantId: userId, targetType, targetId },
        orderBy: [{ active: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
        select: { status: true, active: true, createdAt: true },
      }) : null;
      const approved = application?.active === true && application.status === PhotoManagementRequestStatus.APPROVED;
      const allowed = canManagePhotoTarget({ ...user, photoManagementRequests: approved ? [{ targetType, targetId }] : [] }, targetType, targetId);
      const status = allowed ? 'APPROVED' : application?.status === 'APPROVED' ? 'UNKNOWN' : application?.status ?? 'NOT_REQUESTED';
      const base = tournament ? '/nicaiyixiahh/competitions' : '/nicaiyixiahh/photo-activities';
      const photoCount = allowed ? await tx.photo.count({ where: { deletedAt: null,
        ...(tournament ? { tournamentId: targetId } : { activityId: targetId }),
      } }) : null;
      return {
        targetId, targetType, title: 'name' in target ? target.name : target.title, status, photoCount,
        requestedAt: application?.createdAt ?? null,
        href: allowed ? `${base}/${encodeURIComponent(targetId)}/photos` : status === 'NOT_REQUESTED' ? '/nicaiyixiahh/photo-activities' : null,
      };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }
}
