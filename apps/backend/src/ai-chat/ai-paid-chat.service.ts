import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import type { Consumption } from 'opcpay';
import type { Prisma } from '@prisma/client';
import { quotaBalance } from '../payments/opcpay-rules';
import { AiPointCatalogService } from './ai-point-catalog.service';
import { AiPointsService } from './ai-points.service';
import type { AuthActor } from '../auth/admin-scope';

type PaidRequest = NonNullable<Awaited<ReturnType<AiPointsService['paidChatRequest']>>>;
const buyerId = (userId: string) => `ai_${userId}`;

@Injectable()
export class AiPaidChatService {
  constructor(private readonly catalog: AiPointCatalogService, private readonly points: AiPointsService) {}

  async entitlement(userId: string, event = false) {
    const context = await this.catalog.checkoutContext();
    if (!context?.balanceEnabled) return null;
    try {
      const access = await context.client.access(buyerId(userId));
      const available = quotaBalance(access, 'POINT');
      if (available === null || (available > 0 && access.access_granted !== true)) return null;
      return { projectId: context.projectId, available, spendEnabled: event ? context.paidEventEnabled : context.paidChatEnabled };
    } catch {
      return null;
    }
  }

  async requireEntitlement(userId: string, event = false) {
    const entitlement = await this.entitlement(userId, event);
    if (!entitlement?.spendEnabled) {
      throw new ServiceUnavailableException(event ? '付费点数暂不可用于赛事辅助' : '付费点数暂不可用于聊天');
    }
    return entitlement;
  }

  async reconcile(userId: string, request: PaidRequest, allowSubmit: boolean,
    authorizeEvent?: (tx: Prisma.TransactionClient, result: Prisma.JsonValue) => Promise<void>) {
    if (request.status !== 'PAID_PENDING') return;
    const context = await this.catalog.checkoutContext();
    if (!context?.receiptLookupEnabled || context.projectId !== request.paidProjectId) return;
    const userIdAtProvider = buyerId(userId);
    const idempotencyKey = `ai-points-consume-${request.id}`;
    let receipt: Consumption | undefined;
    try {
      receipt = await context.client.consumption(userIdAtProvider, idempotencyKey);
    } catch (error) {
      if ((error as { status?: number } | null)?.status !== 404) return;
    }
    const event = request.feature !== 'CHAT';
    const spendEnabled = event ? context.paidEventEnabled : context.paidChatEnabled;
    if (event && !authorizeEvent) return;
    if ((!receipt || receipt.status === 'UNKNOWN') && allowSubmit && spendEnabled
      && await this.points.claimPaidChatAttempt(userId, request.id, authorizeEvent)) {
      try {
        const reason = event ? '羽动云赛 AI 赛事辅助' : '羽动云赛 AI 普通聊天';
        receipt = await context.client.consume({ userId: userIdAtProvider, idempotencyKey, amount: request.points, reason });
      } catch {
        // The supplier may have accepted the debit. Keep the pending result for reconciliation.
        return;
      }
    }
    if (!receipt || receipt.status === 'UNKNOWN' || receipt.status === 'PROCESSING') return;
    const orderId = this.confirmedReceiptId(receipt, idempotencyKey, userIdAtProvider, context.projectId, request.points);
    await this.points.finishPaidChat(userId, request.id, orderId ? 'SETTLED' : 'PAID_REVIEW', orderId);
  }

  async reviewReceipt(actor: AuthActor, id: string) {
    const row = await this.points.paidDebitForReview(actor, id);
    if (row.status === 'SETTLED') return { id, status: row.status, receiptId: row.paidReceiptId };
    const context = await this.catalog.checkoutContext();
    if (!context?.receiptLookupEnabled || context.projectId !== row.paidProjectId) {
      throw new ServiceUnavailableException('原支付项目的回执查询暂不可用');
    }
    const providerUser = buyerId(row.userId);
    const key = `ai-points-consume-${row.id}`;
    let receipt: Consumption;
    try {
      receipt = await context.client.consumption(providerUser, key);
    } catch (error) {
      if ((error as { status?: number } | null)?.status !== 404) {
        throw new ServiceUnavailableException('供应商回执查询暂不可用');
      }
      return { id, status: row.status, receiptId: null };
    }
    if (receipt.status === 'UNKNOWN' || receipt.status === 'PROCESSING') return { id, status: row.status, receiptId: null };
    const receiptId = this.confirmedReceiptId(receipt, key, providerUser, context.projectId, row.points);
    await this.points.assertRoot(actor);
    await this.points.finishPaidChat(row.userId, row.id, receiptId ? 'SETTLED' : 'PAID_REVIEW', receiptId, true);
    const saved = await this.points.paidDebitForReview(actor, id);
    return { id, status: saved.status, receiptId: saved.paidReceiptId };
  }

  private confirmedReceiptId(receipt: Consumption, key: string, providerUser: string, projectId: string, points: number) {
    const id = receipt.consume_order_id;
    if (receipt.status !== 'SUCCEEDED' || receipt.confirmed !== true || receipt.idempotency_key !== key
      || receipt.quota_unit !== 'POINT' || receipt.consumed !== points
      || (receipt.user_id !== undefined && receipt.user_id !== providerUser)
      || (receipt.project_id !== undefined && receipt.project_id !== projectId)
      || typeof id !== 'string' || !id.trim() || id.length > 191) return undefined;
    return id;
  }
}
