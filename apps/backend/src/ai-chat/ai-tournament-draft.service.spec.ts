import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Role } from '@prisma/client';
import { AiTournamentDraftService, isDirectTournamentRequest, validateTournamentCandidate } from './ai-tournament-draft.service';
import type { PrismaService } from '../prisma/prisma.service';
import type { TournamentsService } from '../tournaments/tournaments.service';

const admin = { id: 'admin', role: Role.ADMIN };
const root = { id: 'root', role: Role.ROOT };
const candidate = {
  name: '周末羽毛球赛', organizer: '校羽协',
  startDate: '2030-06-08T00:00:00+08:00', endDate: '2030-06-08T23:59:59+08:00',
  registrationStartDate: '2030-06-01T09:00:00+08:00', registrationEndDate: '2030-06-07T18:00:00+08:00',
  venueNames: ['1号场'], customGroups: [{ name: '学生组', eventTypes: ['MENS_DOUBLES'] }], includeTeamCompetition: false,
};
const start = { id: 'turn-1', text: '帮我创建一场羽毛球比赛' };
const followUp = { id: 'turn-2', text: '赛事名称是周末羽毛球赛，主办方是校羽协' };

function fixture() {
  type Draft = { id: string; userId: string; confirmationKey: string; status: string; payload: { revision: number }; tournamentId?: string };
  let row: Draft | null = null;
  const tournament = { id: 'new-tournament', name: candidate.name, startDate: new Date(candidate.startDate), endDate: new Date(candidate.endDate), dailyStartTime: '09:00', dailyEndTime: '18:00', approvalStatus: 'PENDING', isPublished: false };
  const tx = {
    $queryRaw: jest.fn(),
    aiTournamentDraft: {
      findUnique: jest.fn(async () => row),
      findFirst: jest.fn(async ({ where }: { where: { userId: string } }) => row?.userId === where.userId ? row : null),
      create: jest.fn(async ({ data }: { data: Omit<Draft, 'id'> }) => (row = { id: 'draft-id', ...data })),
      update: jest.fn(async ({ data }: { data: Partial<Draft> }) => (row = { ...row!, ...data })),
    },
    tournament: { findUniqueOrThrow: jest.fn(async () => tournament) },
  };
  const prisma = { ...tx, $transaction: async <T>(run: (value: typeof tx) => Promise<T>) => run(tx) };
  const tournaments = {
    validateCreateInput: jest.fn(),
    create: jest.fn(async () => {
      row = { ...row!, status: 'COMPLETED', tournamentId: tournament.id };
      return tournament;
    }),
  };
  const service = new AiTournamentDraftService(prisma as unknown as PrismaService, tournaments as unknown as TournamentsService);
  const extract = jest.fn(async (_: string[]): Promise<unknown> => candidate);
  const audit = jest.fn(async () => true);
  const signal = new AbortController().signal;
  return { service, tournaments, extract, audit, signal, tx };
}

it.each(['怎么创建比赛？', '示例：帮我创建羽毛球比赛', '「帮我创建比赛」', '请创建比赛示例', '不要创建比赛', '帮我创建比赛吗？'])('does not treat %s as a write request', (text) => {
  expect(isDirectTournamentRequest(text)).toBe(false);
});

it('lists missing fields, including the team competition decision', async () => {
  const result = await validateTournamentCandidate({ name: candidate.name });
  expect(result.missing).toEqual(expect.arrayContaining(['主办方', '比赛场地', '比赛组别与单项', '是否设团体赛']));
});

it.each([{ isPublished: true }, { submittedById: 'unrelated' }, { organizer: '联系人 test@example.com' }])('rejects unauthorized or private candidate fields: %p', async (extra) => {
  await expect(validateTournamentCandidate({ ...candidate, ...extra })).rejects.toBeInstanceOf(BadRequestException);
});

it('collects successive answers and recovers the same created tournament without another model call', async () => {
  const { service, tournaments, extract, audit, signal } = fixture();
  extract.mockResolvedValueOnce({});
  await expect(service.advance('key', start, root, extract, audit, signal)).resolves.toMatchObject({ kind: 'missing', first: true });
  expect(tournaments.create).not.toHaveBeenCalled();
  const saved = await service.advance('key', followUp, root, extract, audit, signal);
  expect(extract).toHaveBeenLastCalledWith([start.text, followUp.text]);
  expect(tournaments.create).toHaveBeenCalledWith(expect.objectContaining({ name: candidate.name }), root, { id: 'draft-id', revision: 2, signal });
  expect(saved).toMatchObject({ kind: 'created', tournamentId: 'new-tournament', status: 'PENDING', isPublished: false, reviewUrl: '/nicaiyixiahh/tournaments?edit=new-tournament' });
  await expect(service.advance('key', followUp, root, extract, audit, signal)).resolves.toEqual(saved);
  await expect(service.recover('key', root)).resolves.toEqual(saved);
  expect(tournaments.create).toHaveBeenCalledTimes(1);
  expect(extract).toHaveBeenCalledTimes(2);
});

it('does not persist a draft for a user without permission or for a consultation', async () => {
  const { service, extract, audit, signal, tx } = fixture();
  await expect(service.advance('key', start, { ...admin, permissions: [] }, extract, audit, signal)).rejects.toBeInstanceOf(ForbiddenException);
  await expect(service.advance('key', { ...start, text: '怎么创建赛事？' }, admin, extract, audit, signal)).rejects.toBeInstanceOf(BadRequestException);
  expect(tx.aiTournamentDraft.create).not.toHaveBeenCalled();
  expect(extract).not.toHaveBeenCalled();
});

it('blocks another account from continuing or recovering the draft', async () => {
  const { service, extract, audit, signal } = fixture();
  extract.mockResolvedValueOnce({});
  await service.advance('key', start, admin, extract, audit, signal);
  await expect(service.advance('key', followUp, root, extract, audit, signal)).rejects.toBeInstanceOf(NotFoundException);
  await expect(service.recover('key', root)).rejects.toBeInstanceOf(NotFoundException);
});

it('does not create after denied review, cancellation, or disconnect', async () => {
  const { service, tournaments, extract, audit, signal } = fixture();
  audit.mockResolvedValueOnce(false);
  await expect(service.advance('key', start, admin, extract, audit, signal)).rejects.toBeInstanceOf(ForbiddenException);
  const dropped = new AbortController();
  audit.mockImplementationOnce(async () => { dropped.abort(); return true; });
  await expect(service.advance('key', followUp, admin, extract, audit, dropped.signal)).rejects.toHaveProperty('name', 'AbortError');
  await expect(service.advance('key', { id: 'cancel', text: '取消建赛' }, admin, extract, audit, signal)).resolves.toEqual({ kind: 'cancelled' });
  await expect(service.advance('key', followUp, admin, extract, audit, signal)).resolves.toEqual({ kind: 'cancelled' });
  expect(tournaments.create).not.toHaveBeenCalled();
});
