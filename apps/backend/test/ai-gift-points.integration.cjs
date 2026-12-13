// Run only against a disposable MariaDB instance reachable by its local socket.
require('ts-node/register/transpile-only');
const assert = require('node:assert/strict');
const { PrismaClient } = require('@prisma/client');
const { PrismaMariaDb } = require('@prisma/adapter-mariadb');
const { randomUUID, createHash } = require('node:crypto');
const { CheckInService } = require('../src/check-in/check-in.service');
const { SchedulingService } = require('../src/scheduling/scheduling.service');
const { AiPointsService } = require('../src/ai-chat/ai-points.service');
const { AiBilledChatService } = require('../src/ai-chat/ai-billed-chat.service');
const { AiBilledEventService } = require('../src/ai-chat/ai-billed-event.service');
const { AiPaidChatService } = require('../src/ai-chat/ai-paid-chat.service');
const { AiChatController } = require('../src/ai-chat/ai-chat.controller');
const { AiTournamentDraftService } = require('../src/ai-chat/ai-tournament-draft.service');
const { TournamentsService } = require('../src/tournaments/tournaments.service');
const socketPath = process.env.AI_POINTS_TEST_SOCKET;
assert.match(socketPath ?? '', /^\/tmp\/yd-ai-db\.[A-Za-z0-9]+\/maria\.sock$/);
const db = new PrismaClient({ adapter: new PrismaMariaDb({ socketPath, user: 'root', database: 'yd_ai_test' }) });
const points = new AiPointsService(db);
const user = (username, role) => db.user.create({ data: { username, role, email: `${username}@example.test`, passwordHash: 'test-only' } });

