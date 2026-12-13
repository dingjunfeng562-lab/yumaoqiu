export type ChatResult = {
  messageId: string;
  status: 'RESERVED' | 'SETTLED' | 'RELEASED';
  charged: number;
  text: string | null;
  paymentStatus?: 'PENDING' | 'REVIEW';
  pointSource?: 'PAID';
  report?: { filename: string; markdown: string; snapshotAt: string };
  progressSummary?: unknown;
};

export function isChatResult(value: unknown, messageId: string): value is ChatResult {
  if (!value || typeof value !== 'object') return false;
  const result = value as Partial<ChatResult>;
  if (result.messageId !== messageId || typeof result.charged !== 'number' || !Number.isSafeInteger(result.charged)) return false;
  if (result.status === 'SETTLED') return result.charged > 0 && typeof result.text === 'string' && Boolean(result.text.trim());
  return (result.status === 'RESERVED' || result.status === 'RELEASED') && result.charged === 0 && result.text === null;
}

const retryDelays = [0, 800, 1600, 3000, 5000, 8000];

function wait(ms: number, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export async function recoverChatRequest(
  url: string, token: string, messageId: string, signal: AbortSignal, delays: readonly number[] = retryDelays,
): Promise<ChatResult | null> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(22_000)]);
  for (const delay of delays) {
    try {
      if (delay) await wait(delay, deadline);
      deadline.throwIfAborted();
      const response = await fetch(url, {
        method: 'GET', headers: { Authorization: `Bearer ${token}` }, cache: 'no-store',
        signal: AbortSignal.any([deadline, AbortSignal.timeout(4_000)]),
      });
      if (!response.ok) {
        // A first 404 may race the original reservation. Never retry permission failures.
        if (![404, 408, 429].includes(response.status) && response.status < 500) return null;
        continue;
      }
      const result: unknown = await response.json();
      deadline.throwIfAborted();
      if (!isChatResult(result, messageId)) return null;
      if (result.status !== 'RESERVED' || result.paymentStatus === 'REVIEW') return result;
    } catch {
      signal.throwIfAborted();
      if (deadline.aborted) break;
    }
  }
  return null;
}

type DeliveryPhase = 'generating' | 'reviewing' | 'settling' | 'payment_pending';

export class ChatDelivery {
  cursor = 0;
  result?: ChatResult;
  error?: string;
  pendingPayment = false;
  private text = '';

  readonly messageId: string;
  private readonly show: (text: string) => void;

  constructor(messageId: string, show: (text: string) => void) {
    this.messageId = messageId;
    this.show = show;
  }

  accept(value: unknown) {
    if (!value || typeof value !== 'object') return;
    const frame = value as { seq?: number; messageId?: string; type?: string; phase?: DeliveryPhase; text?: string };
    if (frame.messageId !== this.messageId || typeof frame.seq !== 'number'
      || !Number.isSafeInteger(frame.seq) || frame.seq <= this.cursor || frame.seq > 999_999) return;

    if (frame.type === 'status') {
      if (frame.phase === 'payment_pending') {
        this.pendingPayment = true;
        this.show('付费点数待核销，请查询原请求。');
      } else if (frame.phase === 'reviewing') this.show('正在审核回复…');
      else if (frame.phase === 'settling') this.show('正在确认付费核销…');
      else if (frame.phase === 'generating') this.show('正在生成回复…');
      else return;
    } else if (frame.type === 'delta' && typeof frame.text === 'string' && frame.text) {
      this.pendingPayment = false;
      this.text += frame.text;
      this.show(this.text);
    } else if (frame.type === 'chat_result' && isChatResult(frame, this.messageId)) {
      this.result = frame;
      this.pendingPayment = frame.paymentStatus === 'PENDING';
    } else if (frame.type === 'error' && typeof frame.text === 'string' && frame.text) {
      this.error = frame.text;
    } else if (frame.type !== 'done') return;
    this.cursor = frame.seq;
  }
}

export async function readChatDelivery(response: Response, delivery: ChatDelivery, signal: AbortSignal) {
  if (!response.headers.get('content-type')?.startsWith('text/event-stream') || !response.body) {
    throw new Error('未收到回复事件');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const onAbort = () => { void reader.cancel(signal.reason).catch(() => {}); };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    while (true) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let newline: number;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (!line.startsWith('data: ')) continue;
        let event: unknown;
        try { event = JSON.parse(line.slice(6)); } catch { continue; }
        delivery.accept(event);
      }
      if (buffer.length > 128_000) throw new Error('回复事件超出长度限制');
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function resumeChatDelivery(url: string, token: string, delivery: ChatDelivery, signal: AbortSignal) {
  const request = AbortSignal.any([signal, AbortSignal.timeout(4_000)]);
  const response = await fetch(`${url}/stream?after=${delivery.cursor}`, {
    method: 'GET', headers: { Authorization: `Bearer ${token}` }, cache: 'no-store', signal: request,
  });
  if (response.status === 401 || response.status === 403) return 'forbidden';
  if (!response.ok) return 'unavailable';
  await readChatDelivery(response, delivery, request);
  return 'ok';
}
