import { deliveryEvents } from './ai-delivery-events';

const pending = { messageId: 'request-a', status: 'RESERVED', charged: 0, text: null, pointSource: 'PAID' as const };

it('only emits a progress frame for a debit awaiting confirmation', () => {
  expect(deliveryEvents(pending)).toEqual([]);
  expect(deliveryEvents({ ...pending, paymentStatus: 'PENDING' })).toEqual([
    { type: 'status', phase: 'payment_pending', messageId: 'request-a', seq: 4 },
  ]);
});

it('rebuilds the same ordered fragments from a settled result and keeps the report attached to the result', () => {
  const report = { filename: 'report.md', markdown: '# 校赛', snapshotAt: '2030-01-01T00:00:00Z' };
  const settled = { ...pending, status: 'SETTLED', charged: 3, text: '第一段。\n\n第二段。', report };
  const frames = deliveryEvents(settled);
  expect(frames.map(({ seq }) => seq)).toEqual([5, 6, 7, 8]);
  expect(frames.filter(frame => frame.type === 'delta').map(frame => 'text' in frame && frame.text).join('')).toBe(settled.text);
  expect(deliveryEvents(settled).filter(({ seq }) => seq > 5)).toEqual(frames.slice(1));
  expect(frames[2]).toMatchObject({ type: 'chat_result', report });
});

it('returns release and manual-review results without any text fragments', () => {
  for (const result of [{ ...pending, status: 'RELEASED' }, { ...pending, paymentStatus: 'REVIEW' as const }]) {
    expect(deliveryEvents(result)).toEqual([
      { ...result, type: 'chat_result', seq: 5 },
      { type: 'done', messageId: 'request-a', seq: 6 },
    ]);
  }
});
