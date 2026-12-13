import type { Capabilities, ChargingOption, Product, opcpay } from 'opcpay';
import { AiPointCatalogService } from './ai-point-catalog.service';
import { matchPointPackages, readPointPackageSettings } from './ai-point-packages';

const sku: ChargingOption = {
  sku_id: 'five-yuan', plan_id: 'ai', display_name: '150 点', billing_mode: 'QUANTITY',
  price: '5.00', currency: 'CNY', price_version: 1, entitlement_rule: 'QUOTA', quota_unit: 'POINT', quota_amount: 150,
};
const product: Product = { capability_status: 'ENABLED', billing_mode: 'QUANTITY', quota_unit: 'POINT', charging_options: [sku] };
const settings = { pointsPerYuan: 30, skuIds: [sku.sku_id] };

it('matches only an explicitly configured point SKU and versions the quote', () => {
  const catalog = { ...product, charging_options: [sku, { ...sku, sku_id: 'different' }] };
  const packages = matchPointPackages(catalog, settings);
  expect(packages).toEqual([{ skuId: sku.sku_id, amountFen: 500, points: 150, priceVersion: 1, pointsPerYuan: 30, quoteVersion: expect.stringMatching(/^[a-f0-9]{64}$/) }]);
  expect(matchPointPackages({ ...product, charging_options: [{ ...sku, price_version: 2 }] }, settings)[0]?.quoteVersion)
    .not.toBe(packages[0]?.quoteVersion);
});

it('excludes mixed units, mismatched amounts, fractional points, and ambiguous SKUs', () => {
  for (const invalid of [
    { ...sku, quota_unit: 'COUNT' as const }, { ...sku, currency: 'USD' },
    { ...sku, price: '0.15', quota_amount: 4.5 }, { ...sku, quota_amount: 149 },
    { ...sku, price_version: 0 }, { ...sku, entitlement_rule: 'PERPETUAL' as const },
  ]) expect(matchPointPackages({ ...product, charging_options: [invalid] }, settings)).toEqual([]);
  expect(matchPointPackages({ ...product, charging_options: [sku, sku] }, settings)).toEqual([]);
  expect(matchPointPackages({ ...product, quota_unit: 'COUNT' }, settings)).toEqual([]);
  expect(readPointPackageSettings({ AI_OPCPAY_POINT_SKUS: 'a,a' })).toBeNull();
  expect(readPointPackageSettings({ AI_OPCPAY_POINT_SKUS: 'a', AI_OPCPAY_POINTS_PER_YUAN: '30.1' })).toBeNull();
  expect(readPointPackageSettings({ AI_OPCPAY_POINT_SKUS: 'a' })).toEqual({ pointsPerYuan: 30, skuIds: ['a'] });
});

it('keeps purchases closed and blocks using the registration credential', async () => {
  const original = process.env;
  const capabilities = {
    provider_configured: true,
    capabilities: { purchase_entry: true, entitlement_query: true, consumption: true, purchase_request_query: true, transaction_query: true },
  } as Capabilities;
  const connect = jest.fn(async (_key: string): Promise<Pick<opcpay, 'capabilities' | 'product' | 'purchase' | 'purchaseQuery' | 'transactionQuery' | 'access' | 'consume' | 'consumption'>> => ({
    capabilities: async () => capabilities,
    product: async () => product,
    purchase: jest.fn(), purchaseQuery: jest.fn(), transactionQuery: jest.fn(),
    access: jest.fn(), consume: jest.fn(), consumption: jest.fn(),
  }));
  class TestCatalog extends AiPointCatalogService {
    protected connect = connect;
  }
  const catalog = new TestCatalog({ aiPointExchangeRate: { findFirst: jest.fn(async () => null) } } as never);
  process.env = { NODE_ENV: 'test', opcpay_api_key: 'registration', AI_OPCPAY_API_KEY: 'registration', AI_OPCPAY_POINT_SKUS: sku.sku_id, AI_OPCPAY_CATALOG_ENABLED: 'true' };
  try {
    expect(await catalog.catalog()).toEqual({ purchaseEnabled: false, packages: [] });
    expect(connect).not.toHaveBeenCalled();
    process.env.AI_OPCPAY_API_KEY = 'ai-specific';
    expect(await catalog.catalog()).toEqual({ purchaseEnabled: false, packages: matchPointPackages(product, settings) });
    expect(connect).toHaveBeenCalledWith('ai-specific');
    capabilities.capabilities.transaction_query = false;
    expect(await catalog.catalog()).toEqual({ purchaseEnabled: false, packages: [] });
    process.env.AI_OPCPAY_PROJECT_ID = 'test-ai-project';
    process.env.AI_OPCPAY_PURCHASE_ENABLED = 'true';
    const withoutAttestation = await catalog.checkoutContext();
    expect(withoutAttestation?.checkoutEnabled).toBe(false);
    expect(withoutAttestation?.orderLookupEnabled).toBe(false);
    capabilities.capabilities.transaction_query = true;
    product.project_id = 'test-ai-project';
    delete process.env.AI_OPCPAY_POINT_SKUS;
    process.env.AI_OPCPAY_CATALOG_ENABLED = 'false';
    expect(await catalog.checkoutContext()).toMatchObject({
      orderLookupEnabled: true, balanceEnabled: true, receiptLookupEnabled: true,
      checkoutEnabled: false, paidChatEnabled: false, packages: [],
    });
    process.env.NODE_ENV = 'production';
    expect(await catalog.checkoutContext()).toBeNull();
    expect(connect).toHaveBeenCalledTimes(4);
  } finally { process.env = original; }
});
