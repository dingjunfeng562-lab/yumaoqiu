// Run against a disposable MariaDB instance and a simulated OPCPay client.
require('ts-node/register/transpile-only');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const { PrismaMariaDb } = require('@prisma/adapter-mariadb');
const { AiPointPurchaseService } = require('../src/ai-chat/ai-point-purchase.service');
const { AiPointCatalogService } = require('../src/ai-chat/ai-point-catalog.service');
const { AiBilledChatService } = require('../src/ai-chat/ai-billed-chat.service');
const { AiPaidChatService } = require('../src/ai-chat/ai-paid-chat.service');
const { AiPointsService } = require('../src/ai-chat/ai-points.service');
const { matchPointPackages } = require('../src/ai-chat/ai-point-packages');

const socketPath = process.env.AI_POINTS_TEST_SOCKET;
assert.match(socketPath ?? '', /^\/tmp\/yd-ai-db\.[A-Za-z0-9]+\/maria\.sock$/);
const db = new PrismaClient({ adapter: new PrismaMariaDb({ socketPath, user: 'root', database: 'yd_ai_test' }) });

async function run() {
  const createUser = username => db.user.create({ data: { username, email: `${username}@example.test`, role: 'PLAYER', passwordHash: 'test-only' } });
  const buyer = await createUser('purchase-test');
  const other = await createUser('purchase-other');
  await db.aiPointAccount.create({ data: { userId: buyer.id, available: 8, enabled: true } });
  const option = { sku_id: 'ai-five', billing_mode: 'QUANTITY', entitlement_rule: 'QUOTA', currency: 'CNY', price: '5.00', price_version: 1, quota_unit: 'POINT', quota_amount: 150 };
  const product = { capability_status: 'ENABLED', billing_mode: 'QUANTITY', quota_unit: 'POINT', charging_options: [option] };
  const [offer] = matchPointPackages(product, { pointsPerYuan: 30, skuIds: ['ai-five'] });
  const stored = new Map();
  const submitted = [];
  let dropResponse = false;
  let concurrentLookups = 0;
  let releaseLookups;
  const bothLookups = new Promise(resolve => { releaseLookups = resolve; });
  let raceMissingLookup = false;
  let status = 'PENDING';
  let wrongProject = false;
  let wrongPrice = false;
  const projectId = 'mock-ai-project';
  const checkout = {
    checkoutEnabled: true, orderLookupEnabled: true, projectId, packages: [offer],
    client: {
      async purchaseQuery(userId, idempotencyKey) {
        assert.equal(userId, `ai_${buyer.id}`);
        const response = stored.get(idempotencyKey);
        if (!response) {
          if (raceMissingLookup) {
            if (++concurrentLookups === 2) releaseLookups();
            let timer;
            try {
              await Promise.race([bothLookups, new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('second lookup did not arrive')), 5000);
              })]);
            } finally { clearTimeout(timer); }
          }
          throw Object.assign(new Error('missing'), { status: 404 });
        }
        return { kind: 'purchase', user_id: userId, sku_id: option.sku_id, idempotency_key: idempotencyKey, response };
      },
      async purchase({ userId, idempotencyKey, skuId }) {
        assert.equal(userId, `ai_${buyer.id}`);
        assert.equal(skuId, option.sku_id);
        submitted.push(idempotencyKey);
        const response = stored.get(idempotencyKey) ?? {
          status: 'READY', idempotency_key: idempotencyKey, purchase_url: 'https://pay.example.test/mock',
          expire_time: '2090-01-01T00:00:00Z', charging_option: wrongPrice ? { ...option, quota_amount: 149 } : option,
        };
        stored.set(idempotencyKey, response);
        if (dropResponse) throw new Error('mock response lost');
        return response;
      },
      async transactionQuery({ user_id, idempotency_key }) {
        return { user_id, idempotency_key, project_id: wrongProject ? 'wrong-project' : projectId, status,
          trade_no: 'mock-trade', checked_at: new Date(Date.now() + 1_000).toISOString(), status_source: 'mock' };
      },
    },
  };
  const service = new AiPointPurchaseService(db, { checkoutContext: async () => checkout });
  const input = { clientOrderId: randomUUID(), skuId: offer.skuId, quoteVersion: offer.quoteVersion };
  checkout.checkoutEnabled = false;
  await assert.rejects(service.start(buyer.id, input), /购点暂未开放/);
  checkout.checkoutEnabled = true;
  await assert.rejects(service.start(buyer.id, { ...input, quoteVersion: 'different' }), error => {
    assert.equal(error.getStatus(), 409);
    assert.equal(error.getResponse().code, 'AI_POINT_PURCHASE_QUOTE_CHANGED');
    return true;
  });
  await assert.rejects(service.start(other.id, input), /未开通/);
  assert.equal(await db.aiPointPurchase.count(), 0);

  dropResponse = true;
  raceMissingLookup = true;
  const attempts = await Promise.all([service.start(buyer.id, input), service.start(buyer.id, input)]);
  raceMissingLookup = false;
  assert(attempts.every(attempt => ['CREATING', 'PENDING'].includes(attempt.status)));
  assert.equal(concurrentLookups, 2);
  assert.equal(await db.aiPointPurchase.count(), 1);
  assert.equal(submitted.length, 1);
  const remoteAttempts = submitted.length;
  await assert.rejects(service.status(other.id, input.clientOrderId), /购点订单不存在/);
  await assert.rejects(service.start(buyer.id, { ...input, quoteVersion: 'different' }), /已用于另一笔/);
  checkout.packages = [];
  checkout.checkoutEnabled = false;
  await assert.rejects(service.start(buyer.id, { ...input, clientOrderId: randomUUID() }), /购点暂未开放/);
  const pending = await service.status(buyer.id, input.clientOrderId);
  assert.equal(pending.purchaseUrl, 'https://pay.example.test/mock');
  assert.deepEqual([pending.amountFen, pending.points], [500, 150]);
  assert.equal(submitted.length, remoteAttempts);
  status = 'PAID';
  const paid = await service.status(buyer.id, input.clientOrderId);
  assert.deepEqual([paid.status, paid.purchaseUrl], ['PAID', null]);
  status = 'REFUNDED';
  assert.equal((await service.status(buyer.id, input.clientOrderId)).status, 'REFUNDED');

  dropResponse = false;
  checkout.checkoutEnabled = true;
  checkout.packages = [offer];
  wrongPrice = true;
  const mismatch = await service.start(buyer.id, { ...input, clientOrderId: randomUUID() });
  assert.deepEqual([mismatch.status, mismatch.purchaseUrl], ['REVIEW', null]);
  wrongPrice = false;
  const fresh = await service.start(buyer.id, { ...input, clientOrderId: randomUUID() });
  wrongProject = true;
  assert.equal((await service.status(buyer.id, fresh.clientOrderId)).status, 'REVIEW');
  assert.equal((await db.aiPointAccount.findUniqueOrThrow({ where: { userId: buyer.id } })).available, 8);
  assert.equal(await db.aiPointLedger.count(), 0);
  console.log('PASS: simulated purchase retries, quote snapshots, ownership, receipt checks and gift balance isolation');

  const previousFlag = process.env.AI_OPCPAY_PAID_CHAT_ENABLED;
  const originalFetch = global.fetch;
  process.env.AI_OPCPAY_PAID_CHAT_ENABLED = 'true';
  try {
    const points = new AiPointsService(db);
    const root = await db.user.create({ data: { username: 'paid-chat-root', email: 'paid-chat-root@example.test', role: 'ROOT', passwordHash: 'test-only' } });
    const price = await points.setPrice(root, 'mock-chat', 'CHAT', 10);
    const debits = [];
    const receipts = new Map();
    let visibleReceipt = false;
    let malformed = false;
    let auditAllowed = true;
    let modelCalls = 0;
    const paidContext = {
      paidChatEnabled: true,
      balanceEnabled: true,
      receiptLookupEnabled: true,
      projectId,
      client: {
        async access(userId) {
          assert.equal(userId, `ai_${buyer.id}`);
          return { quota_unit: 'POINT', remaining: 150, requires_consumption: true, access_granted: true };
        },
        async consumption(userId, key) {
          assert.equal(userId, `ai_${buyer.id}`);
          if (!visibleReceipt || !receipts.has(key)) throw Object.assign(new Error('missing'), { status: 404 });
          return receipts.get(key);
        },
        async consume({ userId, idempotencyKey, amount }) {
          assert.equal(userId, `ai_${buyer.id}`);
          assert.equal(amount, 10);
          debits.push(idempotencyKey);
          const receipt = { status: 'SUCCEEDED', confirmed: true, idempotency_key: idempotencyKey,
            quota_unit: malformed ? 'COUNT' : 'POINT', consumed: amount, consume_order_id: `receipt-${debits.length}` };
          receipts.set(idempotencyKey, receipt);
          if (!visibleReceipt) throw new Error('response lost');
          return receipt;
        },
      },
    };
    const paid = new AiPaidChatService({ checkoutContext: async () => paidContext }, points);
    const chat = new AiBilledChatService({ getRawConfigForStream: async () => ({ enabled: true, apiKey: 'mock',
      modelName: 'mock-chat', maxTokens: 100, temperature: 0, apiBase: 'https://model.example.test/v1' }) }, points, paid);
    global.fetch = async () => {
      const content = ++modelCalls % 2 ? '这是通过审核前暂存的回复。' : JSON.stringify({ decision: auditAllowed ? 'ALLOW' : 'BLOCK' });
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] });
    };
    const request = () => ({ clientMessageId: randomUUID(), pointSource: 'PAID', priceVersion: price.version,
      messages: [{ role: 'user', content: '怎样练习接发球？' }] });
    assert.equal((await chat.quote(buyer.id)).paidAvailable, 150);
    auditAllowed = false;
    await assert.rejects(chat.reply(buyer.id, request()), /审核/);
    assert.equal(debits.length, 0);
    auditAllowed = true;
    const conversation = await points.createConversation(buyer.id);
    const turn = { ...request(), conversationId: conversation.id };
    const pendingDebit = await chat.reply(buyer.id, turn);
    assert.deepEqual([pendingDebit.paymentStatus, pendingDebit.charged, pendingDebit.text], ['PENDING', 0, null]);
    assert.equal((await chat.quote(buyer.id, conversation.id)).pendingPaidChat.messageId, turn.clientMessageId);
    const otherQuote = await chat.quote(buyer.id);
    assert.equal(otherQuote.pendingPaidChat, null);
    assert.equal(otherQuote.hasPendingPaidChat, true);
    await assert.rejects(points.deleteConversation(buyer.id, conversation.id), /待核销/);
    await assert.rejects(chat.reply(buyer.id, { ...turn, conversationId: undefined }), /消息编号已用于不同请求/);
    assert.equal((await chat.cancel(buyer.id, turn.clientMessageId)).paymentStatus, 'PENDING');
    assert.equal((await chat.recover(buyer.id, turn.clientMessageId, true)).paymentStatus, 'PENDING');
    assert.equal(debits.length, 1);
    await assert.rejects(chat.recover(other.id, turn.clientMessageId), /聊天请求不存在/);
    paidContext.paidChatEnabled = false;
    const pausedQuote = await chat.quote(buyer.id);
    assert.equal(pausedQuote.paidAvailable, 150);
    assert.equal(pausedQuote.paidChatEnabled, false);
    await assert.rejects(chat.reply(buyer.id, request()), /付费点数暂不可用于聊天/);
    await db.aiPointRequest.updateMany({ where: { userId: buyer.id, messageId: turn.clientMessageId }, data: { paidAttemptAt: new Date(Date.now() - 70_000) } });
    assert.equal((await chat.recover(buyer.id, turn.clientMessageId, true)).paymentStatus, 'PENDING');
    assert.equal(debits.length, 1);
    visibleReceipt = true;
    const recovered = await chat.recover(buyer.id, turn.clientMessageId);
    assert.deepEqual([recovered.status, recovered.charged, recovered.text], ['SETTLED', 10, '这是通过审核前暂存的回复。']);
    assert.deepEqual(await chat.reply(buyer.id, turn), recovered);
    paidContext.paidChatEnabled = true;
    assert.equal(modelCalls, 4);
    assert.equal(debits.length, 1);
    malformed = true;
    const review = await chat.reply(buyer.id, request());
    assert.deepEqual([review.paymentStatus, review.charged, review.text], ['REVIEW', 0, null]);
    assert.equal(debits.length, 2);
    assert.equal((await db.aiPointAccount.findUniqueOrThrow({ where: { userId: buyer.id } })).available, 8);
    assert.equal(await db.aiPointLedger.count(), 0);
    console.log('PASS: paid chat waits for a matching receipt, recovers uncertain debits, and preserves gift points');
  } finally {
    global.fetch = originalFetch;
    if (previousFlag === undefined) delete process.env.AI_OPCPAY_PAID_CHAT_ENABLED;
    else process.env.AI_OPCPAY_PAID_CHAT_ENABLED = previousFlag;
  }

  const env = process.env;
  process.env = { ...env, NODE_ENV: 'test', AI_OPCPAY_API_KEY: 'mock-ai-key', opcpay_api_key: 'mock-registration-key',
    AI_OPCPAY_PROJECT_ID: projectId, AI_OPCPAY_CATALOG_ENABLED: 'true', AI_OPCPAY_PURCHASE_ENABLED: 'true',
    AI_OPCPAY_POINTS_PER_YUAN: '30', AI_OPCPAY_POINT_SKUS: option.sku_id };
  try {
    let currentProduct = { ...product, project_id: projectId };
    class MockCatalog extends AiPointCatalogService {
      async connect() {
        return { ...checkout.client,
          purchase: async params => ({ ...await checkout.client.purchase(params), charging_option: currentProduct.charging_options[0] }),
          product: async () => currentProduct, capabilities: async () => ({
          provider_configured: true, capabilities: { purchase_entry: true, entitlement_query: true, consumption: true,
            purchase_request_query: true, transaction_query: true },
        }) };
      }
    }
    const catalog = new MockCatalog(db);
    const orders = new AiPointPurchaseService(db, catalog);
    assert.equal((await catalog.exchangeRates()).pointsPerYuan, 30);
    assert.equal((await catalog.previewExchangeRate(40)).packages[0].matched, false);
    await assert.rejects(catalog.publishExchangeRate(buyer.id, 40, 0, projectId), /尚未同步/);
    currentProduct = { ...currentProduct, charging_options: [{ ...option, quota_amount: 200, price_version: 2 }] };
    assert.equal((await catalog.catalog()).purchaseEnabled, false);
    assert.equal((await catalog.previewExchangeRate(40)).packages[0].matched, true);
    const waitingInput = { ...input, clientOrderId: randomUUID() };
    await db.aiPointPurchase.create({ data: { userId: buyer.id, clientOrderId: waitingInput.clientOrderId, projectId, ...offer } });
    let reportLookupStarted;
    let resumeLookup;
    const lookupStarted = new Promise(resolve => { reportLookupStarted = resolve; });
    const lookupCanFinish = new Promise(resolve => { resumeLookup = resolve; });
    const waitingService = new AiPointPurchaseService(db, { checkoutContext: async () => ({
      ...checkout,
      client: { ...checkout.client, async purchaseQuery() {
        reportLookupStarted();
        await lookupCanFinish;
        throw Object.assign(new Error('missing'), { status: 404 });
      } },
    }) });
    const submittedBefore = submitted.length;
    const waiting = waitingService.start(buyer.id, waitingInput);
    let timer;
    let publications;
    try {
      await Promise.race([lookupStarted, waiting.then(() => { throw new Error('lookup did not start'); }), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('lookup timed out')), 5000);
      })]);
      publications = await Promise.allSettled([
        catalog.publishExchangeRate(buyer.id, 40, 0, projectId),
        catalog.publishExchangeRate(buyer.id, 40, 0, projectId),
      ]);
    } finally {
      clearTimeout(timer);
      resumeLookup();
    }
    const waitingResult = await waiting;
    assert.deepEqual([waitingResult.status, waitingResult.verified, waitingResult.purchaseUrl], ['QUOTE_EXPIRED', true, null]);
    assert.equal((await orders.status(buyer.id, waitingInput.clientOrderId)).status, 'QUOTE_EXPIRED');
    assert.equal(submitted.length, submittedBefore);

    const attemptedId = randomUUID();
    await db.aiPointPurchase.create({ data: {
      userId: buyer.id, clientOrderId: attemptedId, projectId, ...offer, purchaseAttemptAt: new Date(),
    } });
    const attemptedResult = await orders.status(buyer.id, attemptedId);
    assert.deepEqual([attemptedResult.status, attemptedResult.verified, attemptedResult.purchaseUrl], ['CREATING', false, null]);
    assert.equal(submitted.length, submittedBefore);
    assert.equal(publications.filter(item => item.status === 'fulfilled').length, 1);
    assert.match(publications.find(item => item.status === 'rejected').reason.message, /兑换比例已变化/);
    const { records } = await catalog.exchangeRates();
    assert.equal(records.length, 1);
    assert.deepEqual([records[0].version, records[0].previousPoints, records[0].pointsPerYuan, records[0].operatorId], [1, 30, 40, buyer.id]);
    assert(records[0].effectiveAt instanceof Date);
    const [newOffer] = (await catalog.catalog()).packages;
    assert.deepEqual([newOffer.amountFen, newOffer.points, newOffer.exchangeVersion], [500, 200, 1]);
    await assert.rejects(orders.start(buyer.id, { ...input, clientOrderId: randomUUID() }), /报价已变化/);
    const old = await orders.status(buyer.id, input.clientOrderId);
    assert.deepEqual([old.status, old.amountFen, old.points], ['REFUNDED', 500, 150]);
    const originalOrder = await db.aiPointPurchase.findFirstOrThrow({ where: { userId: buyer.id, clientOrderId: input.clientOrderId } });
    assert.deepEqual([originalOrder.exchangeVersion, originalOrder.pointsPerYuan], [0, 30]);
    const staleCatalog = new AiPointPurchaseService(db, { checkoutContext: async () => checkout });
    await assert.rejects(staleCatalog.start(buyer.id, { ...input, clientOrderId: randomUUID() }), /报价已变化/);
    const newInput = { clientOrderId: randomUUID(), skuId: newOffer.skuId, quoteVersion: newOffer.quoteVersion };
    const newOrder = await orders.start(buyer.id, newInput);
    assert.deepEqual([newOrder.status, newOrder.amountFen, newOrder.points], ['PENDING', 500, 200]);
    const savedNewOrder = await db.aiPointPurchase.findFirstOrThrow({ where: { userId: buyer.id, clientOrderId: newInput.clientOrderId } });
    assert.deepEqual([savedNewOrder.exchangeVersion, savedNewOrder.pointsPerYuan, savedNewOrder.priceVersion], [1, 40, 2]);
    console.log('PASS: versioned exchange rates require matching SKUs, serialize publication and preserve original order terms');
  } finally { process.env = env; }
}

run().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => db.$disconnect());
