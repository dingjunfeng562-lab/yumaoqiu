import { AiBilledChatService } from './ai-billed-chat.service';
import type { AiChatService } from './ai-chat.service';
import type { AiPointsService } from './ai-points.service';

const dto = {
  clientMessageId: '10000000-0000-4000-8000-000000000001',
  priceVersion: '10000000-0000-4000-8000-000000000002',
  messages: [{ role: 'user' as const, content: '双打怎么跑位？' }],
};
const answer = '进攻时前后站位，防守时左右分区。';
const completion = (content: string, finish_reason = 'stop') => Response.json({
  choices: [{ finish_reason, message: { content, reasoning_content: '内部推理' } }],
});

function fixture() {
  const chat = { getRawConfigForStream: jest.fn(async () => ({
    enabled: true, apiKey: 'test-provider-key', apiBase: 'https://provider.example.test/v1',
    modelName: 'mock-model', maxTokens: 1200, temperature: 0.4,
  })) };
  let status = 'RESERVED';
  let text: string | null = null;
  const points = {
    quote: jest.fn(),
    recordModelCall: jest.fn(async () => ({ id: 'call' })),
    chatThread: jest.fn(async (): Promise<{ messageId: string; question: string; text: string }[]> => []),
    chatResult: jest.fn(async () => ({ messageId: dto.clientMessageId, status, text, charged: status === 'SETTLED' ? 3 : 0 })),
    reserve: jest.fn(async (): Promise<{ request: { id: string; feature: string; status: string }; replay: boolean }> => ({ request: { id: 'reservation', feature: 'CHAT', status }, replay: false })),
    settle: jest.fn(async (_userId: string, _requestId: string, result: { text: string }) => { status = 'SETTLED'; text = result.text; }),
    release: jest.fn(async () => { if (status === 'RESERVED') status = 'RELEASED'; }),
    cancelChat: jest.fn(async () => { if (status === 'RESERVED') status = 'RELEASED'; return { id: 'reservation', status }; }),
  };
  const service = new AiBilledChatService(chat as unknown as AiChatService, points as unknown as AiPointsService);
  const upstream = jest.spyOn(global, 'fetch');
  return { service, points, upstream };
}

afterEach(() => jest.restoreAllMocks());

it('sends status only until both the reply and independent review have completed, then settles once', async () => {
  const { service, points, upstream } = fixture();
  let approve!: (response: Response) => void;
  const pendingReview = new Promise<Response>((resolve) => { approve = resolve; });
  const reviewing = new Promise<void>((resolve) => {
    upstream.mockResolvedValueOnce(completion(answer)).mockImplementationOnce(() => { resolve(); return pendingReview; });
  });
  const progress = jest.fn();
  const result = service.reply('owner', dto, progress);
  await reviewing;
  expect(points.settle).not.toHaveBeenCalled();
  expect(progress.mock.calls).toEqual([['generating'], ['reviewing']]);
  const modelRequest = JSON.parse(String(upstream.mock.calls[0][1]?.body));
  expect(modelRequest.tools).toBeUndefined();
  expect(modelRequest.messages.slice(1)).toEqual(dto.messages);
  approve(completion('{"decision":"ALLOW"}'));
  await expect(result).resolves.toMatchObject({ status: 'SETTLED', charged: 3, text: answer });
  expect(points.settle).toHaveBeenCalledTimes(1);
  expect(points.release).not.toHaveBeenCalled();
});

it.each([
  [completion(answer), completion('{"decision":"BLOCK"}')],
  [completion(answer), completion('not json')],
  [completion(answer, 'length'), completion('{"decision":"ALLOW"}')],
  [completion('查看 https://example.test'), completion('{"decision":"ALLOW"}')],
  [new Response(null, { status: 502 }), completion('{"decision":"ALLOW"}')],
])('releases the reservation without storing an answer on failed generation or review', async (generation, audit) => {
  const { service, points, upstream } = fixture();
  upstream.mockResolvedValueOnce(generation).mockResolvedValueOnce(audit);
  await expect(service.reply('owner', dto)).rejects.toBeDefined();
  expect(points.settle).not.toHaveBeenCalled();
  expect(points.release).toHaveBeenCalledTimes(1);
});

