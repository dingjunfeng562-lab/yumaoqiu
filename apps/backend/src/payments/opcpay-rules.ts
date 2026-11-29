import type { Access, ChargingOption, Product } from 'opcpay';

type GroupRule = {
  groupId: string;
  feeKind: 'SINGLES' | 'DOUBLES';
  skuId: string;
  quotaUnit?: 'COUNT' | 'POINT';
  quotaAmount?: number;
};

export function readOnlineRules(input: string | undefined): GroupRule[] {
  if (!input) return [];
  try {
    const rules: unknown = JSON.parse(input);
    if (!Array.isArray(rules)) return [];
    return rules.filter((rule): rule is GroupRule => (
      rule && typeof rule.groupId === 'string' && !!rule.groupId &&
      (rule.feeKind === 'SINGLES' || rule.feeKind === 'DOUBLES') &&
      typeof rule.skuId === 'string' && !!rule.skuId &&
      (rule.quotaUnit === undefined && rule.quotaAmount === undefined ||
        (rule.quotaUnit === 'COUNT' || rule.quotaUnit === 'POINT') &&
        Number.isSafeInteger(rule.quotaAmount) && rule.quotaAmount > 0 &&
        rule.quotaAmount <= (rule.quotaUnit === 'COUNT' ? 1 : 99_999_999))
    ));
  } catch {
    return [];
  }
}

export function priceInFen(option: ChargingOption): number | null {
  if (option.currency !== 'CNY' || typeof option.price !== 'string' || !/^\d+(?:\.\d{1,2})?$/.test(option.price)) return null;
  const [yuan, fraction = ''] = option.price.split('.');
  const fen = Number(yuan) * 100 + Number(fraction.padEnd(2, '0'));
  return Number.isSafeInteger(fen) && fen > 0 && fen <= 2147483647 ? fen : null;
}

export function quotaBalance(access: Access | null, unit: string | null): number | null {
  if (!access || access.requires_consumption !== true || access.quota_unit !== unit ||
      !Number.isSafeInteger(access.remaining) || (access.remaining ?? -1) < 0) return null;
  return access.remaining!;
}

export function purchaseExpiry(value?: string): Date | null {
  if (!value) return null;
  // The provider uses Beijing time for its unqualified expiry timestamps.
  const timestamp = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)
    ? `${value.replace(' ', 'T')}+08:00` : value;
  const expiry = new Date(timestamp);
  return Number.isFinite(expiry.getTime()) ? expiry : null;
}

export function configuredOption(product: Product, rule: GroupRule, fee: number, transactionQuery: boolean) {
  const option = product.charging_options.find((item) => item.sku_id === rule.skuId);
  if (!option || !Number.isInteger(option.price_version) || option.billing_mode !== product.billing_mode) return null;
  const price = priceInFen(option);
  if (price === null) return null;
  if (rule.quotaUnit) {
    const units = option.quota_amount;
    if (option.billing_mode !== 'QUANTITY' || option.quota_unit !== rule.quotaUnit || product.quota_unit !== rule.quotaUnit ||
        units == null || !Number.isSafeInteger(units) || rule.quotaAmount == null || units < rule.quotaAmount) return null;
    return BigInt(price) * BigInt(rule.quotaAmount) === BigInt(fee) * BigInt(units) ? { option, price } : null;
  }
  return transactionQuery && price === fee &&
    (option.billing_mode === 'ONE_TIME' || option.billing_mode === 'ONE_TIME_DURATION') ? { option, price } : null;
}