async function run() {
  const root = await user('root-points-test', 'ROOT');
  const account = await user('admin-points-test', 'ADMIN');
  const other = await user('other-points-test', 'ADMIN');
  const modelId = 'mock-model';
  const feature = 'EVENT_QUERY';
  const base = { userId: account.id, modelId, feature, fingerprint: 'a'.repeat(64) };
  const reserve = (version, messageId = randomUUID(), fields = {}) => points.reserve({ ...base, ...fields, messageId, version });
  // Advance only this fixture's limiter window between independent scenarios.
  const advanceWindow = () => db.$executeRaw`UPDATE AiPointRequest SET createdAt = DATE_SUB(createdAt, INTERVAL 61 SECOND) WHERE userId = ${account.id}`;
  const balance = async (available, reserved) => {
    const row = await db.aiPointAccount.findUnique({ where: { userId: account.id } });
    assert.deepEqual([row.available, row.reserved], [available, reserved]);
  };

  const initial = await points.quote(account.id, modelId, feature);
  assert.deepEqual([initial.enabled, initial.available, initial.quote, initial.paidAvailable, initial.purchaseEnabled], [false, 0, null, null, false]);
  await assert.rejects(points.adjust(account, other.id, 10, true, 'test'), /仅超级管理员/);
  await assert.rejects(points.setPrice(account, modelId, feature, 3), /仅超级管理员/);
  await assert.rejects(points.listPrices(account, modelId), /仅超级管理员/);
  await assert.rejects(points.searchAccounts(account, 'points-test'), /仅超级管理员/);
  await assert.rejects(points.accountDetails(account, other.id), /仅超级管理员/);
  const found = await points.searchAccounts(root, `  ${account.username}  `);
  assert.deepEqual(found, [{ id: account.id, username: account.username, role: 'ADMIN' }]);
  assert.deepEqual(await points.searchAccounts(root, account.id), found);
  await assert.rejects(points.searchAccounts(root, '   '), /账号名称/);
  await assert.rejects(points.accountDetails(root, 'unknown-account'), /账号不存在/);
  assert.deepEqual(await points.accountDetails(root, account.id), {
    user: { ...found[0], status: 'ACTIVE' }, enabled: false, available: 0, reserved: 0, ledger: [],
  });
  await points.adjust(root, account.id, 10, true, '测试发放');
  await balance(10, 0);
  const details = await points.accountDetails(root, account.id);
  assert.equal(details.available, 10);
  assert.equal(details.enabled, true);
  assert(details.ledger.some((entry) => entry.operation === 'GRANT' && entry.operatorId === root.id && entry.reason === '测试发放'));
  assert(details.ledger.every((entry) => entry.userId === account.id));
  await assert.rejects(reserve(randomUUID()), (error) => error.getResponse().code === 'AI_PRICE_UNAVAILABLE');
  const stale = await points.setPrice(root, modelId, feature, 2);
  const price = await points.setPrice(root, modelId, feature, 3);
  assert.deepEqual(await points.listPrices(root, modelId), [{ feature, points: 3, updatedAt: price.updatedAt }]);
  assert.deepEqual(await points.listPrices(root, 'another-model'), []);
  await assert.rejects(reserve(stale.version), (error) => error.getResponse().code === 'AI_PRICE_CHANGED');
  await balance(10, 0);

  const messageId = randomUUID();
  const duplicate = await Promise.all([reserve(price.version, messageId), reserve(price.version, messageId)]);
  assert.equal(duplicate.filter(({ replay }) => !replay).length, 1);
  assert.equal(duplicate[0].request.id, duplicate[1].request.id);
  await balance(7, 3);
  await assert.rejects(reserve(price.version, messageId, { fingerprint: 'b'.repeat(64) }), /消息编号/);
  await assert.rejects(reserve(price.version), /已有一轮/);
  await assert.rejects(points.adjust(root, account.id, -8, undefined, '超过可用余额'), /仅可扣回/);
  const requestId = duplicate[0].request.id;
  await assert.rejects(points.settle(other.id, requestId, { kind: 'missing' }), /点数请求不存在/);
  await Promise.all([points.settle(account.id, requestId, { kind: 'missing' }), points.settle(account.id, requestId, { kind: 'missing' })]);
  await points.release(account.id, requestId, '已完成');
  await balance(7, 0);
  assert.equal((await reserve(price.version, messageId)).request.status, 'SETTLED');

  const next = await reserve(price.version);
  await points.adjust(root, account.id, 0, false, '测试禁用');
  await assert.rejects(points.settle(account.id, next.request.id, { kind: 'missing' }), /未开通/);
  await Promise.all([points.release(account.id, next.request.id, '测试失败'), points.release(account.id, next.request.id, '测试失败')]);
  await balance(7, 0);
  await points.adjust(root, account.id, -5, true, '测试扣回');
  await assert.rejects(reserve(price.version), (error) => error.getResponse().code === 'AI_POINTS_INSUFFICIENT');
  await points.adjust(root, account.id, 3, undefined, '测试补发');
  const expiring = await reserve(price.version);
  await db.aiPointRequest.update({ where: { id: expiring.request.id }, data: { expiresAt: new Date(0) } });
  await points.quote(account.id, modelId, feature);
  await balance(5, 0);
  assert.equal((await db.aiPointRequest.findUnique({ where: { id: expiring.request.id } })).status, 'RELEASED');
  const ledger = await points.history(account.id);
  assert.equal(ledger.filter((row) => row.operation === 'RESERVE').length, 3);
  assert.equal(ledger.filter((row) => row.operation === 'SETTLE').length, 1);
  assert.equal(ledger.filter((row) => row.operation === 'RELEASE').length, 2);
  assert.equal((await points.history(other.id)).length, 0);
  console.log('PASS: grant/revoke, ROOT-only configuration, stale quote, concurrent idempotency, settlement, release, expired lease and isolation');

  const drafts = new AiTournamentDraftService(db, new TournamentsService(db, {}));
  const candidate = {
    name: '积分联动测试赛', organizer: '测试羽协', includeTeamCompetition: false,
    startDate: '2035-06-08T00:00:00+08:00', endDate: '2035-06-08T23:59:59+08:00',
    registrationStartDate: '2035-06-01T09:00:00+08:00', registrationEndDate: '2035-06-07T18:00:00+08:00',
    venueNames: ['1号场'], customGroups: [{ name: '测试组', eventTypes: ['MENS_SINGLES'] }],
  };
  const key = randomUUID(), turn = { id: randomUUID(), text: '帮我创建一场羽毛球比赛' };
  const winning = await reserve(price.version);
  const abort = new AbortController();
  const submit = (onCreate, draftKey = key) => drafts.advance(draftKey, turn, account, async () => candidate, async () => true, abort.signal, onCreate);
  const saved = await submit((tx, tournamentId) => points.settleInTransaction(tx, account.id, winning.request.id, { kind: 'created', tournamentId }));
  assert.equal(saved.status, 'PENDING');
  assert.equal(saved.isPublished, false);
  assert.equal((await db.aiPointRequest.findUniqueOrThrow({ where: { id: winning.request.id } })).status, 'SETTLED');
  assert.equal((await submit(() => { throw new Error('Replay must not settle'); })).tournamentId, saved.tournamentId);
  await points.adjust(root, account.id, 5, undefined, '测试事务回滚');
  const failing = await reserve(price.version);
  await assert.rejects(submit(async (tx, tournamentId) => {
    await points.settleInTransaction(tx, account.id, failing.request.id, { kind: 'created', tournamentId });
    throw new Error('模拟提交失败');
  }, randomUUID()), /模拟提交失败/);
  assert.equal(await db.tournament.count({ where: { name: candidate.name } }), 1);
  assert.equal((await db.aiPointRequest.findUniqueOrThrow({ where: { id: failing.request.id } })).status, 'RESERVED');
  await points.release(account.id, failing.request.id, '测试回滚后退回');
  await balance(7, 0);
  console.log('PASS: creation and settlement are atomic; replay keeps the existing tournament');

  await advanceWindow();
  const chatPrice = await points.setPrice(root, modelId, 'CHAT', 2);
  const rates = { inputRate: '2', cachedRate: '0.5', outputRate: '4' };
  await assert.rejects(points.setModelCostRate(account, 'mock', modelId, rates), /仅超级管理员/);
  await assert.rejects(points.modelCostRate(account, 'mock', modelId), /仅超级管理员/);
  assert.equal((await points.modelCostRate(root, 'mock', modelId)).rate, null);
  const firstRate = await points.setModelCostRate(root, 'mock', modelId, rates);
  assert.equal((await points.modelCostRate(root, 'unrelated', modelId)).rate, null);
  const chat = new AiBilledChatService({ getRawConfigForStream: async () => ({
    enabled: true, apiKey: 'test-only', apiBase: 'https://provider.example.test/v1',
    provider: 'mock', modelName: modelId, maxTokens: 1200, temperature: 0.4,
  }) }, points);
  const chatRequest = () => ({ clientMessageId: randomUUID(), priceVersion: chatPrice.version,
    messages: [{ role: 'user', content: '双打接发球怎样站位？' }] });
  const answer = '接发时保持重心略向前，先看发球员的拍面。';
  const complete = (text, usage) => Response.json({ choices: [{ finish_reason: 'stop', message: { content: text } }], usage });
  const originalFetch = global.fetch;
  try {
    let calls = 0;
    global.fetch = async (url) => {
      assert.equal(url, 'https://provider.example.test/v1/chat/completions');
      if (++calls === 1) {
        const nextRate = await points.setModelCostRate(root, 'mock', modelId, { ...rates, inputRate: '8' });
        assert.notEqual(nextRate.rate.version, firstRate.rate.version);
        return complete(answer, { prompt_tokens: 80, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 32 } });
      }
      return complete('{"decision":"ALLOW"}', { prompt_tokens: 110, completion_tokens: 6, total_tokens: 116, prompt_cache_hit_tokens: 0 });
    };
    const first = chatRequest();
    const settled = await chat.reply(account.id, first);
    assert.deepEqual(settled, { messageId: first.clientMessageId, status: 'SETTLED', charged: 2, text: answer });
    assert.deepEqual(await chat.reply(account.id, first), settled);
    assert.deepEqual(await chat.cancel(account.id, first.clientMessageId), settled);
    assert.deepEqual(await points.chatThread(account.id), [{ messageId: first.clientMessageId, question: first.messages[0].content, text: answer }]);
    assert.deepEqual(await points.chatThread(other.id), []);
    await assert.rejects(chat.recover(other.id, first.clientMessageId), /聊天请求不存在/);
    await balance(5, 0);
    assert.equal(calls, 2);

    let started;
    const modelStarted = new Promise((resolve) => { started = resolve; });
    global.fetch = (_url, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(new DOMException('Stopped', 'AbortError')), { once: true });
      started();
    });
    const second = chatRequest();
    const stopped = assert.rejects(chat.reply(account.id, second), { name: 'AbortError' });
    await modelStarted;
    assert.deepEqual(await chat.recover(account.id, second.clientMessageId), { messageId: second.clientMessageId, status: 'RESERVED', charged: 0, text: null });
    assert.deepEqual(await chat.cancel(account.id, second.clientMessageId), { messageId: second.clientMessageId, status: 'RELEASED', charged: 0, text: null });
    await stopped;
    await balance(5, 0);
    await assert.rejects(points.recentModelCalls(account), /仅超级管理员/);
    const callsForAccount = (await points.recentModelCalls(root)).filter(call => call.request.userId === account.id);
    assert.equal(callsForAccount.length, 3);
    const generated = callsForAccount.find(call => call.phase === 'GENERATE' && call.outcome === 'COMPLETE');
    const audited = callsForAccount.find(call => call.phase === 'AUDIT');
    const stoppedCall = callsForAccount.find(call => call.outcome === 'CANCELLED');
    assert.deepEqual([generated.inputTokens, generated.outputTokens, generated.cachedTokens, generated.totalTokens], [80, 20, 32, 100]);
    assert.deepEqual([audited.totalTokens, audited.cachedTokens, audited.request.id], [116, 0, generated.request.id]);
    assert.equal(generated.estimatedCostCny, '0.000192000000');
    assert.equal(audited.estimatedCostCny, '0.000244000000');
    assert.equal(stoppedCall.estimatedCostCny, null);
    assert.equal((await db.aiPointRequest.findUniqueOrThrow({ where: { id: generated.request.id } })).costRateSnapshot.version, firstRate.rate.version);
    assert.equal(stoppedCall.totalTokens, null);
    assert.equal(stoppedCall.request.status, 'RELEASED');
    assert(callsForAccount.every(call => !Object.hasOwn(call.request, 'result') && !Object.hasOwn(call.request, 'fingerprint')));
  } finally { global.fetch = originalFetch; }
  console.log('PASS: billed chat uses the real gift ledger, recovers only for its owner and releases on cancellation');

  await advanceWindow();
  const checkIn = new CheckInService(db, { publicDataChanges: { subscribe() {} } });
  const scheduling = new SchedulingService(db);
  const event = new AiBilledEventService(db, { getRawConfigForStream: async () => ({
    enabled: true, apiKey: 'test-only', apiBase: 'https://provider.example.test/v1', modelName: modelId,
  }) }, points, checkIn, scheduling);
  const eventRequest = (tournamentId = saved.tournamentId) => ({ tournamentId, clientMessageId: randomUUID(), priceVersion: price.version,
    messages: [{ role: 'user', content: '本赛事有哪些单项？' }] });
  const initialRequest = eventRequest();
  try {
    let calls = 0;
    global.fetch = async (url, options) => {
      assert.equal(url, 'https://provider.example.test/v1/chat/completions');
      const body = JSON.parse(options.body);
      assert.equal(body.tools, undefined);
      assert(!options.body.includes(candidate.name));
      assert(!options.body.includes(saved.tournamentId));
      return complete(++calls === 1 ? '{"tool":"overview","eventType":null}' : '{"decision":"ALLOW"}');
    };
    assert((await event.list(account.id)).some(({ id }) => id === saved.tournamentId));
    assert(!(await event.list(other.id)).some(({ id }) => id === saved.tournamentId));
    await assert.rejects(event.quote(other.id, saved.tournamentId), /赛事不存在或无权访问/);
    await assert.rejects(event.reply(other.id, initialRequest), /赛事不存在或无权访问/);
    await assert.rejects(event.cancel(account.id, winning.request.messageId), /赛事查询不存在/);
    assert.equal(calls, 0);
    const response = await event.reply(account.id, initialRequest);
    assert.equal(response.charged, 3);
    assert.match(response.text, /单项：男单/);
    assert.deepEqual(await event.reply(account.id, initialRequest), response);
    assert.equal(calls, 2);
    await assert.rejects(event.recover(other.id, initialRequest.clientMessageId), /赛事查询不存在/);
    await balance(2, 0);

    await points.adjust(root, account.id, 4, undefined, '测试赛事问答');
    await db.user.update({ where: { id: account.id }, data: { permissions: ['PLAYERS'] } });
    await assert.rejects(event.recover(account.id, initialRequest.clientMessageId), /没有此项赛事查询权限/);
    global.fetch = async () => complete('{"tool":"overview","eventType":null}');
    await assert.rejects(event.reply(account.id, eventRequest()), /没有对应查询权限/);
    await balance(6, 0);
    await db.user.update({ where: { id: account.id }, data: { permissions: ['TOURNAMENTS'] } });
    let review = false;
    global.fetch = async () => {
      if (!review) { review = true; return complete('{"tool":"overview","eventType":null}'); }
      await db.tournament.update({ where: { id: saved.tournamentId }, data: { submittedById: other.id } });
      return complete('{"decision":"ALLOW"}');
    };
    const revoked = eventRequest();
    await assert.rejects(event.reply(account.id, revoked), /赛事不存在或无权访问/);
    const stored = await db.aiPointRequest.findUniqueOrThrow({ where: { userId_messageId: { userId: account.id, messageId: revoked.clientMessageId } } });
    assert.equal(stored.status, 'RELEASED');
    assert.equal(stored.result, null);
    await assert.rejects(event.recover(account.id, initialRequest.clientMessageId), /赛事不存在或无权访问/);
    await balance(6, 0);
  } finally { global.fetch = originalFetch; }
  console.log('PASS: event query is scoped before model calls, billed once, and rechecks permission on recovery and ownership before settlement');

  await db.tournament.update({ where: { id: saved.tournamentId }, data: { submittedById: account.id } });
  await db.user.update({ where: { id: account.id }, data: { permissions: ['SCORING'] } });
  const singles = await db.event.findFirstOrThrow({ where: { tournamentId: saved.tournamentId, type: 'MENS_SINGLES' } });
  const players = await Promise.all(['甲测试', '乙测试'].map((name) => db.player.create({ data: { name, affiliation: '测试单位' } })));
  const entrants = await Promise.all(players.map((player) => db.registration.create({ data: { eventId: singles.id, player1Id: player.id, status: 'APPROVED' } })));
  const createMatch = (matchNo, overrides = {}) => db.match.create({ data: {
    eventId: singles.id, round: '测试轮', roundNo: 0, matchNo, scheduledAt: new Date('2035-06-07T16:00:00Z'),
    side1Id: entrants[0].id, side2Id: entrants[1].id, ...overrides,
  } });
  const both = await createMatch(1);
  const one = await createMatch(2);
  await createMatch(3);
  await createMatch(4, { side2Id: null });
  await createMatch(5, { status: 'COMPLETED' });
  await createMatch(6, { scheduledAt: null });
  await createMatch(7, { scheduledAt: new Date('2035-06-07T15:59:59Z') });
  const keyOf = (index) => createHash('sha256').update(JSON.stringify([entrants[index].id, players[index].id])).digest('hex');
  await db.matchCheckIn.createMany({ data: [[both.id, 1, keyOf(0)], [both.id, 2, keyOf(1)], [one.id, 1, keyOf(0)], [one.id, 2, 'stale-entrant-key']]
    .map(([matchId, side, entrantKey]) => ({ matchId, side, entrantKey, checkedAt: new Date(), actorId: account.id })) });
  const requestCheckIn = (content = '2035-06-08 男单待开赛场次签到情况') => ({ ...eventRequest(), messages: [{ role: 'user', content }] });
  try {
    let called = 0;
    global.fetch = async (_url, options) => {
      const { messages } = JSON.parse(options.body);
      const input = JSON.parse(messages[1].content);
      assert.deepEqual(input.tools, ['checkin']);
      assert.equal(input.date, '2035-06-08');
      assert(!options.body.includes('甲测试') && !options.body.includes(both.id));
      return complete(++called === 1 ? '{"tool":"checkin","eventType":"MENS_SINGLES"}' : '{"decision":"ALLOW"}');
    };
    await assert.rejects(event.reply(account.id, requestCheckIn('6月8日男单签到几场？')), /明确的签到日期/);
    assert.equal(called, 0);
    const request = requestCheckIn();
    const result = await event.reply(account.id, request);
    assert.equal(result.charged, 3);
    assert.match(result.text, /计划开赛日期 2035-06-08（北京时间） · 男单/);
    assert.match(result.text, /待开赛 4 场：双方已签到 1 场；单方已签到 1 场；双方未签到 1 场；选手待定 1 场/);
    assert.match(result.text, /另有 1 场/);
    assert.equal(called, 2);
    await balance(3, 0);
    await db.user.update({ where: { id: account.id }, data: { permissions: ['PLAYERS'] } });
    await assert.rejects(event.recover(account.id, request.clientMessageId), /没有此项赛事查询权限/);
    await assert.rejects(event.reply(account.id, requestCheckIn()), /没有签到查询权限/);
    assert.equal(called, 2);
    await balance(3, 0);
  } finally { global.fetch = originalFetch; }
  console.log('PASS: check-in agrees with the staff board, including China midnight, stale check-ins, pending entrants and permission revocation');

  await db.user.update({ where: { id: account.id }, data: { permissions: ['SCHEDULING'] } });
  const team = await db.teamCompetition.create({ data: { tournamentId: saved.tournamentId, name: '团体测试' } });
  const teamMatch = await db.teamMatch.create({ data: { teamCompetitionId: team.id, round: '测试轮', roundNo: 0, matchNo: 1 } });
  const createTeamSubmatch = async (eventType, sortOrder) => {
    const item = await db.teamCompetitionItem.create({ data: { teamCompetitionId: team.id, eventType, sortOrder } });
    return createMatch(10 + sortOrder, { eventId: null, teamMatchId: teamMatch.id, teamCompetitionItemId: item.id, status: 'LIVE' });
  };
  await createTeamSubmatch('MENS_SINGLES', 1);
  await createTeamSubmatch('MENS_DOUBLES', 2);
  await createMatch(13, { status: 'CANCELLED' });
  await createMatch(14, { status: 'COMPLETED', winnerSide: 1, side2Id: null });
  await createMatch(15, { status: 'COMPLETED', winnerSide: 1, forfeitedSide: 2 });
  await createMatch(16, { scheduledAt: new Date('2035-06-08T16:00:00Z') });
  const scheduleRequest = (content) => ({ ...eventRequest(), messages: [{ role: 'user', content }] });
  try {
    let called = 0;
    global.fetch = async (_url, options) => {
      const input = JSON.parse(JSON.parse(options.body).messages[1].content);
      assert.deepEqual(input.tools, ['schedule']);
      assert.equal(input.date, '2035-06-08');
      return complete(++called === 1 ? '{"tool":"schedule","eventType":"MENS_SINGLES"}' : '{"decision":"ALLOW"}');
    };
    await assert.rejects(event.reply(account.id, scheduleRequest('2035-06-08以来男单还有几场？')), /明确的查询日期/);
    assert.equal(called, 0);
    const request = scheduleRequest('2035-06-08计划开赛的男单还有多少场没打完？');
    const result = await event.reply(account.id, request);
    assert.equal(result.charged, 3);
    assert.match(result.text, /计划开赛日期：2035-06-08（北京时间）；已生成 9 场/);
    assert.match(result.text, /未完赛 5 场（待开赛 4 场，进行中 1 场）；正常完赛 1 场；取消 1 场；轮空 1 场；弃权 1 场/);
    assert.match(result.text, /完成率：16\.7%/);
    assert.match(result.text, /另有 1 场待开赛、未定时间/);
    assert.deepEqual(await event.reply(account.id, request), result);
    assert.equal(called, 2);
    await balance(0, 0);
    await db.user.update({ where: { id: account.id }, data: { permissions: ['SCORING'] } });
    await assert.rejects(event.reply(account.id, scheduleRequest('2035-06-08男单还有多少场？')), /没有按日期查询赛程的权限/);
    await assert.rejects(event.recover(account.id, request.clientMessageId), /没有此项赛事查询权限/);
    assert.equal(called, 2);
  } finally { global.fetch = originalFetch; }
  console.log('PASS: dated schedule includes matching team submatches, excludes adjacent days and other events, and separates byes and forfeits');
  await advanceWindow();

  await points.adjust(root, account.id, 6, undefined, '测试排程冲突');
  await db.user.update({ where: { id: account.id }, data: { permissions: ['SCHEDULING'] } });
  const venue = await db.venue.create({ data: { name: '冲突测试场地', tournamentId: saved.tournamentId } });
  const clashStart = new Date('2035-06-08T17:00:00Z');
  const clash1 = await createMatch(17, { venueId: venue.id, scheduledAt: clashStart });
  const clash2 = await createMatch(18, { venueId: venue.id, scheduledAt: new Date(+clashStart + 15 * 60_000) });
  await createMatch(19, { scheduledAt: clashStart });
  const baseline = await db.match.findMany({ where: { id: { in: [clash1.id, clash2.id] } }, orderBy: { id: 'asc' } });
  try {
    let called = 0;
    global.fetch = async (_url, options) => {
      const input = JSON.parse(JSON.parse(options.body).messages[1].content);
      assert.deepEqual(input.tools, ['conflicts']);
      assert.equal(input.date, '2035-06-09');
      assert(!options.body.includes('甲测试') && !options.body.includes('冲突测试场地') && !options.body.includes(clash1.id));
      return complete(++called % 2 ? '{"tool":"conflicts","eventType":"MENS_SINGLES"}' : called === 2 ? '{"decision":"ALLOW"}' : '{"decision":"BLOCK"}');
    };
    const request = scheduleRequest('2035-06-09男单有几条排程冲突？');
    await assert.rejects(event.reply(other.id, request), /赛事不存在或无权访问/);
    assert.equal(called, 0);
    const result = await event.reply(account.id, request);
    assert.equal(result.charged, 3);
    assert.match(result.text, /标记 2 条冲突或异常，涉及本查询范围内 2 场/);
    assert.match(result.text, /场地重叠 1 条；选手撞场 1 条/);
    assert.match(result.text, /待补时间或场地 2 场，另计/);
    assert(!result.text.includes('甲测试') && !result.text.includes(clash1.id));
    assert.deepEqual(await event.reply(account.id, request), result);
    assert.equal(called, 2);
    await assert.rejects(event.reply(account.id, scheduleRequest('2035-06-09请调整男单冲突场次')), /查询未通过审核/);
    assert.equal(called, 4);
    await balance(3, 0);
    await db.user.update({ where: { id: account.id }, data: { permissions: ['SCORING'] } });
    await assert.rejects(event.recover(account.id, request.clientMessageId), /没有此项赛事查询权限/);
    await assert.rejects(event.reply(account.id, scheduleRequest('2035-06-09男单有多少排程冲突？')), /没有赛程冲突查询权限/);
    assert.equal(called, 4);
    assert.deepEqual(await db.match.findMany({ where: { id: { in: [clash1.id, clash2.id] } }, orderBy: { id: 'asc' } }), baseline);
  } finally { global.fetch = originalFetch; }
  console.log('PASS: conflicts reuse the staff board, separate unplaced matches, check authorization and leave schedules untouched');

  await db.user.update({ where: { id: account.id }, data: { permissions: ['SCHEDULING'] } });
  const referee = await user('dispatch-referee-test', 'REFEREE');
  await db.refereeTournamentGrant.create({ data: { tournamentId: saved.tournamentId, userId: referee.id } });
  await db.refereeCourtAssignment.create({ data: { venueId: venue.id, userId: referee.id } });
  const dispatchNow = new Date('2035-06-08T02:00:00Z');
  await db.tournament.update({ where: { id: saved.tournamentId }, data: { schedulingSettings: { playerRestMinutes: 20 } } });
  await db.match.updateMany({ where: { eventId: singles.id }, data: { status: 'CANCELLED' } });
  await db.match.updateMany({ where: { teamMatchId: teamMatch.id }, data: { status: 'CANCELLED' } });
  const ready = await createMatch(20, { scheduledAt: new Date('2035-06-08T01:30:00Z'), refereeId: referee.id });
  const awaiting = await createMatch(21, { scheduledAt: new Date('2035-06-08T00:30:00Z'), refereeId: referee.id });
  await db.matchCheckIn.createMany({ data: [ready, awaiting].flatMap((match) => [0, 1].map((index) => ({
    matchId: match.id, side: index + 1, entrantKey: match.id === awaiting.id && index === 1 ? 'stale-key' : keyOf(index),
    checkedAt: dispatchNow, actorId: account.id,
  }))) });
  const signs = async () => new Map((await checkIn.board(saved.tournamentId, account)).matches
    .filter((m) => m.canCheckIn && m.side1.checkedAt && m.side2.checkedAt).map((m) => [m.id, [m.side1.key, m.side2.key]]));
  const preview = async () => scheduling.previewDispatch(saved.tournamentId, await signs(), dispatchNow);
  const original = await db.match.findUniqueOrThrow({ where: { id: ready.id } });
  const logCount = await db.scheduleOperationLog.count();
  assert.deepEqual((await preview()).candidate?.matchId, ready.id);
  assert.equal((await preview()).candidate?.venueId, venue.id);
  const recent = await createMatch(22, { status: 'COMPLETED', scheduledAt: null, finishedAt: new Date(+dispatchNow - 15 * 60_000) });
  assert.equal((await preview()).candidate, null);
  await db.match.update({ where: { id: recent.id }, data: { finishedAt: new Date(+dispatchNow - 21 * 60_000) } });
  const busy = await createMatch(23, { status: 'LIVE', venueId: venue.id, scheduledAt: null, side1Id: null, side2Id: null });
  assert.equal((await preview()).candidate, null);
  await db.match.update({ where: { id: busy.id }, data: { venueId: null, refereeId: referee.id } });
  assert.equal((await preview()).candidate, null);
  await db.match.update({ where: { id: busy.id }, data: { status: 'CANCELLED' } });
  const cachedSignatures = await signs();
  await db.matchCheckIn.deleteMany({ where: { matchId: ready.id, side: 2 } });
  assert.equal((await scheduling.previewDispatch(saved.tournamentId, cachedSignatures, dispatchNow)).candidate, null);
  await db.matchCheckIn.create({ data: { matchId: ready.id, side: 2, entrantKey: keyOf(1), checkedAt: dispatchNow, actorId: account.id } });

  const advicePrice = await points.setPrice(root, modelId, 'SCHEDULING_ADVICE', 2);
  assert.equal((await event.quote(account.id, saved.tournamentId, 'SCHEDULING_ADVICE')).quote.version, advicePrice.version);
  const dispatch = new AiBilledEventService(db, { getRawConfigForStream: async () => ({
    enabled: true, apiKey: 'test-only', apiBase: 'https://provider.example.test/v1', modelName: modelId,
  }) }, points, checkIn, { previewDispatch: (id, signed) => scheduling.previewDispatch(id, signed, dispatchNow) });
  const adviceRequest = { ...scheduleRequest('场地调度建议'), priceVersion: advicePrice.version };
  try {
    let calls = 0;
    global.fetch = async (_url, options) => {
      const input = JSON.parse(JSON.parse(options.body).messages[1].content);
      assert.deepEqual(input.tools, ['dispatch']);
      assert(!options.body.includes(ready.id) && !options.body.includes(players[0].name));
      return complete(++calls === 1 ? '{"tool":"dispatch","eventType":null}' : '{"decision":"ALLOW"}');
    };
    await assert.rejects(dispatch.reply(account.id, { ...adviceRequest, priceVersion: price.version }), /报价已更新/);
    assert.equal(calls, 0);
    const result = await dispatch.reply(account.id, adviceRequest);
    assert.equal(result.charged, 2);
    assert.match(result.text, /待人工复核.*第 20 场/);
    assert.match(result.text, /未修改现有赛程/);
    assert.deepEqual(await dispatch.reply(account.id, adviceRequest), result);
    assert.equal(calls, 2);
    await balance(1, 0);
  } finally { global.fetch = originalFetch; }
  assert.deepEqual(await db.match.findUniqueOrThrow({ where: { id: ready.id } }), original);
  assert.equal(await db.scheduleOperationLog.count(), logCount);
  console.log('PASS: dispatch candidates require current sign-ins, rest, courts and referee availability; advice bills once and leaves the schedule unchanged');

  await points.adjust(root, account.id, 8, undefined, '测试赛事报告');
  const reportPrice = await points.setPrice(root, modelId, 'REPORT', 4);
  const reportRequest = (content) => ({ ...scheduleRequest(content), priceVersion: reportPrice.version });
  const daily = reportRequest('2035-06-08赛事报告');
  const final = reportRequest('赛后总结');
  try {
    let calls = 0;
    global.fetch = async (_url, options) => {
      const input = JSON.parse(JSON.parse(options.body).messages[1].content);
      assert.deepEqual(input.tools, ['report']);
      assert(!options.body.includes(players[0].name) && !options.body.includes(saved.tournamentId));
      return complete(++calls % 2 ? '{"tool":"report","eventType":null}' : '{"decision":"ALLOW"}');
    };
    await assert.rejects(event.reply(account.id, daily), /需要数据导出、报名和赛程权限/);
    await db.user.update({ where: { id: account.id }, data: { permissions: ['DATA_EXPORT', 'PLAYERS', 'SCHEDULING'] } });
    assert.equal((await event.quote(account.id, saved.tournamentId, 'REPORT')).quote.version, reportPrice.version);
    await assert.rejects(event.reply(account.id, final), /赛事尚未结束/);
    await assert.rejects(event.reply(account.id, { ...daily, priceVersion: price.version }), /报价已更新/);
    assert.equal(calls, 0);

    const readReportBoard = checkIn.board;
    const priorMatch = await db.match.findUniqueOrThrow({ where: { id: both.id }, select: { status: true, startedAt: true } });
    let reportBoardReads = 0;
    checkIn.board = async function (tournamentId, actor, transaction) {
      assert(transaction, 'Report must pass its transaction to the check-in board');
      await db.match.update({ where: { id: both.id }, data: { status: 'LIVE', startedAt: new Date() } });
      const board = await readReportBoard.call(this, tournamentId, actor, transaction);
      assert.equal(board.matches.find(match => match.id === both.id).status, priorMatch.status);
      reportBoardReads++;
      return board;
    };
    let result;
    try {
      result = await event.reply(account.id, daily);
      assert.equal(reportBoardReads, 1);
      assert.equal((await db.match.findUniqueOrThrow({ where: { id: both.id } })).status, 'LIVE');
    } finally {
      checkIn.board = readReportBoard;
      await db.match.update({ where: { id: both.id }, data: priorMatch });
    }
    assert.equal(result.charged, 4);
    assert.match(result.report.filename, /当日赛事报告-2035-06-08\.md$/);
    assert.match(result.report.markdown, /统计范围：2035-06-08.*按计划开赛日期/);
    assert.match(result.report.markdown, /双方已签到 1 场/);
    assert.match(result.report.markdown, /全赛期待审核报名申请/);
    assert(!result.report.markdown.includes(players[0].name));
    assert.deepEqual(await event.recover(account.id, daily.clientMessageId), result);
    const controller = new AiChatController(undefined, undefined, undefined, undefined, points, undefined, event);
    const previousEventFlag = process.env.AI_BILLED_EVENT_ENABLED;
    process.env.AI_BILLED_EVENT_ENABLED = 'true';
    const readStream = async (actor, after) => {
      const headers = new Map();
      const frames = [];
      let ended = false;
      const response = {
        status(code) { assert.equal(code, 200); },
        setHeader(name, value) { headers.set(name, value); },
        flushHeaders() {},
        write(frame) { frames.push(JSON.parse(frame.slice(6))); },
        end() { ended = true; },
      };
      await controller.recoverEventStream(daily.clientMessageId, after, { user: actor }, response);
      assert.equal(headers.get('Content-Type'), 'text/event-stream');
      assert.equal(ended, true);
      return frames;
    };
    try {
      const stream = await readStream(account, '0');
      assert.equal(stream.filter(frame => frame.type === 'delta').map(frame => frame.text).join(''), result.text);
      assert.deepEqual(await readStream(account, String(stream[0].seq)), stream.slice(1));
      assert.deepEqual(stream.at(-2).report, result.report);
      await assert.rejects(readStream(other, '0'), /赛事查询不存在/);
      await db.user.update({ where: { id: account.id }, data: { permissions: ['PLAYERS', 'SCHEDULING'] } });
      await assert.rejects(readStream(account, '0'), /没有此项赛事查询权限/);
      await db.user.update({ where: { id: account.id }, data: { permissions: ['DATA_EXPORT', 'PLAYERS', 'SCHEDULING'] } });
      const savedRequest = await db.aiPointRequest.findUniqueOrThrow({
        where: { userId_messageId: { userId: account.id, messageId: daily.clientMessageId } },
        select: { id: true },
      });
      assert.equal(await db.aiPointLedger.count({ where: { userId: account.id, operation: 'SETTLE', requestId: savedRequest.id } }), 1);
    } finally {
      if (previousEventFlag === undefined) delete process.env.AI_BILLED_EVENT_ENABLED;
      else process.env.AI_BILLED_EVENT_ENABLED = previousEventFlag;
    }
    assert.deepEqual(await event.reply(account.id, daily), result);
    assert.equal(calls, 2);
    await balance(5, 0);

    await db.tournament.update({ where: { id: saved.tournamentId }, data: { status: 'FINISHED' } });
    const summary = await event.reply(account.id, final);
    assert.match(summary.report.filename, /赛后总结\.md$/);
    assert.match(summary.report.markdown, /统计范围：全赛期/);
    await balance(1, 0);
    await db.user.update({ where: { id: account.id }, data: { permissions: ['PLAYERS', 'SCHEDULING'] } });
    await assert.rejects(event.recover(account.id, daily.clientMessageId), /没有此项赛事查询权限/);
    await assert.rejects(event.recover(other.id, daily.clientMessageId), /赛事查询不存在/);
    assert.equal(calls, 4);
  } finally { global.fetch = originalFetch; }
  console.log('PASS: event reports enforce all source permissions, use independent pricing, and recover without billing again');

  const callsWithoutModel = global.fetch;
  global.fetch = () => { throw new Error('History must never call a model'); };
  try {
    const chat = await points.chatHistory(account.id);
    assert.deepEqual(chat.items.map(item => item.preview), [answer]);
    assert.deepEqual((await points.chatHistory(other.id)).items, []);
    await assert.rejects(points.chatHistory(other.id, chat.items[0].messageId), /历史记录不存在/);

    const visible = await event.history(account.id, saved.tournamentId);
    assert(visible.items.some(item => item.feature === 'SCHEDULING_ADVICE'));
    assert(!visible.items.some(item => item.feature === 'REPORT'));
    assert(visible.items.every(item => item.tournamentName === candidate.name && !Object.hasOwn(item, 'result')));
    await assert.rejects(event.history(other.id, saved.tournamentId), /赛事不存在或无权访问/);
    await assert.rejects(event.history(account.id, saved.tournamentId, daily.clientMessageId), /历史记录不存在/);
    await db.user.update({ where: { id: account.id }, data: { permissions: ['DATA_EXPORT', 'PLAYERS', 'SCHEDULING'] } });
    const authorized = await event.history(account.id, saved.tournamentId);
    assert(authorized.items.some(item => item.messageId === daily.clientMessageId));
    const dailyResult = await event.recover(account.id, daily.clientMessageId);
    assert(dailyResult.report.markdown);
    const thread = await event.thread(account.id, saved.tournamentId);
    assert.deepEqual(thread.find(item => item.messageId === daily.clientMessageId), {
      messageId: daily.clientMessageId, status: 'SETTLED', question: daily.messages[0].content,
      text: dailyResult.text, report: dailyResult.report,
    });
    assert(!thread.some(item => item.messageId === chat.items[0].messageId));
    await assert.rejects(event.thread(other.id, saved.tournamentId), /赛事不存在或无权访问/);
    await db.user.update({ where: { id: account.id }, data: { permissions: ['PLAYERS', 'SCHEDULING'] } });
    assert(!(await event.thread(account.id, saved.tournamentId)).some(item => item.report));
    await db.user.update({ where: { id: account.id }, data: { permissions: ['DATA_EXPORT', 'PLAYERS', 'SCHEDULING', 'TOURNAMENTS'] } });
    const secondEvent = await submit(undefined, randomUUID());
    const isolatedId = randomUUID();
    const source = await db.aiPointRequest.findUniqueOrThrow({ where: { userId_messageId: { userId: account.id, messageId: daily.clientMessageId } } });
    const { question: _question, ...legacyResult } = source.result;
    await db.aiPointRequest.create({ data: {
      userId: account.id, messageId: isolatedId, fingerprint: source.fingerprint, feature: source.feature,
      modelId: source.modelId, version: source.version, points: source.points, status: 'SETTLED', expiresAt: source.expiresAt,
      result: { ...legacyResult, tournamentId: secondEvent.tournamentId },
    } });
    const separate = await event.thread(account.id, secondEvent.tournamentId);
    assert.equal(separate.length, 1);
    assert.equal(separate[0].messageId, isolatedId);
    assert.equal(separate[0].question, null);
    assert(!(await event.thread(account.id, saved.tournamentId)).some(item => item.messageId === isolatedId));
    await assert.rejects(points.chatHistory(account.id, daily.clientMessageId), /历史记录不存在/);
    const request = await db.aiPointRequest.findUniqueOrThrow({ where: { userId_messageId: { userId: account.id, messageId: daily.clientMessageId } } });
    const paginationRows = Array.from({ length: 22 }, () => ({
      userId: account.id, messageId: randomUUID(), fingerprint: request.fingerprint, feature: request.feature,
      modelId: request.modelId, version: request.version, points: request.points, status: 'SETTLED',
      expiresAt: request.expiresAt, createdAt: request.createdAt, result: request.result,
    }));
    await db.aiPointRequest.createMany({ data: paginationRows });
    const firstPage = await event.history(account.id, saved.tournamentId);
    const nextPage = await event.history(account.id, saved.tournamentId, firstPage.next);
    const combined = [...firstPage.items, ...nextPage.items].map(item => item.messageId);
    assert.equal(firstPage.items.length, 20);
    assert.equal(nextPage.next, null);
    assert.equal(combined.length, new Set(combined).size);
    assert(paginationRows.every(item => combined.includes(item.messageId)));
    const newest = await event.thread(account.id, saved.tournamentId);
    assert.deepEqual(newest.map(item => item.messageId), firstPage.items.slice(0, 10).map(item => item.messageId).reverse());
    const chatId = chat.items[0].messageId;
    const ledgerCount = await db.aiPointLedger.count({ where: { userId: account.id } });
    const loadRequest = (messageId) => db.aiPointRequest.findUniqueOrThrow({ where: { userId_messageId: { userId: account.id, messageId } } });
    await assert.rejects(points.deleteHistory(other.id, chatId), /历史记录不存在/);
    await assert.rejects(points.deleteHistory(account.id, winning.request.messageId), /历史记录不存在/);
    await points.deleteHistory(account.id, chatId);
    await points.deleteHistory(account.id, chatId);
    assert.deepEqual((await points.chatHistory(account.id)).items, []);
    await assert.rejects(points.chatResult(account.id, chatId), /聊天请求不存在/);
    assert.equal((await loadRequest(chatId)).result, null);
    assert.deepEqual(await points.chatThread(account.id), []);

    // A full report is redacted, but its settled request still prevents another charge.
    await points.deleteHistory(account.id, daily.clientMessageId);
    await assert.rejects(event.recover(account.id, daily.clientMessageId), /赛事查询不存在/);
    assert(!(await event.thread(account.id, saved.tournamentId)).some(item => item.messageId === daily.clientMessageId));
    await assert.rejects(event.reply(account.id, daily), /赛事查询不存在/);
    const deleted = await loadRequest(daily.clientMessageId);
    assert.equal(deleted.result, null);
    assert.equal(deleted.status, 'SETTLED');
    assert.equal(deleted.points, 4);

    const expired = final.clientMessageId;
    await db.aiPointRequest.update({ where: { id: (await loadRequest(expired)).id }, data: { createdAt: new Date(Date.now() - 31 * 86_400_000) } });
    await assert.rejects(event.recover(account.id, expired), /赛事查询不存在/);
    assert(!(await event.history(account.id, saved.tournamentId)).items.some(item => item.messageId === expired));
    assert.equal((await loadRequest(expired)).result, null);
    assert.equal(await db.aiPointLedger.count({ where: { userId: account.id } }), ledgerCount);
    await db.tournament.update({ where: { id: saved.tournamentId }, data: { isArchived: true } });
    await assert.rejects(event.history(account.id, saved.tournamentId), /赛事不存在或无权访问/);
    await balance(1, 0);
  } finally { global.fetch = callsWithoutModel; }
  console.log('PASS: request history paginates tied timestamps, isolates owners and modes, and does not expose revoked results or bill');

  const limited = await user('rate-limit-test', 'ADMIN');
  await points.adjust(root, limited.id, 30, true, '限频测试');
  await points.adjust(root, other.id, 10, true, '独立账号限频测试');
  const rateInput = (userId, modelFeature, version) => ({
    userId, modelId, feature: modelFeature, version, messageId: randomUUID(), fingerprint: 'c'.repeat(64),
  });
  let lastInput;
  let lastReservation;
  for (let i = 0; i < 6; i++) {
    lastInput = i % 2 ? rateInput(limited.id, 'CHAT', chatPrice.version) : rateInput(limited.id, feature, price.version);
    lastReservation = await points.reserve(lastInput);
    await points.release(limited.id, lastReservation.request.id, '模拟取消或生成失败');
  }
  const checks = await Promise.allSettled(Array.from({ length: 4 }, () => points.reserve(rateInput(limited.id, 'CHAT', chatPrice.version))));
  for (const check of checks) {
    assert.equal(check.status, 'rejected');
    assert.equal(check.reason.getStatus(), 429);
    const { code, retryAfterSeconds } = check.reason.getResponse();
    assert.equal(code, 'AI_GENERATION_RATE_LIMIT');
    assert(retryAfterSeconds > 0 && retryAfterSeconds <= 60);
  }
  assert.equal(await db.aiPointRequest.count({ where: { userId: limited.id } }), 6);
  assert.equal((await points.quote(limited.id, modelId, feature)).available, 30);
  assert.deepEqual(await points.chatThread(limited.id), []);
  assert.equal((await points.reserve(lastInput)).request.id, lastReservation.request.id);
  const independent = await points.reserve(rateInput(other.id, 'CHAT', chatPrice.version));
  assert.equal(independent.replay, false);
  await points.release(other.id, independent.request.id, '测试结束');
  await db.aiPointRequest.updateMany({ where: { userId: limited.id }, data: { createdAt: new Date(Date.now() - 60_001) } });
  assert.equal((await points.reserve(rateInput(limited.id, 'CHAT', chatPrice.version))).replay, false);
  console.log('PASS: rolling generation limit spans features and refunds, preserves idempotency, and isolates accounts');

  const target = await db.tournament.findFirstOrThrow({ where: { submittedById: account.id, isArchived: false } });
  const archivedEvent = await db.tournament.findUniqueOrThrow({ where: { id: saved.tournamentId } });
  assert.notEqual(target.id, archivedEvent.id);
  const crowd = await Promise.all(Array.from({ length: 5 }, (_, i) => user(`event-limit-${i}`, 'ROOT')));
  for (const member of crowd) await points.adjust(root, member.id, 30, true, '测试赛事限额');
  const scope = async () => {};
  const inputFor = (member, i) => ({
    ...rateInput(member.id, i % 2 ? 'REPORT' : 'EVENT_QUERY', i % 2 ? reportPrice.version : price.version),
    tournamentId: target.id,
  });
  const simultaneous = crowd.map(inputFor);
  await assert.rejects(points.reserve(simultaneous[0]), /赛事不存在或无权访问/);
  const outcomes = await Promise.allSettled(simultaneous.map(input => points.reserve(input, scope)));
  const accepted = outcomes.flatMap((result, i) => result.status === 'fulfilled' ? [{ request: result.value.request, input: simultaneous[i] }] : []);
  assert.equal(accepted.length, 3);
  for (const outcome of outcomes.filter(result => result.status === 'rejected')) {
    assert.equal(outcome.reason.getStatus(), 429);
    assert.equal(outcome.reason.getResponse().code, 'AI_EVENT_GENERATION_BUSY');
  }
  assert.equal((await points.reserve(accepted[0].input, scope)).replay, true);
  await db.aiPointRequest.update({ where: { id: accepted[0].request.id }, data: { expiresAt: new Date(0) } });
  const spare = crowd[outcomes.findIndex(result => result.status === 'rejected')];
  const replacement = await points.reserve(inputFor(spare, 0), scope);
  for (const { request } of [...accepted, replacement]) await points.release(request.userId, request.id, '测试释放赛事名额');

  for (let i = 0; i < 14; i++) {
    const { request } = await points.reserve(inputFor(crowd[i % crowd.length], i), scope);
    await points.release(request.userId, request.id, '模拟取消或生成失败');
  }
  const previousFetch = global.fetch;
  global.fetch = () => { throw new Error('A throttled request must not call the model'); };
  try {
    await assert.rejects(event.reply(crowd[4].id, eventRequest(target.id)), error => {
      assert.equal(error.getStatus(), 429);
      assert.equal(error.getResponse().code, 'AI_EVENT_GENERATION_RATE_LIMIT');
      assert(error.getResponse().retryAfterSeconds > 0);
      return true;
    });
  } finally { global.fetch = previousFetch; }
  assert.equal(await db.aiPointRequest.count({ where: { tournamentId: target.id } }), 18);
  assert.equal((await points.quote(crowd[4].id, modelId, feature)).available, 30);
  const unscoped = await points.reserve(rateInput(crowd[4].id, 'CHAT', chatPrice.version));
  await points.release(unscoped.request.userId, unscoped.request.id, '普通聊天不受赛事限额限制');
  await assert.rejects(points.reserve({ ...inputFor(crowd[4], 0), tournamentId: archivedEvent.id }, scope), /赛事不存在或无权访问/);
  await db.tournament.update({ where: { id: archivedEvent.id }, data: { isArchived: false } });
  const otherEvent = await points.reserve({ ...inputFor(crowd[4], 0), tournamentId: archivedEvent.id }, scope);
  await points.release(otherEvent.request.userId, otherEvent.request.id, '验证其他赛事名额独立');
  await db.aiPointRequest.updateMany({ where: { tournamentId: target.id }, data: { createdAt: new Date(Date.now() - 60_001) } });
  const nextWindow = await points.reserve(inputFor(crowd[4], 0), scope);
  assert.equal(nextWindow.replay, false);
  await points.release(nextWindow.request.userId, nextWindow.request.id, '测试结束');
  console.log('PASS: tournament capacity caps parallel reservations and shared rate, reopens expired slots, and never calls the model when blocked');

  const budgetUsers = await Promise.all(Array.from({ length: 5 }, (_, i) => user(`daily-budget-${i}`, 'ROOT')));
  for (const member of budgetUsers) await points.adjust(root, member.id, 30, true, '测试全站用量');
  const previousLimit = process.env.AI_DAILY_GENERATION_LIMIT;
  const realNow = Date.now;
  let budgetTime = Date.parse('2090-01-02T15:59:59Z');
  Date.now = () => budgetTime;
  process.env.AI_DAILY_GENERATION_LIMIT = '1';
  try {
    const inputs = budgetUsers.map((member, i) => i % 2
      ? { ...inputFor(member, i), tournamentId: i === 1 ? target.id : archivedEvent.id }
      : rateInput(member.id, 'CHAT', chatPrice.version));
    const attempts = await Promise.allSettled(inputs.map(input => points.reserve(input, input.tournamentId ? scope : undefined)));
    const admitted = attempts.flatMap((attempt, i) => attempt.status === 'fulfilled' ? [{ input: inputs[i], request: attempt.value.request }] : []);
    assert.equal(admitted.length, 1);
    for (const attempt of attempts.filter(item => item.status === 'rejected')) {
      assert.equal(attempt.reason.getStatus(), 429);
      assert.equal(attempt.reason.getResponse().code, 'AI_DAILY_GENERATION_LIMIT');
      assert.equal(attempt.reason.getResponse().retryAfterSeconds, 1);
    }
    const { request, input } = admitted[0];
    await points.release(request.userId, request.id, '测试退点不恢复全站额度');
    assert.equal((await points.reserve(input)).replay, true);
    const rejectedUser = budgetUsers[attempts.findIndex(item => item.status === 'rejected')];
    const denied = rateInput(rejectedUser.id, 'CHAT', chatPrice.version);
    const lastFetch = global.fetch;
    global.fetch = () => { throw new Error('Daily budget rejection must not call the model'); };
    try {
      await assert.rejects(chat.reply(rejectedUser.id, chatRequest()), error => error.getResponse().code === 'AI_DAILY_GENERATION_LIMIT');
    } finally { global.fetch = lastFetch; }
    assert.equal((await points.quote(rejectedUser.id, modelId, 'CHAT')).available, 30);
    assert.equal(await db.aiPointRequest.count({ where: { userId: rejectedUser.id } }), 0);
    assert.equal((await db.aiDailyGenerationUsage.findUniqueOrThrow({ where: { day: '2090-01-02' } })).used, 1);

    budgetTime += 1000;
    const next = await points.reserve(denied);
    assert.equal(next.replay, false);
    assert.equal((await db.aiDailyGenerationUsage.findUniqueOrThrow({ where: { day: '2090-01-03' } })).used, 1);
    await points.release(next.request.userId, next.request.id, '测试结束');
    process.env.AI_DAILY_GENERATION_LIMIT = '0';
    await assert.rejects(points.reserve(rateInput(rejectedUser.id, 'CHAT', chatPrice.version)), error => error.getResponse().code === 'AI_DAILY_GENERATION_LIMIT');
    process.env.AI_DAILY_GENERATION_LIMIT = 'invalid';
    await assert.rejects(points.reserve(rateInput(rejectedUser.id, 'CHAT', chatPrice.version)), error => error.getStatus() === 503);
  } finally {
    Date.now = realNow;
    if (previousLimit === undefined) delete process.env.AI_DAILY_GENERATION_LIMIT;
    else process.env.AI_DAILY_GENERATION_LIMIT = previousLimit;
  }
  console.log('PASS: site budget is shared, atomic, resets at Beijing midnight and never charges denied requests');

  const conversationOwner = await user('conversation-owner', 'ADMIN');
  await points.adjust(root, conversationOwner.id, 30, true, '会话测试');
  const firstConversation = await points.createConversation(conversationOwner.id);
  const secondConversation = await points.createConversation(conversationOwner.id);
  assert.deepEqual(new Set((await points.listConversations(conversationOwner.id)).items.map(item => item.id)),
    new Set([firstConversation.id, secondConversation.id]));
  assert.deepEqual((await points.listConversations(other.id)).items, []);
  await assert.rejects(points.listConversations(other.id, undefined, firstConversation.id), /会话不存在或无权访问/);
  await assert.rejects(points.deleteConversation(other.id, firstConversation.id), /会话不存在或无权访问/);

  const firstConversationTurn = { ...chatRequest(), conversationId: firstConversation.id };
  const restoreFetch = global.fetch;
  let conversationCalls = 0;
  global.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    const messages = body.messages;
    conversationCalls += 1;
    if (conversationCalls === 3) assert.equal(messages.filter(message => message.role !== 'system').length, 1);
    return complete(conversationCalls % 2 ? '可以先练习基本步伐。' : '{"decision":"ALLOW"}');
  };
  try {
    const result = await chat.reply(conversationOwner.id, firstConversationTurn);
    assert.equal(result.status, 'SETTLED');
    assert.deepEqual(await points.chatThread(conversationOwner.id), []);
    assert.deepEqual(await points.chatThread(conversationOwner.id, secondConversation.id), []);
    assert.deepEqual((await points.chatThread(conversationOwner.id, firstConversation.id)).map(x => x.messageId), [firstConversationTurn.clientMessageId]);
    assert.deepEqual((await points.chatHistory(conversationOwner.id, undefined, firstConversation.id)).items.map(x => x.messageId), [firstConversationTurn.clientMessageId]);
    await assert.rejects(chat.reply(conversationOwner.id, { ...firstConversationTurn, conversationId: secondConversation.id }), /消息编号已用于不同请求/);
    await assert.rejects(chat.reply(other.id, { ...firstConversationTurn, clientMessageId: randomUUID() }), /会话不存在或无权访问/);
    const second = await chat.reply(conversationOwner.id, { ...chatRequest(), conversationId: secondConversation.id });
    assert.equal(second.status, 'SETTLED');
    assert.equal(conversationCalls, 4);
    const ledgerCount = await db.aiPointLedger.count({ where: { userId: conversationOwner.id } });
    await points.deleteConversation(conversationOwner.id, firstConversation.id);
    assert.equal(await db.aiPointLedger.count({ where: { userId: conversationOwner.id } }), ledgerCount);
    await assert.rejects(chat.recover(conversationOwner.id, firstConversationTurn.clientMessageId), /聊天请求不存在/);
    await assert.rejects(points.chatThread(conversationOwner.id, firstConversation.id), /会话不存在或无权访问/);
    assert.deepEqual((await points.chatThread(conversationOwner.id, secondConversation.id)).map(x => x.messageId), [second.messageId]);
  } finally { global.fetch = restoreFetch; }

  const eventThread = await event.createConversation(account.id, saved.tournamentId);
  assert.equal((await event.listConversations(account.id, saved.tournamentId)).items[0].id, eventThread.id);
  await assert.rejects(event.createConversation(conversationOwner.id, saved.tournamentId), /赛事不存在或无权访问/);
  await assert.rejects(event.thread(conversationOwner.id, saved.tournamentId, eventThread.id), /赛事不存在或无权访问/);
  await assert.rejects(points.chatThread(account.id, eventThread.id), /会话不存在或无权访问/);
  console.log('PASS: conversations isolate model context, validate ownership and event scope, and delete content without changing the ledger');

  await advanceWindow();
  await db.user.update({ where: { id: account.id }, data: { permissions: ['DATA_EXPORT', 'PLAYERS', 'SCHEDULING'] } });
  const giftBefore = await db.aiPointAccount.findUniqueOrThrow({ where: { userId: account.id } });
  assert(giftBefore.available < reportPrice.points);
  const giftLedgerBefore = await db.aiPointLedger.count({ where: { userId: account.id } });
  let modelCalls = 0;
  let receipt;
  let exposeReceipt = false;
  let revokeDuringLookup = true;
  const submitted = [];
  const paid = new AiPaidChatService({ checkoutContext: async () => ({
    projectId: 'fixture-event-project', balanceEnabled: true, receiptLookupEnabled: true, paidEventEnabled: true,
    client: {
      access: async () => ({ quota_unit: 'POINT', remaining: 40, requires_consumption: true, access_granted: true }),
      async consumption() {
        if (revokeDuringLookup) {
          revokeDuringLookup = false;
          await db.user.update({ where: { id: account.id }, data: { permissions: ['PLAYERS', 'SCHEDULING'] } });
        }
        if (!exposeReceipt || !receipt) throw Object.assign(new Error('missing'), { status: 404 });
        return receipt;
      },
      async consume({ userId, idempotencyKey, amount }) {
        assert.equal(userId, `ai_${account.id}`);
        assert.equal(amount, reportPrice.points);
        submitted.push(idempotencyKey);
        receipt = { status: 'SUCCEEDED', confirmed: true, idempotency_key: idempotencyKey,
          quota_unit: 'POINT', consumed: amount, consume_order_id: 'mock-event-debit' };
        throw new Error('response lost');
      },
    },
  }) }, points);
  const paidEvent = new AiBilledEventService(db, { getRawConfigForStream: async () => ({
    enabled: true, apiKey: 'test-only', apiBase: 'https://provider.example.test/v1', modelName: modelId,
  }) }, points, checkIn, scheduling, paid);
  const paidReport = { ...reportRequest('2035-06-08赛事报告'), conversationId: eventThread.id, pointSource: 'PAID' };
  global.fetch = async () => complete(++modelCalls % 2 ? '{"tool":"report","eventType":null}' : '{"decision":"ALLOW"}');
  try {
    const quote = await paidEvent.quote(account.id, saved.tournamentId, 'REPORT', eventThread.id);
    assert.deepEqual([quote.paidAvailable, quote.paidChatEnabled], [40, true]);
    await assert.rejects(paidEvent.reply(account.id, paidReport), /没有此项赛事查询权限/);
    assert.equal(submitted.length, 0);
    const released = await db.aiPointRequest.findUniqueOrThrow({
      where: { userId_messageId: { userId: account.id, messageId: paidReport.clientMessageId } },
    });
    assert.deepEqual([released.status, released.paidAttemptAt, released.result], ['RELEASED', null, null]);
    await assert.rejects(paidEvent.recover(other.id, paidReport.clientMessageId), /赛事查询不存在/);
    const restorePermissions = () => db.user.update({ where: { id: account.id }, data: { permissions: ['DATA_EXPORT', 'PLAYERS', 'SCHEDULING'] } });
    await restorePermissions();
    const releasedQuote = await paidEvent.quote(account.id, saved.tournamentId, 'REPORT', eventThread.id);
    assert.equal(releasedQuote.hasPendingPaidChat, false);
    assert.equal((await paidEvent.reply(account.id, paidReport)).status, 'RELEASED');
    assert.equal(modelCalls, 2);

    const retryReport = { ...paidReport, clientMessageId: randomUUID() };
    const pending = await paidEvent.reply(account.id, retryReport);
    assert.deepEqual([pending.paymentStatus, pending.charged, pending.text], ['PENDING', 0, null]);
    assert.equal(submitted.length, 1);
    const pendingQuote = await paidEvent.quote(account.id, saved.tournamentId, 'REPORT', eventThread.id);
    assert.equal(pendingQuote.pendingPaidChat.messageId, retryReport.clientMessageId);
    const defaultQuote = await paidEvent.quote(account.id, saved.tournamentId, 'REPORT');
    assert.equal(defaultQuote.hasPendingPaidChat, true);
    assert.equal(defaultQuote.pendingPaidChat, null);
    await db.user.update({ where: { id: account.id }, data: { permissions: ['PLAYERS', 'SCHEDULING'] } });
    await assert.rejects(paidEvent.recover(account.id, retryReport.clientMessageId), /没有此项赛事查询权限/);
    const retained = await db.aiPointRequest.findUniqueOrThrow({
      where: { userId_messageId: { userId: account.id, messageId: retryReport.clientMessageId } },
    });
    assert.equal(retained.status, 'PAID_PENDING');
    assert(retained.paidAttemptAt instanceof Date);
    await assert.rejects(points.pendingPaidDebits(account), /仅超级管理员/);
    await assert.rejects(paid.reviewReceipt(account, retained.id), /仅超级管理员/);
    await assert.rejects(paid.reviewReceipt(root, released.id), /未找到已提交/);
    const pendingList = await points.pendingPaidDebits(root);
    const reviewable = pendingList.items.find(item => item.id === retained.id);
    assert(reviewable);
    assert.deepEqual(Object.keys(reviewable).sort(), ['createdAt', 'feature', 'id', 'paidAttemptAt', 'points', 'status', 'userId']);
    assert.deepEqual(await paid.reviewReceipt(root, retained.id), { id: retained.id, status: 'PAID_PENDING', receiptId: null });
    assert.equal(submitted.length, 1);
    exposeReceipt = true;
    const confirmed = receipt;
    receipt = { ...confirmed, consumed: confirmed.consumed + 1 };
    assert.deepEqual(await paid.reviewReceipt(root, retained.id), { id: retained.id, status: 'PAID_REVIEW', receiptId: null });
    receipt = confirmed;
    const checked = await paid.reviewReceipt(root, retained.id);
    assert.deepEqual(checked, { id: retained.id, status: 'SETTLED', receiptId: 'mock-event-debit' });
    assert.deepEqual(await paid.reviewReceipt(root, retained.id), checked);
    assert(!(await points.pendingPaidDebits(root)).items.some(item => item.id === retained.id));
    await assert.rejects(paidEvent.recover(account.id, retryReport.clientMessageId), /没有此项赛事查询权限/);
    await restorePermissions();
    const recovered = await paidEvent.recover(account.id, retryReport.clientMessageId, true);
    assert.deepEqual([recovered.status, recovered.pointSource, recovered.charged], ['SETTLED', 'PAID', reportPrice.points]);
    assert.match(recovered.report.filename, /当日赛事报告-2035-06-08\.md$/);
    assert.deepEqual(await paidEvent.reply(account.id, retryReport), recovered);
    assert.equal(submitted.length, 1);
    assert.equal(modelCalls, 4);
    assert.equal(await db.aiPointLedger.count({ where: { userId: account.id } }), giftLedgerBefore);
    assert.deepEqual(await db.aiPointAccount.findUniqueOrThrow({ where: { userId: account.id } }), giftBefore);
  } finally { global.fetch = restoreFetch; }
  console.log('PASS: paid event reports recheck authorization at debit, recover the same receipt, and preserve gift balances');

  const [batchFirst, batchLast] = (await Promise.all([
    user('batch-grant-first', 'PLAYER'), user('batch-grant-last', 'PLAYER'),
  ])).sort((a, b) => a.id < b.id ? -1 : 1);
  await points.adjust(root, batchLast.id, 6, true, '预占测试余额');
  const batchHold = await points.reserve({ userId: batchLast.id, modelId, feature: 'CHAT',
    fingerprint: 'b'.repeat(64), version: chatPrice.version, messageId: randomUUID() });
  const batch = { batchId: randomUUID(), userIds: [batchLast.id, batchFirst.id], points: 7, reason: '赛务测试补贴' };
  await assert.rejects(points.grantBatch(account, batch), /仅超级管理员/);
  const rejectsBatch = (input, status, code) => assert.rejects(points.grantBatch(root, input), error => {
    assert.equal(error.getStatus(), status);
    assert.equal(error.getResponse().code, code);
    return true;
  });
  await rejectsBatch({ ...batch, userIds: [batchFirst.id, batchFirst.id] }, 400, 'AI_GRANT_BATCH_INVALID');
  await rejectsBatch({ ...batch, userIds: [batchFirst.id, 'absent-fixture-account'] }, 404, 'AI_GRANT_BATCH_ACCOUNT_MISSING');
  await rejectsBatch({ ...batch, points: 1_000_000_000 }, 400, 'AI_GRANT_BATCH_BALANCE_LIMIT');
  assert.equal(await db.aiPointGrantBatch.count({ where: { batchId: batch.batchId } }), 0);
  assert.equal(await db.aiPointLedger.count({ where: { batchId: batch.batchId } }), 0);
  assert.equal(await db.aiPointAccount.findUnique({ where: { userId: batchFirst.id } }), null);
  const concurrent = await Promise.all([
    points.grantBatch(root, batch), points.grantBatch(root, { ...batch, userIds: [...batch.userIds].reverse() }),
  ]);
  assert.equal(concurrent.filter(result => !result.replay).length, 1);
  assert(concurrent.every(result => result.batchId === batch.batchId && result.count === 2 && result.pointsPerAccount === 7));
  await rejectsBatch({ ...batch, points: 8 }, 409, 'AI_GRANT_BATCH_CONFLICT');
  const batchLedger = await db.aiPointLedger.findMany({ where: { batchId: batch.batchId } });
  assert.deepEqual(new Set(batchLedger.map(row => row.userId)), new Set(batch.userIds));
  assert.equal(batchLedger.length, 2);
  assert(batchLedger.every(row => row.operatorId === root.id && row.points === 7 && row.reason === batch.reason && row.operation === 'GRANT'));
  const dormant = await db.aiPointAccount.findUniqueOrThrow({ where: { userId: batchFirst.id } });
  const funded = await db.aiPointAccount.findUniqueOrThrow({ where: { userId: batchLast.id } });
  assert.deepEqual([dormant.enabled, dormant.available, dormant.reserved], [false, 7, 0]);
  assert.deepEqual([funded.enabled, funded.available, funded.reserved], [true, 13 - batchHold.request.points, batchHold.request.points]);
  await points.release(batchLast.id, batchHold.request.id, '测试结束');
  console.log('PASS: batch grants are ROOT-only, atomic and idempotent; each recipient has an auditable ledger entry');

  await advanceWindow();
  await db.user.update({ where: { id: account.id }, data: { permissions: ['SCHEDULING'] } });
  await points.adjust(root, account.id, 7, true, '测试进度分析报价');
  const progressPrice = await points.setPrice(root, modelId, 'PROGRESS', 7);
  const progressRequest = { ...scheduleRequest('2035-06-08男单赛事进度分析'), priceVersion: progressPrice.version, conversationId: eventThread.id };
  const snapshotMatch = await createMatch(700);
  const originalBoard = checkIn.board;
  let snapshotReads = 0;
  checkIn.board = async function (tournamentId, actor, transaction) {
    assert(transaction, 'Progress must pass its transaction to the check-in board');
    await db.match.update({ where: { id: snapshotMatch.id }, data: { status: 'LIVE', startedAt: new Date() } });
    const board = await originalBoard.call(this, tournamentId, actor, transaction);
    assert.equal(board.matches.find(match => match.id === snapshotMatch.id).status, 'PENDING');
    snapshotReads++;
    return board;
  };
  let progressCalls = 0;
  global.fetch = async (_url, options) => {
    const input = JSON.parse(JSON.parse(options.body).messages[1].content);
    assert.deepEqual(input.tools, ['progress']);
    return complete(++progressCalls === 1 ? '{"tool":"progress","eventType":"MENS_SINGLES"}' : '{"decision":"ALLOW"}');
  };
  try {
    assert.equal((await event.quote(account.id, saved.tournamentId, 'PROGRESS', eventThread.id)).quote.version, progressPrice.version);
    await assert.rejects(event.reply(account.id, { ...progressRequest, priceVersion: price.version }), /报价已更新/);
    assert.equal(progressCalls, 0);
    const progressResult = await event.reply(account.id, progressRequest);
    assert.equal(progressResult.charged, 7);
    assert.match(progressResult.text, /男单 · 进度分析/);
    assert.match(progressResult.text, /计划开赛已延误 \d+ 场/);
    assert.match(progressResult.text, /双方已签到 \d+ 场/);
    const stats = progressResult.progressSummary;
    assert(Number.isFinite(Date.parse(stats.snapshotAt)));
    assert(progressResult.text.includes(`待开赛 ${stats.pending} 场，进行中 ${stats.live} 场`));
    assert(progressResult.text.includes(`正常完赛 ${stats.completed} 场`));
    assert(progressResult.text.includes(`计划开赛已延误 ${stats.overdue} 场`));
    const restoredProgress = (await event.thread(account.id, saved.tournamentId, eventThread.id))
      .find(item => item.messageId === progressRequest.clientMessageId);
    assert.deepEqual(restoredProgress.progressSummary, stats);
    assert.deepEqual(await event.recover(account.id, progressRequest.clientMessageId, true), progressResult);
    assert((await event.history(account.id, saved.tournamentId, undefined, eventThread.id)).items.some(item =>
      item.messageId === progressRequest.clientMessageId && item.feature === 'PROGRESS'));
    await db.user.update({ where: { id: account.id }, data: { permissions: ['SCORING'] } });
    await assert.rejects(event.recover(account.id, progressRequest.clientMessageId, true), /没有此项赛事查询权限/);
    assert.equal(progressCalls, 2);
    assert.equal(snapshotReads, 1);
    assert.equal((await db.match.findUniqueOrThrow({ where: { id: snapshotMatch.id } })).status, 'LIVE');
  } finally {
    checkIn.board = originalBoard;
    global.fetch = restoreFetch;
  }
  console.log('PASS: event progress uses one database snapshot, independent pricing, and live permissions on recovery');
}

run().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => db.$disconnect());
