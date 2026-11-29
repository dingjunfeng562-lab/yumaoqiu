import { NotFoundException } from '@nestjs/common';
import { OnlineRegistrationPayment, PaymentStatus } from '@prisma/client';
import type { ChargingOption, Product } from 'opcpay';
import { PrismaService } from '../prisma/prisma.service';
import { configuredOption, purchaseExpiry, quotaBalance, readOnlineRules } from './opcpay-rules';
import { OpcpayService } from './opcpay.service';

const choice: ChargingOption = {
  sku_id: 'sku', plan_id: 'plan', display_name: '报名费', billing_mode: 'ONE_TIME',
  entitlement_rule: 'PERPETUAL', currency: 'CNY', price: '30.00', price_version: 2,
};
const product: Product = { capability_status: 'ENABLED', billing_mode: 'ONE_TIME', charging_options: [choice] };
const rule = { groupId: 'group', skuId: 'sku', feeKind: 'SINGLES' as const };
const created = new Date('2026-11-23T10:00:00Z');
const verified = new Date('2026-11-23T10:01:00Z');
const payment: OnlineRegistrationPayment = {
  id: 'payment', registrationId: 'registration', userId: 'user', tournamentId: 'tournament',
  groupId: 'group', eventId: 'event', projectId: null, skuId: 'sku', priceVersion: 2,
  priceFen: 3000, feeFen: 3000, quotaUnit: null, quotaAmount: null, callbackUrl: 'https://example.com/payment',
  purchaseAt: created, purchaseUrl: 'https://example.com/alipay', purchaseExpiresAt: null, consumeAt: null,
  consumeConfirmedAt: null, checkedAt: null, tradeNo: null, settledAt: null, reviewReason: null,
  nextCheckAt: created, createdAt: created,
};

