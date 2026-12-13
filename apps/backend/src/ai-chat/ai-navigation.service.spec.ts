import { Role, UserStatus } from '@prisma/client';
import { AiNavigationService } from './ai-navigation.service';
import type { PrismaService } from '../prisma/prisma.service';

function fixture(role: Role = Role.ADMIN, permissions = ['SCHEDULING', 'DRAWS']) {
  const account = { id: 'operator', role, permissions, status: UserStatus.ACTIVE, mustChangePassword: false };
  const prisma = {
    user: { findUnique: jest.fn(async () => account) },
    tournament: { findFirst: jest.fn(async ({ where }: { where: { id: string; submittedById?: string; isArchived: boolean } }) =>
      where.id === 'owned' && where.isArchived === false && (where.submittedById === account.id || role === Role.ROOT) ? { id: where.id } : null) },
  };
  return { account, prisma, navigation: new AiNavigationService(prisma as unknown as PrismaService) };
}

it('binds authorized check-in links and rejects a foreign or missing tournament', async () => {
  const { navigation } = fixture();
  await expect(navigation.resolve('operator', { code: 'OPEN_CHECK_IN', tournamentId: 'owned' })).resolves.toMatchObject({ href: '/nicaiyixiahh/check-in?tournamentId=owned' });
  await expect(navigation.resolve('operator', { code: 'OPEN_CHECK_IN', tournamentId: 'foreign' })).rejects.toHaveProperty('status', 404);
  await expect(navigation.resolve('operator', { code: 'OPEN_CHECK_IN' })).rejects.toHaveProperty('status', 400);
  expect((await navigation.list('operator', 'foreign')).some(item => item.code === 'OPEN_CHECK_IN')).toBe(false);
});

it('rechecks current permission on click and sends only registered routes', async () => {
  const { navigation, account } = fixture();
  const entry = await navigation.resolve('operator', { command: '打开今天的男双排程表', tournamentId: 'owned' });
  expect(entry).toMatchObject({ code: 'OPEN_SCHEDULE', href: '/nicaiyixiahh/court-schedule' });
  account.permissions = [];
  await expect(navigation.resolve('operator', { code: entry.code, tournamentId: 'owned' })).rejects.toHaveProperty('status', 403);
  await expect(navigation.resolve('operator', { command: '打开 https://example.test' })).rejects.toHaveProperty('status', 400);
});

it('limits photo approval to ROOT and requires creation permission for the manual form', async () => {
  const admin = fixture(Role.ADMIN, ['TOURNAMENT_ADMIN']);
  await expect(admin.navigation.resolve('operator', { code: 'OPEN_EVENT_CREATE' })).rejects.toHaveProperty('status', 403);
  await expect(admin.navigation.resolve('operator', { code: 'OPEN_PHOTO_MANAGEMENT_REVIEW' })).rejects.toHaveProperty('status', 403);
  const root = fixture(Role.ROOT);
  await expect(root.navigation.resolve('operator', { command: '打开建赛表单' })).resolves.toMatchObject({ href: '/nicaiyixiahh/tournaments?create=1' });
  await expect(root.navigation.resolve('operator', { code: 'OPEN_PHOTO_MANAGEMENT_REVIEW' })).resolves.toMatchObject({ href: '/nicaiyixiahh/users/photo-management-requests' });
});
