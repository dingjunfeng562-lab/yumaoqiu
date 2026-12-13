import { createHash } from 'node:crypto';
import type { ChargingOption, Product } from 'opcpay';
import { priceInFen } from '../payments/opcpay-rules';

export function defaultPointsPerYuan(env: NodeJS.ProcessEnv) {
  const rateText = env.AI_OPCPAY_POINTS_PER_YUAN ?? '30';
  return /^[1-9]\d{0,5}$/.test(rateText) ? Number(rateText) : null;
}

export function readPointPackageSettings(env: NodeJS.ProcessEnv, published?: { pointsPerYuan: number; version: number }) {
  const rateText = String(published?.pointsPerYuan ?? defaultPointsPerYuan(env));
  if (!/^[1-9]\d{0,5}$/.test(rateText)) return null;
  const skuIds = (env.AI_OPCPAY_POINT_SKUS ?? '').split(',').map(sku => sku.trim()).filter(Boolean);
  if (!skuIds.length || skuIds.length > 20 || skuIds.some(sku => sku.length > 191) || new Set(skuIds).size !== skuIds.length) return null;
  return { pointsPerYuan: Number(rateText), skuIds, ...(published ? { exchangeVersion: published.version } : {}) };
}

type Settings = NonNullable<ReturnType<typeof readPointPackageSettings>>;

function packagePrice(option: ChargingOption, pointsPerYuan: number) {
  const amountFen = priceInFen(option);
  const points = option.quota_amount;
  if (amountFen === null || option.billing_mode !== 'QUANTITY' || option.entitlement_rule !== 'QUOTA'
    || option.quota_unit !== 'POINT' || typeof points !== 'number' || !Number.isSafeInteger(points) || points < 1
    || points > 2_147_483_647 || !Number.isSafeInteger(option.price_version)
    || option.price_version < 1 || option.price_version > 2_147_483_647
    || BigInt(amountFen) * BigInt(pointsPerYuan) !== BigInt(points) * 100n) return null;
  return { amountFen, points };
}

export function matchPointPackages(product: Product, settings: Settings) {
  if (product.capability_status !== 'ENABLED' || product.billing_mode !== 'QUANTITY'
    || product.quota_unit !== 'POINT' || !Array.isArray(product.charging_options)) return [];
  return settings.skuIds.flatMap(skuId => {
    const options = product.charging_options.filter(option => option?.sku_id === skuId);
    if (options.length !== 1) return [];
    const [option] = options;
    const price = packagePrice(option, settings.pointsPerYuan);
    if (!price) return [];
    const quoteVersion = createHash('sha256').update(JSON.stringify([
      skuId, settings.pointsPerYuan, price.amountFen, price.points, option.price_version,
      ...(settings.exchangeVersion !== undefined ? [settings.exchangeVersion] : []),
    ])).digest('hex');
    return [{ skuId, ...price, quoteVersion, priceVersion: option.price_version, pointsPerYuan: settings.pointsPerYuan,
      ...(settings.exchangeVersion !== undefined ? { exchangeVersion: settings.exchangeVersion } : {}),
    }];
  });
}
