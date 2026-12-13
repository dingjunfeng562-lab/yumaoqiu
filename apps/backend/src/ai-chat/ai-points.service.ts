import { BadRequestException, ConflictException, ForbiddenException, HttpException, HttpStatus, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { Prisma, Role, UserStatus } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import type { AuthActor } from '../auth/admin-scope';
import type { ModelCall } from './ai-model-usage';
import { estimateModelCost, MODEL_RATE_PATTERN, type ModelRates } from './ai-model-cost';

export const AI_POINT_FEATURES = ['CHAT', 'EVENT_QUERY', 'PROGRESS', 'SCHEDULING_ADVICE', 'REPORT'] as const;
export type AiPointFeature = typeof AI_POINT_FEATURES[number];
type Balance = { available: number; reserved: number };
type Reservation = { userId: string; messageId: string; fingerprint: string; provider?: string; modelId: string; feature: AiPointFeature; version: string; tournamentId?: string; conversationId?: string; paid?: { projectId: string; available: number } };
const MAX_BALANCE = 1_000_000_000;
const LEASE_MS = 120_000;
const GENERATION_WINDOW_MS = 60_000;
const GENERATION_WINDOW_LIMIT = 6;
const EVENT_GENERATION_WINDOW_LIMIT = 18;
const EVENT_GENERATION_CONCURRENCY = 3;
const DEFAULT_DAILY_GENERATION_LIMIT = 600;
const BEIJING_OFFSET_MS = 8 * 3_600_000;

function dailyGenerationLimit() {
  const configured = process.env.AI_DAILY_GENERATION_LIMIT;
  if (configured === undefined) return DEFAULT_DAILY_GENERATION_LIMIT;
  if (!/^\d{1,9}$/.test(configured)) throw new ServiceUnavailableException('AI 每日用量配置无效');
  return Number(configured);
}
const HISTORY_RETENTION_MS = 30 * 86_400_000;
const historyCutoff = () => new Date(Date.now() - HISTORY_RETENTION_MS);
const eventHistoryScope = {
  feature: { in: ['EVENT_QUERY', 'PROGRESS', 'SCHEDULING_ADVICE', 'REPORT'] }, fingerprint: { startsWith: 'e:' },
} satisfies Prisma.AiPointRequestWhereInput;

@Injectable()
export class AiPointsService {
  constructor(private readonly prisma: PrismaService) {}

  private async lockUser(tx: Prisma.TransactionClient, id: string) {
    await tx.$queryRaw`SELECT id FROM \`User\` WHERE id = ${id} FOR UPDATE`;
    return tx.user.findUnique({ where: { id }, select: { id: true, role: true, status: true, mustChangePassword: true } });
  }

  private async lock(tx: Prisma.TransactionClient, userId: string) {
    const user = await this.lockUser(tx, userId);
    if (!user || user.status !== UserStatus.ACTIVE || user.mustChangePassword) throw new ForbiddenException('当前账号不可使用 AI');
  }

  async assertRoot(actor: AuthActor) {
    const user = await this.prisma.user.findUnique({ where: { id: actor.id }, select: { role: true, status: true, mustChangePassword: true } });
    if (actor.role !== Role.ROOT || user?.role !== Role.ROOT || user.status !== UserStatus.ACTIVE || user.mustChangePassword) throw new ForbiddenException('仅超级管理员可管理 AI 点数');
  }

  private async record(tx: Prisma.TransactionClient, userId: string, before: Balance, after: Balance, entry: { operation: string; points: number; requestId?: string; operatorId?: string; reason?: string; batchId?: string }) {
    await tx.aiPointLedger.create({ data: { userId, ...entry, availableBefore: before.available, availableAfter: after.available, reservedBefore: before.reserved, reservedAfter: after.reserved } });
  }

  async recordModelCall(requestId: string, call: ModelCall) {
    const request = await this.prisma.aiPointRequest.findUniqueOrThrow({ where: { id: requestId }, select: { costRateSnapshot: true } });
    return this.prisma.aiModelCall.create({
      data: { requestId, ...call, estimatedCostCny: estimateModelCost(request.costRateSnapshot, call) }, select: { id: true },
    });
  }

  private costRateSnapshot(rate: { provider: string; inputRate: Prisma.Decimal; cachedRate: Prisma.Decimal | null; outputRate: Prisma.Decimal; version: string }) {
    return { provider: rate.provider, inputRate: rate.inputRate.toFixed(6), cachedRate: rate.cachedRate?.toFixed(6) ?? null,
      outputRate: rate.outputRate.toFixed(6), version: rate.version };
  }

  async modelCostRate(actor: AuthActor, provider: string, modelId: string) {
    await this.assertRoot(actor);
    const rate = await this.prisma.aiModelCostRate.findUnique({ where: { provider_modelId: { provider, modelId } } });
    return { provider, modelId, rate: rate ? this.costRateSnapshot(rate) : null };
  }

  async setModelCostRate(actor: AuthActor, provider: string, modelId: string, rates: ModelRates) {
    await this.assertRoot(actor);
    if (!provider.trim() || provider.length > 64 || !modelId.trim() || modelId.length > 191 ||
      ![rates.inputRate, rates.outputRate].every(value => typeof value === 'string' && MODEL_RATE_PATTERN.test(value)) ||
      (rates.cachedRate !== null && (typeof rates.cachedRate !== 'string' || !MODEL_RATE_PATTERN.test(rates.cachedRate)))) {
      throw new BadRequestException('模型费率无效');
    }
    const data = { inputRate: rates.inputRate, cachedRate: rates.cachedRate, outputRate: rates.outputRate, version: randomUUID(), operatorId: actor.id };
    const rate = await this.prisma.aiModelCostRate.upsert({ where: { provider_modelId: { provider, modelId } }, create: { provider, modelId, ...data }, update: data });
    return { provider, modelId, rate: this.costRateSnapshot(rate) };
  }

  async recentModelCalls(actor: AuthActor) {
    await this.assertRoot(actor);
    const calls = await this.prisma.aiModelCall.findMany({
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 100,
      select: { id: true, createdAt: true, phase: true, outcome: true, durationMs: true,
        inputTokens: true, outputTokens: true, cachedTokens: true, totalTokens: true, estimatedCostCny: true,
        request: { select: { id: true, userId: true, tournamentId: true, modelId: true, feature: true, points: true, status: true } },
      },
    });
    return calls.map(call => ({ ...call, estimatedCostCny: call.estimatedCostCny?.toFixed(12) ?? null }));
  }

  async listPrices(actor: AuthActor, modelId: string) {
    await this.assertRoot(actor);
    return this.prisma.aiFeaturePrice.findMany({ where: { modelId }, orderBy: { feature: 'asc' },
      select: { feature: true, points: true, updatedAt: true } });
  }

  async searchAccounts(actor: AuthActor, search: string) {
    await this.assertRoot(actor);
    const keyword = search.trim();
    if (!keyword || keyword.length > 100) throw new BadRequestException('请输入 1 至 100 字的账号名称');
    return this.prisma.user.findMany({
      where: { OR: [{ username: { contains: keyword } }, { id: keyword }] },
      select: { id: true, username: true, role: true }, orderBy: [{ username: 'asc' }, { id: 'asc' }], take: 30,
    });
  }

  async accountDetails(actor: AuthActor, userId: string) {
    await this.assertRoot(actor);
    return this.prisma.$transaction(async (tx) => {
      const user = await tx.user.findUnique({ where: { id: userId }, select: { id: true, username: true, role: true, status: true } });
      if (!user) throw new NotFoundException('账号不存在');
      const account = await tx.aiPointAccount.findUnique({ where: { userId } });
      const ledger = await tx.aiPointLedger.findMany({ where: { userId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 50 });
      return { user, enabled: account?.enabled ?? false, available: account?.available ?? 0, reserved: account?.reserved ?? 0, ledger };
    });
  }

  async setPrice(actor: AuthActor, modelId: string, feature: AiPointFeature, points: number) {
    await this.assertRoot(actor);
    if (!modelId.trim() || modelId.length > 191 || !AI_POINT_FEATURES.includes(feature) || !Number.isSafeInteger(points) || points < 1 || points > MAX_BALANCE) throw new BadRequestException('模型、功能或固定点数无效');
    const data = { points, version: randomUUID(), operatorId: actor.id };
    return this.prisma.aiFeaturePrice.upsert({ where: { modelId_feature: { modelId, feature } }, create: { modelId, feature, ...data }, update: data });
  }

  async adjust(actor: AuthActor, userId: string, delta: number, enabled: boolean | undefined, reason: string) {
    await this.assertRoot(actor);
    if (!reason.trim() || reason.length > 200 || !Number.isSafeInteger(delta) || Math.abs(delta) > MAX_BALANCE || (!delta && enabled === undefined)) throw new BadRequestException('点数或变更原因无效');
    return this.prisma.$transaction(async (tx) => {
      if (!await this.lockUser(tx, userId)) throw new NotFoundException('账号不存在');
      const current = await tx.aiPointAccount.findUnique({ where: { userId } });
      const before = current ?? { available: 0, reserved: 0 };
      const after = { available: before.available + delta, reserved: before.reserved };
      if (after.available < 0 || after.available + after.reserved > MAX_BALANCE) throw new BadRequestException('仅可扣回可用点数，且余额不能超限');
      const account = await tx.aiPointAccount.upsert({ where: { userId }, create: { userId, ...after, enabled: enabled ?? false }, update: { ...after, ...(enabled !== undefined ? { enabled } : {}) } });
      if (delta) await this.record(tx, userId, before, after, { operation: delta > 0 ? 'GRANT' : 'REVOKE', points: Math.abs(delta), operatorId: actor.id, reason: reason.trim() });
      if (enabled !== undefined && enabled !== (current?.enabled ?? false)) await this.record(tx, userId, after, after, { operation: enabled ? 'ENABLE' : 'DISABLE', points: 0, operatorId: actor.id, reason: reason.trim() });
      return account;
    });
  }

  async grantBatch(actor: AuthActor, input: { batchId: string; userIds: string[]; points: number; reason: string }) {
    await this.assertRoot(actor);
    const { batchId, points } = input;
    const reason = input.reason.trim();
    const userIds = [...new Set(input.userIds)].sort();
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(batchId)
      || userIds.length < 1 || userIds.length > 50 || userIds.length !== input.userIds.length
      || userIds.some(id => !/^[a-z0-9_-]{1,191}$/i.test(id))
      || !Number.isSafeInteger(points) || points < 1 || points > MAX_BALANCE || !reason || reason.length > 200) {
      throw new BadRequestException({ code: 'AI_GRANT_BATCH_INVALID', message: '批次编号、账号、点数或发放原因无效' });
    }
    const fingerprint = createHash('sha256').update(JSON.stringify([userIds, points, reason])).digest('hex');
    const result = { batchId, count: userIds.length, pointsPerAccount: points };
    return this.prisma.$transaction(async tx => {
      const users = new Map<string, Awaited<ReturnType<AiPointsService['lockUser']>>>();
      for (const id of [...new Set([actor.id, ...userIds])].sort()) {
        users.set(id, await this.lockUser(tx, id));
      }
      const operator = users.get(actor.id);
      if (operator?.role !== Role.ROOT || operator.status !== UserStatus.ACTIVE || operator.mustChangePassword) {
        throw new ForbiddenException('仅超级管理员可管理 AI 点数');
      }
      const key = { operatorId: actor.id, batchId };
      const prior = await tx.aiPointGrantBatch.findUnique({ where: { operatorId_batchId: key } });
      if (prior) {
        if (prior.fingerprint !== fingerprint) throw new ConflictException({ code: 'AI_GRANT_BATCH_CONFLICT', message: '该批次编号已用于其他发放内容' });
        return { ...result, replay: true };
      }
      if (userIds.some(id => users.get(id)?.id !== id)) {
        throw new NotFoundException({ code: 'AI_GRANT_BATCH_ACCOUNT_MISSING', message: '所选账号中有账号不存在' });
      }
      await tx.aiPointGrantBatch.create({ data: { ...key, fingerprint } });
      for (const userId of userIds) {
        const account = await tx.aiPointAccount.findUnique({ where: { userId } });
        const before = account ?? { available: 0, reserved: 0 };
        const after = { available: before.available + points, reserved: before.reserved };
        if (after.available + after.reserved > MAX_BALANCE) {
          throw new BadRequestException({ code: 'AI_GRANT_BATCH_BALANCE_LIMIT', message: '所选账号中有账号将超出积分余额上限' });
        }
        await tx.aiPointAccount.upsert({ where: { userId }, create: { userId, ...after, enabled: false }, update: { available: after.available } });
        await this.record(tx, userId, before, after, { operation: 'GRANT', points, operatorId: actor.id, reason, batchId });
      }
      return { ...result, replay: false };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }

  async quote(userId: string, modelId: string, feature: AiPointFeature) {
    return this.prisma.$transaction(async (tx) => {
      await this.lock(tx, userId);
      await this.releaseExpired(tx, userId);
      const account = await tx.aiPointAccount.findUnique({ where: { userId } });
      const price = await tx.aiFeaturePrice.findUnique({ where: { modelId_feature: { modelId, feature } } });
      return { enabled: account?.enabled ?? false, modelId, feature, source: 'GIFT' as const,
        available: account?.available ?? 0, reserved: account?.reserved ?? 0,
        paidAvailable: null, purchaseEnabled: false, quote: price ? { points: price.points, version: price.version } : null };
    });
  }

  history(userId: string) {
    return this.prisma.aiPointLedger.findMany({ where: { userId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 50 });
  }

  async requireConversation(userId: string, id: string, tournamentId?: string, db: PrismaService | Prisma.TransactionClient = this.prisma) {
    const row = await db.aiConversation.findFirst({ where: {
      id, userId, deletedAt: null, mode: tournamentId ? 'EVENT_AGENT' : 'CHAT', tournamentId: tournamentId ?? null,
    } });
    if (!row) throw new NotFoundException('会话不存在或无权访问');
    return row;
  }

  async createConversation(userId: string, tournamentId?: string, authorize?: (tx: Prisma.TransactionClient) => Promise<unknown>) {
    return this.prisma.$transaction(async tx => {
      await this.lock(tx, userId);
      if (tournamentId) {
        if (!authorize) throw new NotFoundException('赛事不存在或无权访问');
        await authorize(tx);
      }
      return tx.aiConversation.create({ data: {
        userId, tournamentId, mode: tournamentId ? 'EVENT_AGENT' : 'CHAT',
      }, select: { id: true, createdAt: true, updatedAt: true } });
    });
  }

  async listConversations(userId: string, tournamentId?: string, before?: string) {
    const where = { userId, deletedAt: null, tournamentId: tournamentId ?? null, mode: tournamentId ? 'EVENT_AGENT' : 'CHAT' };
    const cursor = before ? await this.requireConversation(userId, before, tournamentId) : null;
    const rows = await this.prisma.aiConversation.findMany({
      where: { ...where, ...(cursor ? { OR: [
        { updatedAt: { lt: cursor.updatedAt } }, { updatedAt: cursor.updatedAt, id: { lt: cursor.id } },
      ] } : {}) },
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }], take: 21, select: { id: true, createdAt: true, updatedAt: true },
    });
    return { items: rows.slice(0, 20), next: rows.length > 20 ? rows[19].id : null };
  }

  async deleteConversation(userId: string, id: string) {
    return this.prisma.$transaction(async tx => {
      await this.lock(tx, userId);
      await this.releaseExpired(tx, userId);
      const row = await tx.aiConversation.findFirst({ where: { id, userId, deletedAt: null }, select: { id: true } });
      if (!row) throw new NotFoundException('会话不存在或无权访问');
      const active = await tx.aiPointRequest.count({ where: {
        userId, conversationId: id, status: { in: ['RESERVED', 'PAID_PENDING', 'PAID_REVIEW'] },
      } });
      if (active) throw new ConflictException('该会话有处理中或待核销的请求');
      await tx.aiConversation.update({ where: { id }, data: { deletedAt: new Date() } });
      await tx.aiPointRequest.updateMany({ where: { userId, conversationId: id }, data: { result: Prisma.DbNull } });
    });
  }

  async reserve(input: Reservation, authorizeEvent?: (tx: Prisma.TransactionClient) => Promise<void>) {
    return this.prisma.$transaction(async (tx) => {
      await this.lock(tx, input.userId);
      await this.releaseExpired(tx, input.userId);
      if (input.conversationId) await this.requireConversation(input.userId, input.conversationId, input.tournamentId, tx);
      const account = await tx.aiPointAccount.findUnique({ where: { userId: input.userId } });
      if (!account?.enabled) throw new ForbiddenException('当前账号未开通 AI 点数');
      const prior = await tx.aiPointRequest.findUnique({ where: { userId_messageId: { userId: input.userId, messageId: input.messageId } } });
      if (prior) {
        if (prior.fingerprint !== input.fingerprint || prior.conversationId !== (input.conversationId ?? null)
          || Boolean(prior.paidProjectId) !== Boolean(input.paid)) {
          throw new ConflictException('消息编号已用于不同请求');
        }
        return { request: prior, replay: true } as const;
      }
      const price = await tx.aiFeaturePrice.findUnique({ where: { modelId_feature: { modelId: input.modelId, feature: input.feature } } });
      if (!price || price.points < 1) throw new BadRequestException({ code: 'AI_PRICE_UNAVAILABLE', message: '当前模型功能尚未配置点数' });
      if (price.version !== input.version) throw new ConflictException({ code: 'AI_PRICE_CHANGED', message: '点数报价已更新，请核对后重新发送', points: price.points, version: price.version });
      const { provider, paid, ...requestInput } = input;
      if (paid) {
        if (!paid.projectId || (input.feature !== 'CHAT' && (!input.tournamentId || !input.fingerprint.startsWith('e:')
          || !eventHistoryScope.feature.in.some(feature => feature === input.feature)))) {
          throw new BadRequestException('此功能暂不支持付费点数');
        }
        if (account.available >= price.points) throw new ConflictException('赠送点数足够，请刷新报价');
        if (!Number.isSafeInteger(paid.available) || paid.available < price.points) throw new BadRequestException('付费点数不足');
      } else if (account.available < price.points) {
        throw new BadRequestException({ code: 'AI_POINTS_INSUFFICIENT', message: '赠送点数不足', needed: price.points, available: account.available });
      }
      const activeStatuses = paid ? ['RESERVED', 'PAID_PENDING', 'PAID_REVIEW'] : ['RESERVED'];
      const active = await tx.aiPointRequest.count({ where: { userId: input.userId, status: { in: activeStatuses } } });
      if (active) throw new ConflictException(paid ? '已有 AI 请求在处理或待核销，请先查询原请求' : '已有一轮 AI 请求在处理，请稍后再试');
      const { tournamentId } = requestInput;
      if (tournamentId) {
        // Match settlement's lock order: account first, then tournament.
        const [tournament] = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM Tournament WHERE id = ${tournamentId} AND isArchived = false FOR UPDATE`;
        if (!tournament || !authorizeEvent) throw new NotFoundException('赛事不存在或无权访问');
        await authorizeEvent(tx);
      }
      // Count accepted generations even if they were later cancelled or refunded.
      const now = Date.now();
      if (tournamentId) await this.assertEventCapacity(tx, tournamentId, now);
      const recent = await tx.aiPointRequest.findMany({
        where: { userId: input.userId, createdAt: { gt: new Date(now - GENERATION_WINDOW_MS) } },
        orderBy: { createdAt: 'desc' }, take: GENERATION_WINDOW_LIMIT, select: { createdAt: true },
      });
      if (recent.length === GENERATION_WINDOW_LIMIT) {
        const retryAfterSeconds = Math.max(1, Math.ceil((+recent[recent.length - 1].createdAt + GENERATION_WINDOW_MS - now) / 1000));
        throw new HttpException({ code: 'AI_GENERATION_RATE_LIMIT', message: `AI 请求过于频繁，请 ${retryAfterSeconds} 秒后再试`, retryAfterSeconds }, HttpStatus.TOO_MANY_REQUESTS);
      }
      const rate = provider ? await tx.aiModelCostRate.findUnique({ where: { provider_modelId: { provider, modelId: input.modelId } } }) : null;
      await this.reserveDailyCapacity(tx, now);
      const request = await tx.aiPointRequest.create({ data: {
        ...requestInput, ...(rate ? { costRateSnapshot: this.costRateSnapshot(rate) } : {}),
        paidProjectId: paid?.projectId,
        points: price.points, status: 'RESERVED', createdAt: new Date(now), expiresAt: new Date(now + LEASE_MS),
      } });
      if (input.conversationId) await tx.aiConversation.update({ where: { id: input.conversationId }, data: { updatedAt: new Date(now) } });
      if (!paid) {
        const after = { available: account.available - price.points, reserved: account.reserved + price.points };
        await tx.aiPointAccount.update({ where: { userId: input.userId }, data: after });
        await this.record(tx, input.userId, account, after, { operation: 'RESERVE', points: price.points, requestId: request.id });
      }
      return { request, replay: false } as const;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }

  private async reserveDailyCapacity(tx: Prisma.TransactionClient, now: number) {
    const limit = dailyGenerationLimit();
    const localTime = new Date(now + BEIJING_OFFSET_MS);
    const day = localTime.toISOString().slice(0, 10);
    const retryAfterSeconds = Math.ceil((86_400_000 - (+localTime % 86_400_000)) / 1000);
    const exhausted = () => new HttpException({
      code: 'AI_DAILY_GENERATION_LIMIT', message: '今日全站 AI 用量已达上限，请于北京时间次日零点后再试', retryAfterSeconds,
    }, HttpStatus.TOO_MANY_REQUESTS);
    if (!limit) throw exhausted();
    // The unique day row serializes increments across accounts and tournaments.
    await tx.$executeRaw`INSERT INTO AiDailyGenerationUsage (day, used) VALUES (${day}, 0) ON DUPLICATE KEY UPDATE used = used`;
    const { count } = await tx.aiDailyGenerationUsage.updateMany({
      where: { day, used: { lt: limit } }, data: { used: { increment: 1 } },
    });
    if (!count) throw exhausted();
  }

  private async assertEventCapacity(tx: Prisma.TransactionClient, tournamentId: string, now: number) {
    const active = await tx.aiPointRequest.count({
      where: { tournamentId, status: 'RESERVED', expiresAt: { gt: new Date(now) } },
    });
    if (active >= EVENT_GENERATION_CONCURRENCY) {
      throw new HttpException({ code: 'AI_EVENT_GENERATION_BUSY', message: '该赛事已有 3 条 AI 请求在处理，请稍后再试' }, HttpStatus.TOO_MANY_REQUESTS);
    }
    const recent = await tx.aiPointRequest.findMany({
      where: { tournamentId, createdAt: { gt: new Date(now - GENERATION_WINDOW_MS) } },
      orderBy: { createdAt: 'desc' }, take: EVENT_GENERATION_WINDOW_LIMIT, select: { createdAt: true },
    });
    if (recent.length === EVENT_GENERATION_WINDOW_LIMIT) {
      const retryAfterSeconds = Math.max(1, Math.ceil((+recent[recent.length - 1].createdAt + GENERATION_WINDOW_MS - now) / 1000));
      throw new HttpException({ code: 'AI_EVENT_GENERATION_RATE_LIMIT', message: `该赛事 AI 请求过于频繁，请 ${retryAfterSeconds} 秒后再试`, retryAfterSeconds }, HttpStatus.TOO_MANY_REQUESTS);
    }
  }

  async deleteHistory(userId: string, messageId: string) {
    return this.prisma.$transaction(async (tx) => {
      await this.lock(tx, userId);
      const row = await tx.aiPointRequest.findFirst({
        where: { userId, messageId, status: 'SETTLED', OR: [{ feature: 'CHAT' }, eventHistoryScope] },
        select: { id: true },
      });
      if (!row) throw new NotFoundException('历史记录不存在');
      await tx.aiPointRequest.updateMany({ where: { id: row.id, result: { not: Prisma.DbNull } }, data: { result: Prisma.DbNull } });
    });
  }

  private eventThreadScope(event: { tournamentId: string; tools: readonly string[] }): Prisma.AiPointRequestWhereInput {
    return {
      ...eventHistoryScope,
      AND: [
        { result: { path: '$.kind', equals: 'event-query' } },
        { result: { path: '$.tournamentId', equals: event.tournamentId } },
        { OR: event.tools.map(tool => ({ result: { path: '$.tool', equals: tool } })) },
      ],
    };
  }

  async requestHistory(userId: string, before?: string, event?: { tournamentId: string; tools: readonly string[] }, conversationId?: string) {
    if (conversationId) await this.requireConversation(userId, conversationId, event?.tournamentId);
    const cutoff = historyCutoff();
    await this.prisma.aiPointRequest.updateMany({
      where: { userId, status: 'SETTLED', createdAt: { lt: cutoff }, result: { not: Prisma.DbNull }, OR: [{ feature: 'CHAT' }, eventHistoryScope] },
      data: { result: Prisma.DbNull },
    });
    const where: Prisma.AiPointRequestWhereInput = {
      userId, conversationId: conversationId ?? null, status: 'SETTLED', createdAt: { gte: cutoff }, ...(event ? this.eventThreadScope(event)
        : { feature: 'CHAT', result: { path: '$.kind', equals: 'chat' } }),
    };
    const cursor = before ? await this.prisma.aiPointRequest.findFirst({
      where: { ...where, messageId: before }, select: { id: true },
    }) : null;
    if (before && !cursor) throw new NotFoundException('历史记录不存在');
    const rows = await this.prisma.aiPointRequest.findMany({
      where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 21,
      ...(cursor ? { cursor, skip: 1 } : {}),
      select: { messageId: true, feature: true, points: true, createdAt: true, result: true },
    });
    const page = rows.slice(0, 20);
    return { rows: page, next: rows.length > 20 ? page.at(-1)!.messageId : null };
  }

  async chatHistory(userId: string, before?: string, conversationId?: string) {
    const { rows, next } = await this.requestHistory(userId, before, undefined, conversationId);
    const items = rows.flatMap(({ result, messageId, feature, createdAt, points }) => {
      if (!result || typeof result !== 'object' || Array.isArray(result) || result.kind !== 'chat' || typeof result.text !== 'string') return [];
      return [{ messageId, feature, createdAt, charged: points, preview: result.text.replace(/\s+/gu, ' ').slice(0, 60) }];
    });
    return { items, next };
  }

  async chatThread(userId: string, conversationId?: string) {
    if (conversationId) await this.requireConversation(userId, conversationId);
    const rows = await this.prisma.aiPointRequest.findMany({
      where: {
        userId, conversationId: conversationId ?? null, feature: 'CHAT', status: 'SETTLED', createdAt: { gte: historyCutoff() },
        AND: [{ result: { path: '$.kind', equals: 'chat' } }, { result: { path: '$.question', not: Prisma.AnyNull } }],
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 10,
      select: { messageId: true, result: true },
    });
    return rows.reverse().flatMap(({ messageId, result }) => {
      if (!result || typeof result !== 'object' || Array.isArray(result)
        || typeof result.question !== 'string' || !result.question || typeof result.text !== 'string' || !result.text) return [];
      return [{ messageId, question: result.question, text: result.text }];
    });
  }

  pendingPaidChat(userId: string) {
    return this.prisma.aiPointRequest.findFirst({
      where: { userId, paidProjectId: { not: null }, status: { in: ['PAID_PENDING', 'PAID_REVIEW'] } },
      select: { messageId: true, status: true, conversationId: true, tournamentId: true, feature: true },
    });
  }

  paidChatRequest(userId: string, messageId: string, event = false) {
    return this.prisma.aiPointRequest.findFirst({
      where: { userId, messageId, ...(event ? eventHistoryScope : { feature: 'CHAT' }), paidProjectId: { not: null } },
      select: { id: true, points: true, status: true, fingerprint: true, feature: true, paidProjectId: true, paidAttemptAt: true, createdAt: true, conversationId: true },
    });
  }

  async stagePaidChat(userId: string, id: string, result: Prisma.InputJsonObject,
    authorize?: (tx: Prisma.TransactionClient) => Promise<void>) {
    await this.prisma.$transaction(async tx => {
      await this.lock(tx, userId);
      const account = await tx.aiPointAccount.findUnique({ where: { userId } });
      if (!account?.enabled) throw new ForbiddenException('当前账号未开通 AI 点数');
      if (authorize) await authorize(tx);
      const { count } = await tx.aiPointRequest.updateMany({
        where: { id, userId, ...(authorize ? eventHistoryScope : { feature: 'CHAT' }), paidProjectId: { not: null }, status: 'RESERVED', expiresAt: { gt: new Date() } },
        data: { status: 'PAID_PENDING', result },
      });
      if (!count) throw new ConflictException('本轮已取消或预占过期');
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }

  async claimPaidChatAttempt(userId: string, id: string,
    authorize?: (tx: Prisma.TransactionClient, result: Prisma.JsonValue) => Promise<void>) {
    return this.prisma.$transaction(async tx => {
      await this.lock(tx, userId);
      const account = await tx.aiPointAccount.findUnique({ where: { userId }, select: { enabled: true } });
      if (!account?.enabled) return false;
      const now = new Date();
      const where = { id, userId, ...(authorize ? eventHistoryScope : { feature: 'CHAT' }), status: 'PAID_PENDING',
        paidProjectId: { not: null }, createdAt: { gt: new Date(+now - 48 * 3_600_000) },
        OR: [{ paidAttemptAt: null }, { paidAttemptAt: { lt: new Date(+now - 65_000) } }],
      } satisfies Prisma.AiPointRequestWhereInput;
      if (authorize) {
        const pending = await tx.aiPointRequest.findFirst({ where, select: { result: true } });
        if (!pending) return false;
        await authorize(tx, pending.result);
      }
      const { count } = await tx.aiPointRequest.updateMany({ where, data: { paidAttemptAt: now } });
      return count === 1;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }

  async releaseUnsubmittedPaidEvent(userId: string, messageId: string) {
    // An attempt is recorded before the provider call. Once recorded, the receipt must be reconciled.
    await this.prisma.aiPointRequest.updateMany({
      where: { userId, messageId, ...eventHistoryScope, status: 'PAID_PENDING', paidProjectId: { not: null }, paidAttemptAt: null },
      data: { status: 'RELEASED', result: Prisma.DbNull },
    });
  }

  async pendingPaidDebits(actor: AuthActor, before?: string) {
    await this.assertRoot(actor);
    const where = { paidProjectId: { not: null }, status: { in: ['PAID_PENDING', 'PAID_REVIEW'] } };
    const cursor = before ? await this.prisma.aiPointRequest.findFirst({ where: { id: before, ...where }, select: { id: true } }) : null;
    if (before && !cursor) throw new NotFoundException('对账游标已失效，请刷新列表');
    const rows = await this.prisma.aiPointRequest.findMany({
      where, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: 21,
      ...(cursor ? { cursor, skip: 1 } : {}),
      select: { id: true, userId: true, feature: true, points: true, status: true, createdAt: true, paidAttemptAt: true },
    });
    return { items: rows.slice(0, 20), next: rows.length > 20 ? rows[19].id : null };
  }

  async paidDebitForReview(actor: AuthActor, id: string) {
    await this.assertRoot(actor);
    const row = await this.prisma.aiPointRequest.findFirst({
      where: { id, paidProjectId: { not: null }, paidAttemptAt: { not: null } },
      select: { id: true, userId: true, points: true, status: true, paidProjectId: true, paidReceiptId: true },
    });
    if (!row || !['PAID_PENDING', 'PAID_REVIEW', 'SETTLED'].includes(row.status)) {
      throw new NotFoundException('未找到已提交的付费核销');
    }
    return row;
  }

  async finishPaidChat(userId: string, id: string, status: 'SETTLED' | 'PAID_REVIEW', receiptId?: string, includeReview = false) {
    const where = { id, userId, status: { in: includeReview && status === 'SETTLED' ? ['PAID_PENDING', 'PAID_REVIEW'] : ['PAID_PENDING'] },
      paidProjectId: { not: null } };
    try {
      await this.prisma.aiPointRequest.updateMany({ where, data: { status, ...(receiptId ? { paidReceiptId: receiptId } : {}) } });
    } catch (error) {
      if ((error as { code?: string } | null)?.code !== 'P2002') throw error;
      await this.prisma.aiPointRequest.updateMany({ where, data: { status: 'PAID_REVIEW' } });
    }
  }

  async chatResult(userId: string, messageId: string) {
    return this.prisma.$transaction(async (tx) => {
      await this.lock(tx, userId);
      await this.releaseExpired(tx, userId);
      const row = await tx.aiPointRequest.findFirst({ where: { userId, messageId, feature: 'CHAT' } });
      if (!row || (row.status === 'SETTLED' && (!row.result || row.createdAt < historyCutoff()))) throw new NotFoundException('聊天请求不存在');
      if (row.conversationId) await this.requireConversation(userId, row.conversationId, undefined, tx);
      const result = row.result;
      const text = row.status === 'SETTLED' && result && typeof result === 'object' && !Array.isArray(result)
        && result.kind === 'chat' && typeof result.text === 'string' ? result.text : null;
      const paymentStatus = row.status === 'PAID_PENDING' ? 'PENDING' as const : row.status === 'PAID_REVIEW' ? 'REVIEW' as const : undefined;
      return { messageId, status: paymentStatus ? 'RESERVED' : row.status, charged: row.status === 'SETTLED' ? row.points : 0, text,
        ...(paymentStatus ? { paymentStatus } : {}), ...(row.paidProjectId ? { pointSource: 'PAID' as const } : {}),
      };
    });
  }

  async cancelChat(userId: string, messageId: string) {
    return this.prisma.$transaction(async (tx) => {
      await this.lock(tx, userId);
      const row = await tx.aiPointRequest.findFirst({ where: { userId, messageId, feature: 'CHAT' } });
      if (!row) throw new NotFoundException('聊天请求不存在');
      if (row.status === 'RESERVED') await this.transition(tx, userId, row.id, 'RELEASED', undefined, '用户停止普通聊天');
      return { id: row.id, status: row.status === 'RESERVED' ? 'RELEASED' : row.status };
    });
  }

  async eventThread(userId: string, tournamentId: string, authorize: (tx: Prisma.TransactionClient) => Promise<readonly string[]>, conversationId?: string) {
    return this.prisma.$transaction(async tx => {
      const tools = await authorize(tx);
      if (conversationId) await this.requireConversation(userId, conversationId, tournamentId, tx);
      const rows = await tx.aiPointRequest.findMany({
        where: { userId, conversationId: conversationId ?? null, status: 'SETTLED', createdAt: { gte: historyCutoff() }, ...this.eventThreadScope({ tournamentId, tools }) },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 10,
        select: { messageId: true, feature: true, result: true },
      });
      return rows.reverse().flatMap(({ messageId, feature, result }) => {
        if (!result || typeof result !== 'object' || Array.isArray(result) || typeof result.text !== 'string' || !result.text) return [];
        return [{ messageId, status: 'SETTLED' as const, text: result.text,
          question: typeof result.question === 'string' ? result.question : null,
          ...this.eventAttachment(feature, result),
        }];
      });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }

  private eventAttachment(feature: string, result: Prisma.JsonValue) {
    if (!result || typeof result !== 'object' || Array.isArray(result)) return {};
    if (feature === 'PROGRESS' && result.tool === 'progress') {
      const summary = result.progressSummary;
      if (!summary || typeof summary !== 'object' || Array.isArray(summary)) return {};
      const { snapshotAt, pending, live, completed, overdue, completionRate } = summary;
      const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
      if (typeof snapshotAt !== 'string' || !Number.isFinite(Date.parse(snapshotAt))
        || !count(pending) || !count(live) || !count(completed) || !count(overdue) || overdue > pending
        || (completionRate !== null && (typeof completionRate !== 'number' || !Number.isFinite(completionRate) || completionRate < 0 || completionRate > 100))) return {};
      return { progressSummary: { snapshotAt, pending, live, completed, overdue, completionRate } };
    }
    const attachment = feature === 'REPORT' ? result.report : null;
    return attachment && typeof attachment === 'object' && !Array.isArray(attachment)
      && typeof attachment.markdown === 'string' && typeof attachment.filename === 'string' && typeof attachment.snapshotAt === 'string'
      ? { report: { markdown: attachment.markdown, filename: attachment.filename, snapshotAt: attachment.snapshotAt } } : {};
  }

  async eventResult(userId: string, messageId: string, authorize: (tx: Prisma.TransactionClient, result: Prisma.JsonValue) => Promise<void>,
    authorizeUnsettled?: (tx: Prisma.TransactionClient, tournamentId: string) => Promise<unknown>) {
    return this.prisma.$transaction(async (tx) => {
      await this.lock(tx, userId);
      await this.releaseExpired(tx, userId);
      const row = await tx.aiPointRequest.findFirst({ where: { userId, messageId, feature: { in: ['EVENT_QUERY', 'PROGRESS', 'SCHEDULING_ADVICE', 'REPORT'] }, fingerprint: { startsWith: 'e:' } } });
      if (!row || (row.status === 'SETTLED' && (!row.result || row.createdAt < historyCutoff()))) throw new NotFoundException('赛事查询不存在');
      if (row.conversationId) {
        if (!row.tournamentId) throw new NotFoundException('赛事查询不存在');
        await this.requireConversation(userId, row.conversationId, row.tournamentId, tx);
      }
      const result = row.result;
      const paymentStatus = row.status === 'PAID_PENDING' ? 'PENDING' as const : row.status === 'PAID_REVIEW' ? 'REVIEW' as const : undefined;
      if (row.status === 'SETTLED' || paymentStatus) await authorize(tx, result);
      else if (authorizeUnsettled) {
        if (!row.tournamentId) throw new NotFoundException('赛事查询不存在');
        await authorizeUnsettled(tx, row.tournamentId);
      }
      const text = row.status === 'SETTLED' && result && typeof result === 'object' && !Array.isArray(result)
        && result.kind === 'event-query' && typeof result.text === 'string' ? result.text : null;
      return { messageId, status: paymentStatus ? 'RESERVED' : row.status, charged: row.status === 'SETTLED' ? row.points : 0, text,
        ...(paymentStatus ? { paymentStatus } : {}), ...(row.paidProjectId ? { pointSource: 'PAID' as const } : {}),
        ...(text ? this.eventAttachment(row.feature, result) : {}),
      };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }

  async settleEvent(userId: string, requestId: string, result: Prisma.InputJsonObject, authorize: (tx: Prisma.TransactionClient) => Promise<void>) {
    return this.prisma.$transaction(async (tx) => {
      await this.lock(tx, userId);
      const row = await tx.aiPointRequest.findFirst({ where: { id: requestId, userId, feature: { in: ['EVENT_QUERY', 'PROGRESS', 'SCHEDULING_ADVICE', 'REPORT'] }, fingerprint: { startsWith: 'e:' } }, select: { id: true } });
      if (!row) throw new NotFoundException('赛事查询不存在');
      await authorize(tx);
      await this.settleInTransaction(tx, userId, requestId, result);
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }

  async cancelEvent(userId: string, messageId: string) {
    return this.prisma.$transaction(async (tx) => {
      await this.lock(tx, userId);
      const row = await tx.aiPointRequest.findFirst({ where: { userId, messageId, feature: { in: ['EVENT_QUERY', 'PROGRESS', 'SCHEDULING_ADVICE', 'REPORT'] }, fingerprint: { startsWith: 'e:' } } });
      if (!row) throw new NotFoundException('赛事查询不存在');
      if (row.status === 'RESERVED') await this.transition(tx, userId, row.id, 'RELEASED', undefined, '用户停止赛事查询');
      return { id: row.id, status: row.status === 'RESERVED' ? 'RELEASED' : row.status };
    });
  }

  async settleInTransaction(tx: Prisma.TransactionClient, userId: string, requestId: string, result: Prisma.InputJsonObject) {
    // Callers holding the account owner's User row lock can settle with their business write.
    await this.transition(tx, userId, requestId, 'SETTLED', result);
  }

  async settle(userId: string, requestId: string, result: Prisma.InputJsonObject) {
    return this.prisma.$transaction(async (tx) => { await this.lock(tx, userId); await this.settleInTransaction(tx, userId, requestId, result); });
  }

  async release(userId: string, requestId: string, reason: string) {
    return this.prisma.$transaction(async (tx) => { await this.lockUser(tx, userId); await this.transition(tx, userId, requestId, 'RELEASED', undefined, reason); });
  }

  private async releaseExpired(tx: Prisma.TransactionClient, userId: string) {
    const expired = await tx.aiPointRequest.findMany({ where: { userId, status: 'RESERVED', expiresAt: { lte: new Date() } }, select: { id: true } });
    for (const row of expired) await this.transition(tx, userId, row.id, 'RELEASED', undefined, '预占已过期');
  }

  private async transition(tx: Prisma.TransactionClient, userId: string, id: string, status: 'SETTLED' | 'RELEASED', result?: Prisma.InputJsonObject, reason?: string) {
    const request = await tx.aiPointRequest.findFirst({ where: { id, userId } });
    if (!request) throw new NotFoundException('点数请求不存在');
    if (request.status === status || (status === 'RELEASED' && request.status === 'SETTLED')) return;
    if (request.status !== 'RESERVED' || (status === 'SETTLED' && request.expiresAt <= new Date())) throw new ConflictException('点数预占已结束');
    if (request.paidProjectId) {
      if (status !== 'RELEASED') throw new ConflictException('付费回复须先确认核销');
      await tx.aiPointRequest.update({ where: { id }, data: { status } });
      return;
    }
    const account = await tx.aiPointAccount.findUniqueOrThrow({ where: { userId } });
    if (account.reserved < request.points) throw new ConflictException('点数预占余额异常');
    if (status === 'SETTLED' && !account.enabled) throw new ForbiddenException('当前账号未开通 AI 点数');
    const after = { available: account.available + (status === 'RELEASED' ? request.points : 0), reserved: account.reserved - request.points };
    await tx.aiPointRequest.update({ where: { id }, data: { status, ...(result ? { result } : {}) } });
    await tx.aiPointAccount.update({ where: { userId }, data: after });
    await this.record(tx, userId, account, after, { operation: status === 'SETTLED' ? 'SETTLE' : 'RELEASE', points: request.points, requestId: id, reason });
  }
}
