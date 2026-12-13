import { completeModelText } from './ai-model-provider';
import { readModelUsage } from './ai-model-usage';

const config = { provider: 'deepseek', apiBase: 'https://model.example.test/v1', apiKey: 'fixture', modelName: 'model' };
const options = () => ({ messages: [{ role: 'user' as const, content: '羽球训练' }], maxTokens: 200, temperature: 0, signal: new AbortController().signal, observe: jest.fn() });
const frame = (delta: object, finish_reason: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason }] });

function stream(...events: (object | string)[]) {
  const bytes = new TextEncoder().encode(events.map(event => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\r\n\r\n`).join(''));
  return new Response(new ReadableStream({
    start(controller) {
      for (let offset = 0; offset < bytes.length; offset += 7) controller.enqueue(bytes.subarray(offset, offset + 7));
      controller.close();
    },
  }), { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
}

let previous: string | undefined;
beforeEach(() => {
  previous = process.env.AI_MODEL_STREAM_ENABLED;
  process.env.AI_MODEL_STREAM_ENABLED = 'true';
});
afterEach(() => {
  jest.restoreAllMocks();
  if (previous === undefined) delete process.env.AI_MODEL_STREAM_ENABLED;
  else process.env.AI_MODEL_STREAM_ENABLED = previous;
});

it.each(['deepseek', 'custom'])('assembles %s compatible text and observes trailing usage', async provider => {
  const usage = { choices: [], usage: { prompt_tokens: 12, completion_tokens: 4, prompt_cache_hit_tokens: 2 } };
  const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(stream(
    frame({ reasoning_content: '内部推理' }), frame({ content: '第一段。' }), frame({ content: '第二段。' }), frame({}, 'stop'), usage, '[DONE]',
  ));
  const call = options();
  await expect(completeModelText({ ...config, provider }, call)).resolves.toBe('第一段。第二段。');
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0][0]).toBe(`${config.apiBase}/chat/completions`);
  expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toMatchObject({ stream: true, stream_options: { include_usage: true } });
  expect(call.observe).toHaveBeenCalledWith(usage);
});

it('checks OpenAI Responses deltas against the completed response and records its usage', async () => {
  const result = { status: 'completed', output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: '完整回复' }] }],
    usage: { input_tokens: 12, output_tokens: 5, input_tokens_details: { cached_tokens: 2 }, total_tokens: 17 } };
  const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(stream(
    { type: 'response.output_text.delta', delta: '完整' }, { type: 'response.output_text.delta', delta: '回复' }, { type: 'response.completed', response: result },
  ));
  const call = options();
  await expect(completeModelText({ ...config, provider: 'openai', apiBase: 'https://api.openai.com/v1/' }, call)).resolves.toBe('完整回复');
  expect(fetch.mock.calls[0][0]).toBe('https://api.openai.com/v1/responses');
  expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toMatchObject({ stream: true, store: false, max_output_tokens: 200 });
  expect(readModelUsage(call.observe.mock.calls[0][0])).toEqual({ inputTokens: 12, outputTokens: 5, cachedTokens: 2, totalTokens: 17 });
});

it.each([
  { caseName: 'missing completion marker', events: [frame({ content: '截断' }), frame({}, 'stop')] },
  { caseName: 'token limit', events: [frame({ content: '超限' }), frame({}, 'length'), '[DONE]'] },
  { caseName: 'tool call', events: [frame({ tool_calls: [{ index: 0 }] }), '[DONE]'] },
  { caseName: 'invalid JSON', events: [frame({ content: '格式错误' }), '{', '[DONE]'] },
])('rejects $caseName without retrying', async ({ events }) => {
  const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(stream(...events));
  await expect(completeModelText(config, options())).rejects.toThrow('模型未返回完整正文');
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('keeps the explicitly configured whole-response mode', async () => {
  delete process.env.AI_MODEL_STREAM_ENABLED;
  const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ choices: [{ finish_reason: 'stop', message: { content: '完整结果' } }] }));
  await expect(completeModelText(config, options())).resolves.toBe('完整结果');
  expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toMatchObject({ stream: false });
});
