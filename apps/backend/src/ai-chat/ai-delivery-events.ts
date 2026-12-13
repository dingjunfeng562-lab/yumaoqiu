export type DeliveryResult = {
  messageId: string;
  status: string;
  charged: number;
  text: string | null;
  pointSource?: 'PAID';
  paymentStatus?: 'PENDING' | 'REVIEW';
};

export const progressSequence = { generating: 1, reviewing: 2, settling: 3 } as const;

export function deliveryEvents(result: DeliveryResult) {
  const { messageId } = result;
  if (result.status === 'RESERVED' && result.paymentStatus !== 'REVIEW') {
    return result.paymentStatus === 'PENDING' ? [{ type: 'status', phase: 'payment_pending', messageId, seq: 4 }] : [];
  }
  // Derive the same sequence from the saved reply after reconnects and server restarts.
  const paragraphs = result.status === 'SETTLED' && result.text ? result.text.split(/(?<=\n\n)(?=[^\n])/u) : [];
  return [
    ...paragraphs.map((text, index) => ({ type: 'delta', messageId, seq: index + 5, text })),
    { ...result, type: 'chat_result', seq: paragraphs.length + 5 },
    { type: 'done', messageId, seq: paragraphs.length + 6 },
  ];
}
