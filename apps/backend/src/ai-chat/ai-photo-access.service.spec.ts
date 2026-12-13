import { AiPhotoAccessService } from './ai-photo-access.service';
import type { PrismaService } from '../prisma/prisma.service';

function fixture(role: 'ADMIN' | 'ROOT' | 'PLAYER' = 'ADMIN') {
  const tx = {
    user: { findUnique: jest.fn(async () => ({ id: 'admin', role, status: 'ACTIVE', mustChangePassword: false })) },
    tournament: { findFirst: jest.fn(async (): Promise<{ name: string } | null> => ({ name: '校赛' })) },
    photoActivity: { findFirst: jest.fn(async () => ({ title: '校赛' })), findMany: jest.fn(async () => []) },
    photoManagementRequest: { findFirst: jest.fn(async (): Promise<{ status: string; active: boolean | null; createdAt: Date } | null> => null) },
    photo: { count: jest.fn(async () => 17) },
  };
  const prisma = { $transaction: (run: (db: typeof tx) => unknown) => run(tx) };
  return { tx, service: new AiPhotoAccessService(prisma as unknown as PrismaService) };
}

it('checks live grant status on each read and scopes the count to the approved tournament', async () => {
  const { tx, service } = fixture();
  const createdAt = new Date('2030-01-01T01:00:00Z');
  tx.photoManagementRequest.findFirst.mockResolvedValueOnce({ status: 'APPROVED', active: true, createdAt });
  await expect(service.summary('admin', 'TOURNAMENT', 'game-a')).resolves.toMatchObject({
    status: 'APPROVED', photoCount: 17, requestedAt: createdAt, href: '/nicaiyixiahh/competitions/game-a/photos',
  });
  expect(tx.tournament.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'game-a', submittedById: 'admin', isArchived: false } }));
  expect(tx.photoManagementRequest.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { applicantId: 'admin', targetType: 'TOURNAMENT', targetId: 'game-a' } }));
  expect(tx.photo.count).toHaveBeenCalledWith({ where: { tournamentId: 'game-a', deletedAt: null } });
  tx.photoManagementRequest.findFirst.mockResolvedValueOnce({ status: 'REVOKED', active: null, createdAt });
  await expect(service.summary('admin', 'TOURNAMENT', 'game-a')).resolves.toMatchObject({ status: 'REVOKED', photoCount: null, href: null });
  expect(tx.photo.count).toHaveBeenCalledTimes(1);
});

it('keeps activity and tournament grants distinct even for the same ID', async () => {
  const { tx, service } = fixture();
  tx.photoManagementRequest.findFirst.mockResolvedValueOnce({ status: 'PENDING', active: true, createdAt: new Date() });
  await expect(service.summary('admin', 'ACTIVITY', 'game-a')).resolves.toMatchObject({ status: 'PENDING', photoCount: null, href: null });
  expect(tx.photoManagementRequest.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { applicantId: 'admin', targetType: 'ACTIVITY', targetId: 'game-a' } }));
  expect(tx.tournament.findFirst).not.toHaveBeenCalled();
  expect(tx.photo.count).not.toHaveBeenCalled();
  await service.listActivities('admin', '校赛');
  expect(tx.photoActivity.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { submittedById: 'admin', title: { contains: '校赛' } }, take: 30 }));
});

it('returns the photo center only for an owned target without an application', async () => {
  const { tx, service } = fixture();
  await expect(service.summary('admin', 'TOURNAMENT', 'game-a')).resolves.toMatchObject({
    status: 'NOT_REQUESTED', photoCount: null, href: '/nicaiyixiahh/photo-activities',
  });
  tx.tournament.findFirst.mockResolvedValueOnce(null);
  await expect(service.summary('admin', 'TOURNAMENT', 'foreign')).rejects.toHaveProperty('status', 404);
  expect(tx.photoManagementRequest.findFirst).toHaveBeenCalledTimes(1);
});

it('uses existing ROOT privileges and rejects other roles before target lookup', async () => {
  const root = fixture('ROOT');
  await expect(root.service.summary('admin', 'ACTIVITY', 'event-a')).resolves.toMatchObject({
    status: 'APPROVED', photoCount: 17, href: '/nicaiyixiahh/photo-activities/event-a/photos',
  });
  expect(root.tx.photoManagementRequest.findFirst).not.toHaveBeenCalled();
  expect(root.tx.photo.count).toHaveBeenCalledWith({ where: { activityId: 'event-a', deletedAt: null } });
  const player = fixture('PLAYER');
  await expect(player.service.summary('admin', 'ACTIVITY', 'event-a')).rejects.toHaveProperty('status', 403);
  expect(player.tx.photoActivity.findFirst).not.toHaveBeenCalled();
});
