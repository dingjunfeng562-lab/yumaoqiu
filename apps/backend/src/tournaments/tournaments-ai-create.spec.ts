import { ConflictException, ForbiddenException } from '@nestjs/common';
import { EventType, Role, UserStatus } from '@prisma/client';
import { ensureLegacyGroups, saveRegistrationGroup } from '../registration-groups/registration-groups.service';
import type { PrismaService } from '../prisma/prisma.service';
import type { TeamCompetitionsService } from '../team-competitions/team-competitions.service';
import type { CreateTournamentDto } from './dto/tournament.dto';
import { TournamentsService } from './tournaments.service';

jest.mock('../registration-groups/registration-groups.service', () => ({
  ensureLegacyGroups: jest.fn(), saveRegistrationGroup: jest.fn(), legacyGroupId: jest.fn(),
}));

const actor = { id: 'root', role: Role.ROOT };
const dto: CreateTournamentDto = {
  name: '测试赛事', organizer: '测试主办方', edition: 1,
  startDate: '2035-06-08T00:00:00+08:00', endDate: '2035-06-08T23:59:59+08:00',
  registrationStartDate: '2035-06-01T09:00:00+08:00', registrationEndDate: '2035-06-07T18:00:00+08:00',
  venueNames: ['1号场'], customGroups: [{ name: '测试组', enabled: true, fieldRules: {}, ageRule: { mode: 'NONE' }, eventTypes: [EventType.MENS_SINGLES] }],
  includeTeamCompetition: false, maxRegistrationEvents: 2, allowCrossEventRegistration: true,
  needsRegistrationReview: true, defaultMatchMinutes: 45, breakMinutes: 10,
  dailyStartTime: '09:00', dailyEndTime: '18:00', showOnHome: true,
};

function fixture(options: { role?: Role; revision?: number; status?: string; completed?: boolean } = {}) {
  const id = 'saved-event';
  const tx = {
    $queryRaw: jest.fn(),
    user: { findUnique: jest.fn(async () => ({ role: options.role ?? Role.ROOT, status: UserStatus.ACTIVE, permissions: [], mustChangePassword: false })) },
    aiTournamentDraft: {
      findUnique: jest.fn(async () => ({ userId: actor.id, status: options.completed ? 'COMPLETED' : options.status ?? 'COLLECTING', payload: { revision: options.revision ?? 2 }, tournamentId: options.completed ? id : null })),
      update: jest.fn(),
    },
    tournament: { create: jest.fn(async () => ({ id })), updateMany: jest.fn(), findUniqueOrThrow: jest.fn(async () => ({ id })) },
  };
  const prisma = { $transaction: async <T>(run: (scope: typeof tx) => Promise<T>) => run(tx) };
  const service = new TournamentsService(prisma as unknown as PrismaService, {} as TeamCompetitionsService);
  const internals = service as unknown as Record<string, unknown>;
  for (const fn of ['syncEvents', 'syncVenues', 'syncTeamCompetition']) internals[fn] = jest.fn();
  internals.uniqueRegistrationCode = jest.fn(async () => 'test-code');
  return { service, tx, draft: { id: 'draft', revision: 2, signal: new AbortController().signal } };
}

it('keeps AI creation by ROOT pending, unpublished and off home, and records the result in the same transaction', async () => {
  const { service, tx, draft } = fixture();
  await service.create(dto, actor, draft);
  expect(tx.tournament.create).toHaveBeenCalledWith({ data: expect.objectContaining({
    approvalStatus: 'PENDING', isPublished: false, showOnHome: false, approvedById: null, approvedAt: null, submittedById: actor.id,
  }) });
  expect(tx.tournament.updateMany).not.toHaveBeenCalled();
  expect(ensureLegacyGroups).toHaveBeenCalledWith(tx, { id: 'saved-event' });
  expect(saveRegistrationGroup).toHaveBeenCalledWith(tx, 'saved-event', dto.customGroups![0]);
  expect(tx.aiTournamentDraft.update).toHaveBeenCalledWith({ where: { id: 'draft' }, data: { status: 'COMPLETED', tournamentId: 'saved-event' } });
});

it('leaves manual ROOT creation behavior unchanged', async () => {
  const { service, tx } = fixture();
  await service.create(dto, actor);
  expect(tx.tournament.create).toHaveBeenCalledWith({ data: expect.objectContaining({ approvalStatus: 'APPROVED', isPublished: true, showOnHome: true }) });
  expect(tx.user.findUnique).not.toHaveBeenCalled();
});

it('rechecks permissions inside the AI creation transaction', async () => {
  const { service, tx, draft } = fixture({ role: Role.PLAYER });
  await expect(service.create(dto, actor, draft)).rejects.toBeInstanceOf(ForbiddenException);
  expect(tx.tournament.create).not.toHaveBeenCalled();
});

it.each([{ revision: 3 }, { status: 'CANCELLED' }])('does not write using an obsolete draft: %p', async (state) => {
  const { service, tx, draft } = fixture(state);
  await expect(service.create(dto, actor, draft)).rejects.toBeInstanceOf(ConflictException);
  expect(tx.tournament.create).not.toHaveBeenCalled();
});

it('returns the existing result on replay without creating another tournament', async () => {
  const { service, tx, draft } = fixture({ completed: true });
  await expect(service.create(dto, actor, draft)).resolves.toEqual({ id: 'saved-event' });
  expect(tx.tournament.create).not.toHaveBeenCalled();
});
