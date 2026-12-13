'use client';

import { useEffect, useRef, useState } from 'react';
import { ArrowLeftOutlined, DeleteOutlined, PlusOutlined, ReloadOutlined } from '@ant-design/icons';

export type AiConversation = { id: string; createdAt: string; updatedAt: string };
type Page = { items: AiConversation[]; next: string | null };

const time = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'short' });
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isConversationId(value: unknown): value is string {
  return typeof value === 'string' && uuid.test(value);
}

function isConversation(value: unknown): value is AiConversation {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<AiConversation>;
  return isConversationId(item.id) && typeof item.createdAt === 'string' && Number.isFinite(Date.parse(item.createdAt))
    && typeof item.updatedAt === 'string' && Number.isFinite(Date.parse(item.updatedAt));
}

export function conversationLabel(item: AiConversation) {
  return `会话 ${time.format(new Date(item.createdAt))} · ${item.id.slice(0, 4)}`;
}

export function AiConversationList({ apiBase, token, tournamentId, selectedId, onSelect, onDelete, onClose }: {
  apiBase: string;
  token: string;
  tournamentId?: string;
  selectedId: string | null;
  onSelect: (id: string | null, item?: AiConversation) => void;
  onDelete: (id: string) => void;
  onClose: () => void;
}) {
  const [page, setPage] = useState<Page>({ items: [], next: null });
  const [busy, setBusy] = useState<'list' | 'create' | 'delete' | null>('list');
  const [confirmDelete, setConfirmDelete] = useState<AiConversation | null>(null);
  const [error, setError] = useState('');
  const [pageRequest, setPageRequest] = useState<{ before?: string }>({});
  const mutation = useRef<AbortController | null>(null);
  const back = useRef<HTMLButtonElement>(null);

  useEffect(() => { back.current?.focus(); }, []);
  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams({ mode: tournamentId ? 'event' : 'chat' });
    if (tournamentId) query.set('tournamentId', tournamentId);
    if (pageRequest.before) query.set('before', pageRequest.before);
    fetch(`${apiBase}/ai-chat/conversations?${query}`, {
      headers: { Authorization: `Bearer ${token}` }, cache: 'no-store', signal: controller.signal,
    }).then(async response => {
      if (!response.ok) throw new Error('会话列表加载失败，请重试。');
      const data: Page = await response.json();
      if (!Array.isArray(data?.items) || !data.items.every(isConversation) || (data.next !== null && !isConversationId(data.next))) {
        throw new Error('会话列表暂不可用。');
      }
      if (!controller.signal.aborted) {
        setPage(previous => ({
          items: pageRequest.before
            ? [...previous.items, ...data.items.filter(item => !previous.items.some(old => old.id === item.id))]
            : data.items,
          next: data.next,
        }));
      }
    }).catch(cause => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '会话列表加载失败。');
    }).finally(() => {
      if (!controller.signal.aborted) setBusy(null);
    });
    return () => controller.abort();
  }, [apiBase, token, tournamentId, pageRequest]);
  useEffect(() => () => mutation.current?.abort(), []);

  function loadPage(before?: string) {
    setBusy('list');
    setError('');
    setPageRequest({ before });
  }

  async function create() {
    if (busy || mutation.current) return;
    const controller = new AbortController();
    mutation.current = controller;
    setBusy('create');
    setError('');
    try {
      const query = new URLSearchParams({ mode: tournamentId ? 'event' : 'chat' });
      if (tournamentId) query.set('tournamentId', tournamentId);
      const response = await fetch(`${apiBase}/ai-chat/conversations?${query}`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}` }, signal: controller.signal,
      });
      if (!response.ok) throw new Error('未能确认新建会话，请刷新列表核对。');
      const item: unknown = await response.json();
      if (!isConversation(item)) throw new Error('未能确认新建会话，请刷新列表核对。');
      if (controller.signal.aborted) return;
      onSelect(item.id, item);
      onClose();
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '新建会话失败。');
    } finally {
      if (mutation.current === controller) mutation.current = null;
      if (!controller.signal.aborted) setBusy(null);
    }
  }

  async function remove() {
    if (!confirmDelete || busy || mutation.current) return;
    const { id } = confirmDelete;
    const controller = new AbortController();
    mutation.current = controller;
    setBusy('delete');
    setError('');
    let refresh = false;
    try {
      const response = await fetch(`${apiBase}/ai-chat/conversations/${encodeURIComponent(id)}`, {
        method: 'DELETE', headers: { Authorization: `Bearer ${token}` }, signal: controller.signal,
      });
      if (response.status !== 204) {
        const payload = await response.json().catch(() => null);
        const message = payload?.message;
        throw new Error(typeof message === 'string' ? message : '删除未成功，如有进行中的请求，请等待结束后重试。');
      }
      if (controller.signal.aborted) return;
      onDelete(id);
      setConfirmDelete(null);
      setPage(previous => ({ ...previous, items: previous.items.filter(item => item.id !== id) }));
      refresh = true;
      loadPage();
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '删除会话失败。');
    } finally {
      if (mutation.current === controller) mutation.current = null;
      if (!controller.signal.aborted && !refresh) setBusy(null);
    }
  }

  const icon = 'grid h-8 w-8 shrink-0 place-items-center rounded-md text-slate-700 hover:bg-slate-100 disabled:opacity-50';
  const choose = (id: string | null, item?: AiConversation) => {
    onSelect(id, item);
    onClose();
  };

  return (
    <section aria-label="会话列表" className="flex min-h-0 flex-1 flex-col bg-white">
      <div className="flex shrink-0 items-center gap-2 border-b border-slate-200 px-3 py-2">
        <button ref={back} type="button" className={icon} title="返回聊天" aria-label="返回聊天" disabled={busy === 'create' || busy === 'delete'} onClick={onClose}><ArrowLeftOutlined /></button>
        <h3 className="flex-1 text-sm font-semibold">{tournamentId ? '赛事会话' : '普通会话'}</h3>
        <button type="button" className={icon} title="刷新会话" aria-label="刷新会话" disabled={!!busy || !!confirmDelete} onClick={() => loadPage()}><ReloadOutlined /></button>
        <button type="button" disabled={!!busy || !!confirmDelete} onClick={() => void create()}
          className="inline-flex items-center gap-1.5 rounded-md bg-sky-800 px-2.5 py-2 text-xs font-semibold text-white disabled:opacity-50"><PlusOutlined />新建</button>
      </div>
      <div aria-busy={!!busy} className="min-h-0 flex-1 overflow-y-auto p-3 text-sm text-slate-800">
        {error ? <p role="alert" className="mb-2 break-words text-xs text-red-700">{error}</p> : null}
        {confirmDelete ? (
          <div className="mb-2 rounded-md border border-red-200 p-3 text-xs">
            <p>删除「{conversationLabel(confirmDelete)}」及其聊天记录？此操作无法撤销。</p>
            <div className="mt-2 flex flex-wrap gap-2">
              <button type="button" disabled={!!busy} onClick={() => { setConfirmDelete(null); setError(''); }} className="rounded-md border border-slate-300 px-3 py-2 disabled:opacity-50">取消</button>
              <button type="button" disabled={!!busy} onClick={() => void remove()} className="rounded-md bg-red-700 px-3 py-2 text-white disabled:opacity-50">{busy === 'delete' ? '正在删除…' : '确认删除'}</button>
            </div>
          </div>
        ) : null}
        <ul className="divide-y divide-slate-100">
          <li>
            <button type="button" aria-current={selectedId === null ? 'true' : undefined} disabled={busy === 'create' || busy === 'delete' || !!confirmDelete}
              onClick={() => choose(null)} className={`w-full rounded-md px-2 py-2.5 text-left font-medium ${selectedId === null ? 'bg-sky-50 text-sky-800' : 'hover:bg-slate-50'}`}>默认会话 · 旧记录</button>
          </li>
          {page.items.map(item => (
            <li key={item.id} className="flex items-center gap-1">
              <button type="button" aria-current={selectedId === item.id ? 'true' : undefined} disabled={!!busy || !!confirmDelete}
                onClick={() => choose(item.id, item)} className={`min-w-0 flex-1 rounded-md px-2 py-2.5 text-left ${selectedId === item.id ? 'bg-sky-50 text-sky-800' : 'hover:bg-slate-50'}`}>
                <span className="block break-words font-medium">{conversationLabel(item)}</span>
                <span className="mt-1 block text-xs text-slate-600">更新于 {time.format(new Date(item.updatedAt))}</span>
              </button>
              <button type="button" disabled={!!busy || !!confirmDelete} title="删除会话" aria-label={`删除${conversationLabel(item)}`}
                onClick={() => { setError(''); setConfirmDelete(item); }} className={`${icon} text-red-700`}><DeleteOutlined /></button>
            </li>
          ))}
        </ul>
        {busy === 'list' ? <p role="status" className="px-2 py-3 text-xs text-slate-600">正在加载会话…</p> : null}
        {busy === 'create' ? <p role="status" className="px-2 py-3 text-xs text-slate-600">正在新建会话…</p> : null}
        {!busy && !error && !page.items.length ? <p className="px-2 py-3 text-xs text-slate-600">暂无新建会话。</p> : null}
        {page.next ? <button type="button" disabled={!!busy || !!confirmDelete} onClick={() => loadPage(page.next!)} className="px-2 py-3 text-xs text-sky-800 disabled:opacity-50">加载更多</button> : null}
      </div>
    </section>
  );
}
