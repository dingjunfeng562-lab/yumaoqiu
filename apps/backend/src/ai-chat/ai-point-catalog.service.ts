import { BadRequestException, ConflictException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { priceInFen } from '../payments/opcpay-rules';
import type { opcpay } from 'opcpay';
import { defaultPointsPerYuan, matchPointPackages, readPointPackageSettings } from './ai-point-packages';

// Preserve native import for the SDK's ESM entry point in the Nest CommonJS build.
const importOpcpay = new Function('return import("opcpay")') as () => Promise<typeof import('opcpay')>;

export async function lockExchangeRate(tx: Prisma.TransactionClient, projectId: string) {
  // The version-zero row serializes order creation and rate publication for this project.
  await tx.$executeRaw`INSERT INTO AiPointExchangeRate (projectId, version, previousPoints, pointsPerYuan, operatorId)
    VALUES (${projectId}, 0, 0, 0, '') ON DUPLICATE KEY UPDATE version = version`;
}

export function latestExchangeRate(db: PrismaService | Prisma.TransactionClient, projectId: string) {
  return db.aiPointExchangeRate.findFirst({ where: { projectId, version: { gt: 0 } }, orderBy: { version: 'desc' } });
}

@Injectable()
export class AiPointCatalogService {
  constructor(private readonly db: PrismaService) {}

  async exchangeRates() {
    const projectId = process.env.AI_OPCPAY_PROJECT_ID?.trim() ?? '';
    const records = projectId ? await this.db.aiPointExchangeRate.findMany({
      where: { projectId, version: { gt: 0 } }, orderBy: { version: 'desc' }, take: 20,
      select: { version: true, previousPoints: true, pointsPerYuan: true, operatorId: true, effectiveAt: true },
    }) : [];
    return { projectId, version: records[0]?.version ?? 0, pointsPerYuan: records[0]?.pointsPerYuan ?? defaultPointsPerYuan(process.env), records };
  }

  async previewExchangeRate(pointsPerYuan: number) {
    if (!Number.isInteger(pointsPerYuan) || pointsPerYuan < 1 || pointsPerYuan > 999_999) throw new BadRequestException('兑换比例无效');
    const context = await this.checkoutContext(pointsPerYuan);
    const settings = readPointPackageSettings(process.env, { pointsPerYuan, version: 0 });
    if (!context?.projectVerified || !settings) throw new ServiceUnavailableException('无法核验 AI 专用项目或套餐配置');
    const options = Array.isArray(context.product.charging_options) ? context.product.charging_options : [];
    const packages = settings.skuIds.map(skuId => {
      const candidates = options.filter(option => option?.sku_id === skuId);
      const option = candidates.length === 1 ? candidates[0] : null;
      const amountFen = option ? priceInFen(option) : null;
      const expectedPoints = amountFen === null ? null : amountFen * pointsPerYuan / 100;
      return { skuId, amountFen, expectedPoints, actualPoints: option?.quota_amount ?? null,
        matched: context.packages.some(offer => offer.skuId === skuId) };
    });
    return { projectId: context.projectId, pointsPerYuan, packages };
  }

  async publishExchangeRate(operatorId: string, pointsPerYuan: number, version: number, projectId: string) {
    const preview = await this.previewExchangeRate(pointsPerYuan);
    if (preview.projectId !== projectId) throw new ConflictException('一人付项目已变化，请刷新后重新核对');
    if (!preview.packages.every(item => item.matched)) throw new ConflictException('一人付套餐尚未同步，无法发布兑换比例');
    return this.db.$transaction(async tx => {
      await lockExchangeRate(tx, preview.projectId);
      const current = await latestExchangeRate(tx, preview.projectId);
      if ((current?.version ?? 0) !== version) throw new ConflictException('兑换比例已变化，请刷新后重新核对');
      const previousPoints = current?.pointsPerYuan ?? defaultPointsPerYuan(process.env);
      if (previousPoints === null) throw new BadRequestException('初始兑换比例无效');
      return tx.aiPointExchangeRate.create({ data: {
        projectId: preview.projectId, version: version + 1, previousPoints, pointsPerYuan, operatorId,
      } });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }
  protected async connect(apiKey: string): Promise<Pick<opcpay, 'capabilities' | 'product' | 'purchase' | 'purchaseQuery' | 'transactionQuery' | 'access' | 'consume' | 'consumption'>> {
    const { opcpay: Client } = await importOpcpay();
    return new Client({ apiKey });
  }

  async catalog() {
    if (process.env.AI_OPCPAY_CATALOG_ENABLED !== 'true') return { purchaseEnabled: false, packages: [] };
    const context = await this.checkoutContext();
    return { purchaseEnabled: Boolean(context?.checkoutEnabled && context.packages.length), packages: context?.packages ?? [] };
  }

  async checkoutContext(proposedPoints?: number) {
    const key = process.env.AI_OPCPAY_API_KEY?.trim();
    const signupKey = process.env.opcpay_api_key?.trim();
    const projectId = process.env.AI_OPCPAY_PROJECT_ID?.trim() ?? '';
    if (process.env.NODE_ENV === 'production' || !key || key === signupKey) return null;
    const catalogEnabled = process.env.AI_OPCPAY_CATALOG_ENABLED === 'true';
    if (!catalogEnabled && !projectId) return null;

    try {
      const client = await this.connect(key);
      const [availability, product] = await Promise.all([client.capabilities(), client.product()]);
      const capabilities = availability.capabilities;
      if (!availability.provider_configured || !capabilities) return null;
      if (typeof product.project_id === 'string' && projectId && product.project_id !== projectId) return null;
      const projectVerified = projectId.length > 0 && projectId.length <= 191 && product.project_id === projectId;
      const pointProduct = product.billing_mode === 'QUANTITY' && product.quota_unit === 'POINT';
      const orderLookupEnabled = projectVerified && capabilities.purchase_request_query === true && capabilities.transaction_query === true;
      const balanceEnabled = projectVerified && pointProduct && capabilities.entitlement_query === true;
      const receiptLookupEnabled = projectVerified && capabilities.consumption === true;
      const published = catalogEnabled && projectVerified && proposedPoints === undefined
        ? await latestExchangeRate(this.db, projectId) : null;
      const settings = readPointPackageSettings(process.env, proposedPoints === undefined
        ? published ?? undefined : { pointsPerYuan: proposedPoints, version: 0 });
      const packages = catalogEnabled && settings && capabilities.purchase_entry === true
        && capabilities.entitlement_query === true && capabilities.consumption === true
        && capabilities.purchase_request_query === true && capabilities.transaction_query === true
        ? matchPointPackages(product, settings) : [];
      return {
        client, projectId, projectVerified, product, orderLookupEnabled, balanceEnabled, receiptLookupEnabled, packages,
        checkoutEnabled: orderLookupEnabled && packages.length > 0 && process.env.AI_OPCPAY_PURCHASE_ENABLED === 'true',
        paidChatEnabled: balanceEnabled && receiptLookupEnabled && product.capability_status === 'ENABLED'
          && process.env.AI_OPCPAY_PAID_CHAT_ENABLED === 'true',
        paidEventEnabled: balanceEnabled && receiptLookupEnabled && product.capability_status === 'ENABLED'
          && process.env.AI_OPCPAY_PAID_EVENT_ENABLED === 'true',
      };
    } catch {
      return null;
    }
  }
}
