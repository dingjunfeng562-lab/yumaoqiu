import { ServiceUnavailableException } from '@nestjs/common';

export type ModelMessage = { role: 'system' | 'user' | 'assistant'; content: string };
type ModelConfig = { provider?: string; modelName: string; apiBase: string; apiKey: string };
type CallOptions = { messages: ModelMessage[]; maxTokens: number; temperature: number; signal: AbortSignal; observe: (body: unknown) => void };

const incomplete = () => new ServiceUnavailableException('模型未返回完整正文，本轮不扣点');
const record = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw incomplete();
  return value as Record<string, unknown>;
};

async function* streamData(response: Response, signal: AbortSignal) {
  if (!response.body || !/^text\/event-stream(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) throw incomplete();
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffer = '';
  let data: string[] = [];
  let bytes = 0;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > 2_000_000) throw incomplete();
      buffer += decoder.decode(chunk.value, { stream: true });
      let end: number;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end).replace(/\r$/, '');
        buffer = buffer.slice(end + 1);
        if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
        if (!line && data.length) {
          const event = data.join('\n');
          data = [];
          yield event;
        }
      }
    }
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof ServiceUnavailableException) throw error;
    throw incomplete();
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

function parseFrame(data: string) {
  try { return record(JSON.parse(data)); } catch { throw incomplete(); }
}

async function readChatStream(response: Response, { signal, observe }: CallOptions) {
  let text = '';
  let stopped = false;
  for await (const data of streamData(response, signal)) {
    if (data === '[DONE]') {
      if (!stopped || !text.trim()) throw incomplete();
      return text.trim();
    }
    const frame = parseFrame(data);
    if (frame.error || !Array.isArray(frame.choices) || frame.choices.length > 1) throw incomplete();
    if (frame.usage) observe(frame);
    if (frame.choices.length === 0) continue;
    if (stopped) throw incomplete();
    const choice = record(frame.choices[0]);
    if (choice.index !== undefined && choice.index !== 0) throw incomplete();
    const delta = record(choice.delta);
    if (delta.tool_calls || delta.function_call || delta.refusal) throw incomplete();
    if (delta.content != null) {
      if (typeof delta.content !== 'string') throw incomplete();
      text += delta.content;
      if (text.length > 8_000) throw incomplete();
    }
    if (choice.finish_reason != null) {
      if (choice.finish_reason !== 'stop') throw incomplete();
      stopped = true;
    }
  }
  throw incomplete();
}

function completedResponseText(value: unknown) {
  const response = record(value);
  if (response.status !== 'completed' || !Array.isArray(response.output)) throw incomplete();
  const text: string[] = [];
  for (const item of response.output.map(record)) {
    if (item.type === 'reasoning') continue;
    if (item.type !== 'message' || item.role !== 'assistant' || item.status !== 'completed' || !Array.isArray(item.content)) throw incomplete();
    for (const part of item.content.map(record)) {
      if (part.type !== 'output_text' || typeof part.text !== 'string') throw incomplete();
      text.push(part.text);
    }
  }
  return text.join('');
}

async function readResponsesStream(response: Response, { signal, observe }: CallOptions) {
  let text = '';
  for await (const data of streamData(response, signal)) {
    const frame = parseFrame(data);
    switch (frame.type) {
      case 'response.output_text.delta':
        if (typeof frame.delta !== 'string') throw incomplete();
        text += frame.delta;
        if (text.length > 8_000) throw incomplete();
        break;
      case 'response.completed': {
        const completed = record(frame.response);
        observe(completed);
        if (!text.trim() || text !== completedResponseText(completed)) throw incomplete();
        return text.trim();
      }
      case 'error':
      case 'response.failed':
      case 'response.incomplete':
      case 'response.refusal.delta':
      case 'response.refusal.done':
      case 'response.function_call_arguments.delta':
      case 'response.function_call_arguments.done':
        if (frame.response) observe(frame.response);
        throw incomplete();
      case 'response.output_item.added':
      case 'response.output_item.done': {
        const item = record(frame.item);
        if (item.type !== 'message' && item.type !== 'reasoning') throw incomplete();
        break;
      }
    }
  }
  throw incomplete();
}

export async function completeModelText(config: ModelConfig, options: CallOptions) {
  const { messages, maxTokens, temperature, signal, observe } = options;
  const base = config.apiBase.replace(/\/+$/, '');
  const streaming = process.env.NODE_ENV !== 'production' && process.env.AI_MODEL_STREAM_ENABLED === 'true';
  const responses = streaming && config.provider === 'openai' && base === 'https://api.openai.com/v1';
  const body = responses
    ? { model: config.modelName, input: messages.map(({ role, content }) => ({ role: role === 'system' ? 'developer' : role, content })), max_output_tokens: maxTokens, stream: true, store: false }
    : { model: config.modelName, messages, temperature, max_tokens: maxTokens, stream: streaming,
        ...(streaming ? { stream_options: { include_usage: true } } : {}) };
  const response = await fetch(`${base}/${responses ? 'responses' : 'chat/completions'}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey}` },
    redirect: 'error', body: JSON.stringify(body), signal,
  });
  if (!response.ok) throw new ServiceUnavailableException('模型服务暂不可用，本轮不扣点');
  if (streaming) return responses ? readResponsesStream(response, options) : readChatStream(response, options);
  const payload = await response.json();
  observe(payload);
  const choice = payload?.choices?.[0];
  if (choice?.finish_reason !== 'stop' || typeof choice.message?.content !== 'string'
    || choice.message.tool_calls?.length || choice.message.function_call || choice.message.refusal) throw incomplete();
  return choice.message.content.trim();
}
