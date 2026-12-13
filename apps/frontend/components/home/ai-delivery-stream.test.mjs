import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ChatDelivery, readChatDelivery, resumeChatDelivery } from './ai-request-recovery.ts';

const messageId = '24179016-32cd-4e31-9b11-61228cda310b';
const url = `https://example.test/ai-chat/chat-requests/${messageId}`;
const first = { type: 'delta', messageId, seq: 5, text: '第一段。\n\n' };
const second = { type: 'delta', messageId, seq: 6, text: '第二段。' };
const settled = { type: 'chat_result', messageId, seq: 7, status: 'SETTLED', charged: 3, text: first.text + second.text };
const done = { type: 'done', messageId, seq: 8 };

function stream(...frames) {
  const bytes = new TextEncoder().encode(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(''));
  return new Response(new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
      controller.close();
    },
  }), { headers: { 'Content-Type': 'text/event-stream' } });
}

test('resumes the original stream without duplicating text, including split UTF-8', async t => {
  const displays = [];
  const delivery = new ChatDelivery(messageId, text => displays.push(text));
  const signal = new AbortController().signal;
  await readChatDelivery(stream(first), delivery, signal);
  t.mock.method(globalThis, 'fetch', async (target, options) => {
    assert.equal(target, `${url}/stream?after=5`);
    assert.equal(options.method, 'GET');
    return stream(first, { ...second, messageId: 'different' }, second, settled, done);
  });
  assert.equal(await resumeChatDelivery(url, 'test-token', delivery, signal), 'ok');
  assert.deepEqual(displays, [first.text, settled.text]);
  assert.deepEqual(delivery.result, settled);
  assert.equal(delivery.cursor, 8);
});

test('keeps payment pending separate from the first deliverable fragment', async () => {
  const displays = [];
  const delivery = new ChatDelivery(messageId, text => displays.push(text));
  await readChatDelivery(stream({ type: 'status', phase: 'payment_pending', messageId, seq: 4 }), delivery, new AbortController().signal);
  assert.equal(delivery.pendingPayment, true);
  assert.equal(delivery.result, undefined);
  delivery.accept(first);
  assert.equal(delivery.pendingPayment, false);
  assert.equal(displays.at(-1), first.text);
});

test('returns a distinct result when authorization has been revoked', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 403 }));
  const delivery = new ChatDelivery(messageId, () => assert.fail('Unexpected response text'));
  assert.equal(await resumeChatDelivery(url, 'test-token', delivery, new AbortController().signal), 'forbidden');
  assert.equal(delivery.cursor, 0);
});