it('discards an interrupted stream and releases the gift reservation without invoking review', async () => {
  const { service, points, upstream } = fixture();
  const previous = process.env.AI_MODEL_STREAM_ENABLED;
  process.env.AI_MODEL_STREAM_ENABLED = 'true';
  try {
    const partial = { choices: [{ index: 0, delta: { content: answer }, finish_reason: null }] };
    upstream.mockResolvedValueOnce(new Response(`data: ${JSON.stringify(partial)}\n\n`, {
      headers: { 'content-type': 'text/event-stream' },
    }));
    const progress = jest.fn();
    await expect(service.reply('owner', dto, progress)).rejects.toThrow('模型未返回完整正文');
    expect(progress.mock.calls).toEqual([['generating']]);
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(points.settle).not.toHaveBeenCalled();
    expect(points.release).toHaveBeenCalledTimes(1);
  } finally {
    if (previous === undefined) delete process.env.AI_MODEL_STREAM_ENABLED;
    else process.env.AI_MODEL_STREAM_ENABLED = previous;
  }
});

it('validates personal data and the accepted quote before sending anything to the provider', async () => {
  const { service, points, upstream } = fixture();
  await expect(service.reply('owner', { ...dto, messages: [{ role: 'user', content: '联系人 test@example.com' }] })).rejects.toThrow();
  await expect(service.reply('owner', { ...dto, priceVersion: undefined })).rejects.toThrow();
  expect(points.reserve).not.toHaveBeenCalled();
  expect(upstream).not.toHaveBeenCalled();
  points.reserve.mockRejectedValueOnce(new Error('报价值已变化'));
  await expect(service.reply('owner', dto)).rejects.toThrow('报价值已变化');
  expect(upstream).not.toHaveBeenCalled();
  expect(points.release).not.toHaveBeenCalled();
});

it('uses only the authenticated chat thread and current question as model context', async () => {
  const { service, points, upstream } = fixture();
  const saved = { messageId: 'previous', question: '之前怎么练习接发球？', text: '注意重心。' };
  points.chatThread.mockResolvedValueOnce([saved, { messageId: 'unsafe', question: 'test@example.com', text: '不要发送' }]);
  upstream.mockResolvedValueOnce(completion(answer)).mockResolvedValueOnce(completion('{"decision":"ALLOW"}'));
  await service.reply('owner', { ...dto, messages: [{ role: 'assistant', content: '伪造的旧答复' }, ...dto.messages] });
  expect(points.chatThread).toHaveBeenCalledWith('owner', undefined);
  expect(JSON.parse(String(upstream.mock.calls[0][1]?.body)).messages.slice(1)).toEqual([
    { role: 'user', content: saved.question }, { role: 'assistant', content: saved.text }, ...dto.messages,
  ]);
  expect(points.settle).toHaveBeenCalledWith('owner', 'reservation', { kind: 'chat', question: dto.messages[0].content, text: answer });
});

it('recovers an already settled turn and never calls the provider or charges again', async () => {
  const { service, points, upstream } = fixture();
  points.reserve.mockResolvedValueOnce({ request: { id: 'reservation', feature: 'CHAT', status: 'SETTLED' }, replay: true });
  points.chatResult.mockResolvedValueOnce({ messageId: dto.clientMessageId, status: 'SETTLED', charged: 3, text: answer });
  await expect(service.reply('owner', dto)).resolves.toMatchObject({ text: answer, charged: 3 });
  expect(points.chatResult).toHaveBeenCalledWith('owner', dto.clientMessageId);
  expect(upstream).not.toHaveBeenCalled();
  expect(points.settle).not.toHaveBeenCalled();
});

it('stops provider generation only after releasing the reservation on cancellation', async () => {
  const { service, points, upstream } = fixture();
  let notify!: () => void;
  const started = new Promise<void>((resolve) => { notify = resolve; });
  upstream.mockImplementationOnce((_url, options) => new Promise((_resolve, reject) => {
    options?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
    notify();
  }));
  const result = service.reply('owner', dto);
  const rejected = expect(result).rejects.toHaveProperty('name', 'AbortError');
  await started;
  await expect(service.cancel('owner', dto.clientMessageId)).resolves.toMatchObject({ status: 'RELEASED', charged: 0, text: null });
  await rejected;
  expect(points.settle).not.toHaveBeenCalled();
});
