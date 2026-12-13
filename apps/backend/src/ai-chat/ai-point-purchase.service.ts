import { ConflictException, ForbiddenException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { Prisma, UserStatus, type AiPointPurchase } from '@prisma/client';
import type { Purchase } from 'opcpay';
import { PrismaService } from '../prisma/prisma.service';
import { priceInFen, purchaseExpiry } from '../payments/opcpay-rules';
import { AiPointCatalogService, latestExchangeRate, lockExchangeRate } from './ai-point-catalog.service';
import { defaultPointsPerYuan } from './ai-point-packages';

type Checkout = NonNullable<Awaited<ReturnType<AiPointCatalogService['checkoutContext']>>>;
type StartInput = { clientOrderId: string; skuId: string; quoteVersion: string };
// OPCPay's request timeout is 60 seconds. Give an in-flight submission time to finish.
const PURCHASE_RETRY_DELAY_MS = 65_000;

@Injectable()
export class AiPointPurchaseService {
  constructor(private readonly db: PrismaService, private readonly catalog: AiPointCatalogService) {}

  async start(userId: string, input: StartInput) {
    const where = { userId_clientOrderId: { userId, clientOrderId: input.clientOrderId } };
    const existing = await this.db.aiPointPurchase.findUnique({ where });
    if (existing) this.assertSameQuote(existing, input);
    const context = await this.catalog.checkoutContext();
    if (!context?.checkoutEnabled) throw new ServiceUnavailableException('购点暂未开放');
    const offer = context.packages.find(item => item.skuId === input.skuId && item.quoteVersion === input.quoteVersion);
    const order = await this.db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM \`User\` WHERE id = ${userId} FOR UPDATE`;
      const user = await tx.user.findUnique({ where: { id: userId }, select: { status: true, mustChangePassword: true } });
      const account = await tx.aiPointAccount.findUnique({ where: { userId }, select: { enabled: true } });
      if (user?.status !== UserStatus.ACTIVE || user.mustChangePassword || !account?.enabled) throw new ForbiddenException('当前账号未开通 AI 点数');
      const prior = await tx.aiPointPurchase.findUnique({ where });
      if (prior) {
        this.assertSameQuote(prior, input);
        return prior;
      }
      await lockExchangeRate(tx, context.projectId);
      const current = await latestExchangeRate(tx, context.projectId);
      if (!offer || (offer.exchangeVersion ?? 0) !== (current?.version ?? 0)
        || offer.pointsPerYuan !== (current?.pointsPerYuan ?? defaultPointsPerYuan(process.env))) {
        throw new ConflictException({ code: 'AI_POINT_PURCHASE_QUOTE_CHANGED', message: '购点报价已变化，请重新确认' });
      }
      return tx.aiPointPurchase.create({ data: { userId, clientOrderId: input.clientOrderId, projectId: context.projectId, ...offer } });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
    return this.sync(order, context, true);
  }

  async status(userId: string, clientOrderId: string) {
    const order = await this.db.aiPointPurchase.findUnique({ where: { userId_clientOrderId: { userId, clientOrderId } } });
    if (!order) throw new NotFoundException('购点订单不存在');
    const context = await this.catalog.checkoutContext();
    if (!context?.orderLookupEnabled || context.projectId !== order.projectId) return this.view(order, false);
    return this.sync(order, context, false);
  }

  private assertSameQuote(order: AiPointPurchase, input: StartInput) {
    if (order.skuId !== input.skuId || order.quoteVersion !== input.quoteVersion) throw new ConflictException('订单编号已用于另一笔购点请求');
  }

  private async sync(order: AiPointPurchase, context: Checkout, allowCreate: boolean) {
    if (context.projectId !== order.projectId) return this.view(order, false);
    if (['REFUNDED', 'REVIEW', 'QUOTE_EXPIRED'].includes(order.status)) return this.view(order, true);
    // Existing orders can be queried after a price change. A missing purchase may only
    // be created if the complete original quote still matches the current catalog.
    const idempotencyKey = `ai-points-purchase-${order.id}`;
    const buyer = `ai_${order.userId}`;
    let response: Purchase | undefined;
    if (order.status === 'CREATING') {
      try {
        const original = await context.client.purchaseQuery(buyer, idempotencyKey);
        if (original.kind !== 'purchase' || original.user_id !== buyer || original.idempotency_key !== idempotencyKey || original.sku_id !== order.skuId) {
          return this.change(order, { status: 'REVIEW' });
        }
        if (original.response.status === 'READY' || original.response.status === 'FAILED') response = original.response as Purchase;
      } catch (error) {
        if ((error as { status?: number } | null)?.status !== 404) return this.view(order, false);
        const maySubmit = allowCreate && context.packages.some(offer => offer.quoteVersion === order.quoteVersion && offer.skuId === order.skuId);
        const claimed = await this.claimPurchaseAttempt(order, maySubmit);
        if (!claimed) {
          const current = await this.db.aiPointPurchase.findUniqueOrThrow({ where: { id: order.id } });
          return this.view(current, current.status === 'QUOTE_EXPIRED');
        }
        order = await this.db.aiPointPurchase.findUniqueOrThrow({ where: { id: order.id } });
        if (order.status !== 'CREATING') return this.view(order, false);
        try {
          response = await context.client.purchase({ userId: buyer, idempotencyKey, skuId: order.skuId });
        } catch {
          return this.view(order, false);
        }
      }
      if (!response || response.status === 'UNKNOWN') return this.view(order, false);
      if (response.idempotency_key !== idempotencyKey || response.status !== 'READY') return this.change(order, { status: 'REVIEW' });
      const option = response.charging_option;
      const expiresAt = purchaseExpiry(response.expire_time);
      const purchaseUrl = this.purchaseLink(response);
      if (!option || option.sku_id !== order.skuId || option.price_version !== order.priceVersion || priceInFen(option) !== order.amountFen
        || option.billing_mode !== 'QUANTITY' || option.entitlement_rule !== 'QUOTA' || option.quota_unit !== 'POINT' || option.quota_amount !== order.points
        || !purchaseUrl || !expiresAt) return this.change(order, { status: 'REVIEW' });
      return this.change(order, { status: 'PENDING', purchaseUrl, expiresAt });
    }

    try {
      const result = await context.client.transactionQuery({ user_id: buyer, idempotency_key: idempotencyKey });
      if (result.project_id !== order.projectId || result.user_id !== buyer || result.idempotency_key !== idempotencyKey) {
        return this.change(order, { status: 'REVIEW' });
      }
      if (result.status === 'REFUNDED' || result.status === 'PAID') {
        const checkedAt = result.checked_at ? purchaseExpiry(result.checked_at) : null;
        if (!checkedAt || checkedAt < order.createdAt || !result.status_source || !result.trade_no) return this.view(order, false);
        if (order.tradeNo && order.tradeNo !== result.trade_no) return this.change(order, { status: 'REVIEW' });
        return this.change(order, { status: result.status, tradeNo: result.trade_no });
      }
      return this.view(order, result.status === 'PENDING');
    } catch {
      return this.view(order, false);
    }
  }

  private async claimPurchaseAttempt(order: AiPointPurchase, maySubmit: boolean) {
    return this.db.$transaction(async tx => {
      await lockExchangeRate(tx, order.projectId);
      const rate = await latestExchangeRate(tx, order.projectId);
      const sameRate = order.exchangeVersion === (rate?.version ?? 0)
        && order.pointsPerYuan === (rate?.pointsPerYuan ?? defaultPointsPerYuan(process.env));
      if (!sameRate) {
        await tx.aiPointPurchase.updateMany({
          where: { id: order.id, status: 'CREATING', purchaseAttemptAt: null },
          data: { status: 'QUOTE_EXPIRED' },
        });
        return false;
      }
      if (!maySubmit) return false;

      const attemptAt = new Date();
      const { count } = await tx.aiPointPurchase.updateMany({
        where: {
          id: order.id, status: 'CREATING', updatedAt: order.updatedAt,
          OR: [{ purchaseAttemptAt: null }, { purchaseAttemptAt: { lte: new Date(+attemptAt - PURCHASE_RETRY_DELAY_MS) } }],
        },
        data: { purchaseAttemptAt: attemptAt },
      });
      return count === 1;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }

  private async change(order: AiPointPurchase, data: Prisma.AiPointPurchaseUpdateManyMutationInput) {
    try {
      await this.db.aiPointPurchase.updateMany({ where: { id: order.id, status: order.status, updatedAt: order.updatedAt }, data });
    } catch (error) {
      if ((error as { code?: string } | null)?.code !== 'P2002') throw error;
      await this.db.aiPointPurchase.updateMany({ where: { id: order.id, status: order.status, updatedAt: order.updatedAt }, data: { status: 'REVIEW' } });
    }
    return this.view(await this.db.aiPointPurchase.findUniqueOrThrow({ where: { id: order.id } }), true);
  }

  private purchaseLink(response: Purchase) {
    for (const candidate of [response.purchase_url, response.purchase_qr_code]) {
      if (typeof candidate !== 'string' || candidate.length > 4096) continue;
      try {
        const url = new URL(candidate);
        if ((url.protocol === 'https:' || url.protocol === 'alipays:') && url.hostname && !url.username && !url.password) return url.href;
      } catch { /* Invalid provider link. */ }
    }
    return null;
  }

  private view(order: AiPointPurchase, verified: boolean) {
    const { clientOrderId, skuId, amountFen, points, status, expiresAt } = order;
    const expired = status === 'PENDING' && expiresAt && expiresAt <= new Date();
    return { clientOrderId, skuId, amountFen, points, status: expired ? 'EXPIRED' : status, verified,
      purchaseUrl: verified && status === 'PENDING' && expiresAt && !expired ? order.purchaseUrl : null, expiresAt,
    };
  }
}