function scenario() {
  const db = {
    $queryRaw: jest.fn(),
    registration: {
      findFirst: jest.fn().mockResolvedValue({
        id: 'registration', competitionRegistrationId: 'owned', eventId: 'event', name: '选手',
        paymentStatus: PaymentStatus.UNPAID, status: 'APPROVED', competitionRegistration: { status: 'APPROVED' },
        event: { type: 'MENS_SINGLES', entrantType: 'SCHOOL', tournament: { isPublished: true }, tournamentId: 'tournament', groupId: 'group' },
      }),
      update: jest.fn(),
    },
    tournamentPaymentSetting: { findUnique: jest.fn().mockResolvedValue({ enabled: true, singlesFee: 3000 }) },
    competitionRegistration: { findFirst: jest.fn() },
    onlineRegistrationPayment: {
      update: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    paymentLog: { create: jest.fn() },
    $transaction: jest.fn(),
  };
  db.$transaction.mockImplementation((work) => work(db));
  const provider = {
    transactionQuery: jest.fn(),
    purchaseQuery: jest.fn(),
    purchase: jest.fn(),
    access: jest.fn().mockResolvedValue({ decision: 'ALLOW', access_granted: true }),
    consumption: jest.fn(), consume: jest.fn(),
  };
  const service = new OpcpayService(db as unknown as PrismaService);
  const worker = service as unknown as {
    provider: () => Promise<typeof provider>;
    catalog: () => Promise<unknown>;
    offer: () => Promise<unknown>;
    reconcilePayment: (payment: OnlineRegistrationPayment) => Promise<unknown>;
  };
  jest.spyOn(worker, 'provider').mockResolvedValue(provider);
  jest.spyOn(worker, 'catalog').mockResolvedValue({
    caps: { transaction_query: true, purchase_request_query: true, consumption: true },
    product: { ...product, quota_unit: 'COUNT' },
  });
  jest.spyOn(worker, 'offer').mockResolvedValue({ option: choice, price: 3000, rule, canVerifyPurchase: true });
  return { db, worker, provider, service };
}

function transaction(status: string, user = 'user') {
  return {
    project_id: 'project', user_id: user, idempotency_key: 'registration-purchase-payment',
    checked_at: verified.toISOString(), status, trade_no: 'trade', status_source: 'ALIPAY_PURCHASE_QUERY_V3',
  };
}

describe('online registration payments', () => {
  beforeEach(() => jest.spyOn(Date, 'now').mockReturnValue(verified.getTime()));
  afterEach(() => jest.restoreAllMocks());

  it('only offers a cash SKU when currency, fee and transaction capability match', () => {
    expect(configuredOption(product, rule, 3000, true)).toEqual({ option: choice, price: 3000 });
    expect(configuredOption(product, rule, 2999, true)).toBeNull();
    expect(configuredOption(product, rule, 3000, false)).toBeNull();
    expect(configuredOption({ ...product, charging_options: [{ ...choice, currency: 'USD' }] }, rule, 3000, true)).toBeNull();
  });

  it('requires the configured quota amount to match the registration fee at the live SKU price', () => {
    const quota = { ...choice, billing_mode: 'QUANTITY' as const, quota_unit: 'COUNT' as const, quota_amount: 888, price: '1.00' };
    const catalog = { ...product, billing_mode: 'QUANTITY' as const, quota_unit: 'COUNT' as const, charging_options: [quota] };
    const quotaRule = { ...rule, quotaUnit: 'COUNT' as const, quotaAmount: 888 };
    expect(configuredOption(catalog, quotaRule, 100, true)).toEqual({ option: quota, price: 100 });
    expect(configuredOption(catalog, quotaRule, 200, true)).toBeNull();
  });

  it('reads quota balances without a purchase decision and rejects unsupported batch count deductions', () => {
    expect(quotaBalance({ access_granted: false, requires_consumption: true, quota_unit: 'COUNT', remaining: 0 }, 'COUNT')).toBe(0);
    expect(quotaBalance({ access_granted: false, requires_consumption: true, quota_unit: 'POINT', remaining: 3 }, 'COUNT')).toBeNull();
    expect(readOnlineRules(JSON.stringify([{ ...rule, quotaUnit: 'COUNT', quotaAmount: 888 }]))).toEqual([]);
    expect(purchaseExpiry('2026-11-23 20:00:00')?.toISOString()).toBe('2026-11-23T12:00:00.000Z');
  });

  it('does not settle from a return, a pending observation or a mismatched identity', async () => {
    const { worker, provider, db } = scenario();
    provider.transactionQuery.mockResolvedValueOnce(transaction('UNKNOWN')).mockResolvedValueOnce(transaction('PAID', 'someone-else'));
    await worker.reconcilePayment(payment);
    await worker.reconcilePayment(payment);
    expect(db.registration.update).not.toHaveBeenCalled();
    expect(db.paymentLog.create).not.toHaveBeenCalled();
    expect(db.onlineRegistrationPayment.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ reviewReason: '交易与购买记录不匹配' }),
    }));
  });

  it('records verified cash payment and its log once, even if a worker processes it again', async () => {
    const { worker, provider, db } = scenario();
    provider.transactionQuery.mockResolvedValue(transaction('PAID'));
    db.onlineRegistrationPayment.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    await worker.reconcilePayment(payment);
    await worker.reconcilePayment(payment);
    expect(db.registration.update).toHaveBeenCalledTimes(1);
    expect(db.registration.update).toHaveBeenCalledWith({ where: { id: 'registration' }, data: expect.objectContaining({
      paymentStatus: PaymentStatus.PAID, paidAmount: 3000, paymentNote: '支付宝自动确认',
    }) });
    expect(db.paymentLog.create).toHaveBeenCalledTimes(1);
  });

  it('recovers the same purchase and rejects an unexpected checkout price', async () => {
    const { worker, provider, db } = scenario();
    provider.purchaseQuery.mockRejectedValueOnce({ status: 404 }).mockResolvedValueOnce({
      user_id: 'user', idempotency_key: 'registration-purchase-payment',
      response: { status: 'READY', idempotency_key: 'registration-purchase-payment', purchase_url: payment.purchaseUrl,
        charging_option: { ...choice, price: '35.00' } },
    });
    provider.purchase.mockRejectedValueOnce(new Error('response lost'));
    const request = { ...payment, purchaseUrl: null };
    await expect(worker.reconcilePayment(request)).rejects.toThrow('response lost');
    await worker.reconcilePayment(request);
    expect(provider.purchase).toHaveBeenCalledTimes(1);
    expect(provider.purchase).toHaveBeenCalledWith({
      userId: 'user', idempotencyKey: 'registration-purchase-payment', skuId: 'sku', callbackURL: payment.callbackUrl,
    });
    expect(db.registration.update).not.toHaveBeenCalled();
    expect(db.onlineRegistrationPayment.update).not.toHaveBeenCalled();
  });

  it('queues the saved quota debit automatically after verifying the original purchase', async () => {
    const { worker, provider, db } = scenario();
    const quotaPayment = { ...payment, quotaAmount: 1, quotaUnit: 'COUNT' };
    provider.access.mockResolvedValue({ access_granted: true, requires_consumption: true, quota_unit: 'COUNT', remaining: 1 });
    provider.transactionQuery.mockResolvedValueOnce(transaction('UNKNOWN')).mockResolvedValueOnce(transaction('PAID'));
    await worker.reconcilePayment(quotaPayment);
    expect(db.onlineRegistrationPayment.updateMany).not.toHaveBeenCalled();
    await worker.reconcilePayment(quotaPayment);
    expect(db.onlineRegistrationPayment.updateMany).toHaveBeenCalledWith({
      where: { id: 'payment', consumeAt: null, settledAt: null, reviewReason: null },
      data: { consumeAt: expect.any(Date), nextCheckAt: expect.any(Date) },
    });
    expect(provider.access).toHaveBeenCalledWith('user', 1);
    expect(provider.consume).not.toHaveBeenCalled();
    expect(db.paymentLog.create).not.toHaveBeenCalled();
  });

  it('recovers a lost debit response and only retries delivery after confirmation', async () => {
    const { worker, provider, db } = scenario();
    const debit = { ...payment, quotaUnit: 'COUNT', quotaAmount: 1, consumeAt: created };
    provider.consumption.mockRejectedValueOnce({ status: 404 }).mockResolvedValueOnce({
      status: 'SUCCEEDED', confirmed: true, idempotency_key: 'registration-consume-payment', quota_unit: 'COUNT', consumed: 1,
    });
    provider.consume.mockRejectedValueOnce(new Error('response lost'));
    await expect(worker.reconcilePayment(debit)).rejects.toThrow('response lost');
    db.$transaction.mockRejectedValueOnce(new Error('database unavailable'));
    await expect(worker.reconcilePayment(debit)).rejects.toThrow('database unavailable');
    expect(db.onlineRegistrationPayment.update).toHaveBeenCalledWith({
      where: { id: 'payment' }, data: { consumeConfirmedAt: expect.any(Date) },
    });
    await worker.reconcilePayment({ ...debit, consumeConfirmedAt: verified });
    expect(provider.consumption).toHaveBeenCalledTimes(2);
    expect(provider.consume).toHaveBeenCalledTimes(1);
    expect(provider.consume).toHaveBeenCalledWith(expect.objectContaining({ idempotencyKey: 'registration-consume-payment' }));
    expect(db.registration.update).toHaveBeenCalledWith({ where: { id: 'registration' }, data: expect.objectContaining({
      paymentStatus: PaymentStatus.PAID, paidAmount: 0, paymentNote: '一人付权益抵扣 1次',
    }) });
  });

  it('checks registration ownership before accepting an operation', async () => {
    const { service, provider, db } = scenario();
    jest.spyOn(service, 'enabled', 'get').mockReturnValue(true);
    db.registration.findFirst.mockResolvedValueOnce(null);
    await expect(service.start('other-user', 'registration', 'purchase')).rejects.toBeInstanceOf(NotFoundException);
    expect(db.registration.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'registration', competitionRegistration: { userId: 'other-user' } },
    }));
    expect(provider.purchase).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it('derives a stable server-side payer id for a guest registration and keeps the token in the callback', async () => {
    const { service, db } = scenario();
    db.competitionRegistration.findFirst.mockResolvedValue({ id: 'competition-registration' });
    const payer = await service.guestPayer('competition', 'guest-token');
    expect(payer).toEqual({
      userId: 'guest_competition-registration',
      competitionRegistration: { id: 'competition-registration', userId: null },
      callbackQuery: '&token=guest-token',
    });
    expect(db.competitionRegistration.findFirst).toHaveBeenCalledWith({
      where: { competitionId: 'competition', guestToken: 'guest-token', userId: null },
      select: { id: true },
    });
  });

  it('refuses guest online payment once the registration is bound to an account', async () => {
    const { service, db } = scenario();
    db.competitionRegistration.findFirst.mockResolvedValue(null);
    await expect(service.guestPayer('competition', 'guest-token')).rejects.toBeInstanceOf(NotFoundException);
    expect(db.registration.findFirst).not.toHaveBeenCalled();
  });

  it('scopes a guest operation to the registration behind the guest token', async () => {
    const { service, db } = scenario();
    jest.spyOn(service, 'enabled', 'get').mockReturnValue(true);
    db.competitionRegistration.findFirst.mockResolvedValue({ id: 'competition-registration' });
    db.registration.findFirst.mockResolvedValueOnce(null);
    await expect(service.guestStart('competition', 'guest-token', 'registration', 'purchase')).rejects.toBeInstanceOf(NotFoundException);
    expect(db.registration.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'registration', competitionRegistration: { id: 'competition-registration', userId: null } },
    }));
    expect(db.$transaction).not.toHaveBeenCalled();
  });
});
