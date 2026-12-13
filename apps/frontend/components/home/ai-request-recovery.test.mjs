import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { isChatResult, recoverChatRequest } from './ai-request-recovery.ts';

const messageId = '24179016-32cd-4e31-9b11-61228cda310b';
const url = `https://example.test/ai-chat/event-requests/${messageId}`;
const report = { filename: 'report.md', markdown: '# Report', snapshotAt: '2030-01-01T00:00:00Z' };
const settled = { messageId, status: 'SETTLED', charged: 3, text: 'Report ready', report };
const reserved = { messageId, status: 'RESERVED', charged: 0, text: null };
const released = { ...reserved, status: 'RELEASED' };

function recover(signal = new AbortController().signal, delays = [0, 0, 0, 0]) {
  return recoverChatRequest(url, 'test-token', messageId, signal, delays);
}

test('queries only the same original request across a network error and pending status', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (target, options) => {
    assert.equal(target, url);
    assert.equal(options.method, 'GET');
    assert.equal(options.headers.Authorization, 'Bearer test-token');
    assert.equal(options.cache, 'no-store');
    switch (++calls) {
      case 1: throw new TypeError('Network unavailable');
      case 2: return new Response(null, { status: 404 });
      case 3: return Response.json(reserved);
      default: return Response.json(settled);
    }
  });
  assert.deepEqual(await recover(), settled);
  assert.equal(calls, 4);
});

test('stops immediately on refund, revoked access, or a mismatched response', async (t) => {
  for (const [response, expected] of [
    [Response.json(released), released],
    [new Response(null, { status: 403 }), null],
    [Response.json({ ...settled, messageId: 'different-request' }), null],
  ]) {
    const fetchStub = mock.method(globalThis, 'fetch', async () => response);
    try {
      assert.deepEqual(await recover(), expected);
      assert.equal(fetchStub.mock.callCount(), 1);
    } finally { fetchStub.mock.restore(); }
  }
});

test('does not treat an exhausted pending request as a result or a refund', async (t) => {
  const fetchStub = t.mock.method(globalThis, 'fetch', async () => Response.json(reserved));
  assert.equal(await recover(undefined, [0, 0]), null);
  assert.equal(fetchStub.mock.callCount(), 2);
  assert(!isChatResult({ ...settled, text: null }, messageId));
  assert(!isChatResult({ ...released, charged: 1 }, messageId));
});

test('abort during backoff prevents another request', async (t) => {
  const controller = new AbortController();
  const fetchStub = t.mock.method(globalThis, 'fetch', async () => Response.json(reserved));
  const pending = recover(controller.signal, [0, 60_000]);
  setTimeout(() => controller.abort(), 0);
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(fetchStub.mock.callCount(), 1);
});
