'use client';

import { useEffect, useRef, useState } from 'react';
import { ArrowLeftOutlined, DeleteOutlined, DownloadOutlined, ReloadOutlined } from '@ant-design/icons';
import { AiProgressCard } from './AiProgressCard';

type Item = { messageId: string; feature: string; charged: number; createdAt: string; preview?: string; tournamentName?: string };
type Page = { items: Item[]; next: string | null };
type Report = { filename: string; markdown: string; snapshotAt: string };
type Result = { messageId: string; status: string; text: string | null; report?: Report; progressSummary?: unknown };
const labels: Record<string, string> = { CHAT: '普通聊天', EVENT_QUERY: '赛事问答', PROGRESS: '进度分析', SCHEDULING_ADVICE: '场地调度建议', REPORT: '赛事报告' };
const time = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'short' });

export function AiRequestHistory({ apiBase, token, tournamentId, conversationId, eventMode, onClose, onDownload, onDeleted }: {
  apiBase: string; token: string; tournamentId?: string; conversationId?: string; eventMode: boolean; onClose: () => void; onDownload: (report: Report) => void;
  onDeleted: (messageId: string) => void;
}) {
  const [page, setPage] = useState<Page>({ items: [], next: null });
  const [result, setResult] = useState<Result | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [before, setBefore] = useState<string>();
  const active = useRef<AbortController | null>(null);
  const first = useRef<HTMLButtonElement>(null);

  useEffect(() => { first.current?.focus(); }, []);
  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams({ mode: eventMode ? 'event' : 'chat' });
    if (eventMode && tournamentId) query.set('tournamentId', tournamentId);
    if (conversationId) query.set('conversationId', conversationId);
    if (before) query.set('before', before);
    fetch(`${apiBase}/ai-chat/request-history?${query}`, {
      headers: { Authorization: `Bearer ${token}` }, cache: 'no-store', signal: controller.signal,
    }).then(async response => {
      if (!response.ok) throw new Error('历史加载失败，请刷新重试。');
      return response.json() as Promise<Page>;
    }).then(data => {
      if (controller.signal.aborted) return;
      setPage(previous => ({ items: before ? [...previous.items, ...data.items.filter(item => !previous.items.some(old => old.messageId === item.messageId))] : data.items, next: data.next }));
    }).catch(cause => { if (!controller.signal.aborted) setError(cause.message); })
      .finally(() => { if (!controller.signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, [apiBase, token, eventMode, tournamentId, conversationId, before, revision]);
  useEffect(() => () => active.current?.abort(), []);

  async function open(item: Item) {
    if (busy || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError('');
    try {
      const response = await fetch(`${apiBase}/ai-chat/${eventMode ? 'event-requests' : 'chat-requests'}/${encodeURIComponent(item.messageId)}`, {
        headers: { Authorization: `Bearer ${token}` }, cache: 'no-store', signal: controller.signal,
      });
      if (!response.ok) throw new Error('无法打开该结果，记录或访问权限可能已变化。');
      const data = await response.json() as Result;
      if (data.messageId !== item.messageId || data.status !== 'SETTLED' || typeof data.text !== 'string') throw new Error('该结果暂不可查看。');
      if (!controller.signal.aborted) setResult(data);
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '结果读取失败。');
    } finally {
      if (active.current === controller) active.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  function resetList() {
    setBusy(true);
    setError('');
    setBefore(undefined);
    setPage({ items: [], next: null });
    setRevision(n => n + 1);
  }

  async function remove() {
    if (!result || !confirmDelete || busy || active.current) return;
    const { messageId } = result;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError('');
    let refresh = false;
    try {
      const response = await fetch(`${apiBase}/ai-chat/request-history/${encodeURIComponent(messageId)}`, {
        method: 'DELETE', headers: { Authorization: `Bearer ${token}` }, cache: 'no-store', signal: controller.signal,
      });
      if (response.status !== 204) throw new Error('未能确认删除，请重试或刷新核对。');
      if (controller.signal.aborted) return;
      onDeleted(messageId);
      setResult(null);
      setConfirmDelete(false);
      refresh = true;
      resetList();
      first.current?.focus();
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '未能确认删除。');
    } finally {
      if (active.current === controller) active.current = null;
      if (!controller.signal.aborted && !refresh) setBusy(false);
    }
  }

  const icon = 'grid h-8 w-8 place-items-center rounded-md text-slate-700 hover:bg-slate-100 disabled:opacity-50';
  return (
    <section aria-label="请求历史" className="flex min-h-0 flex-1 flex-col bg-white">
      <div className="flex shrink-0 items-center gap-2 border-b border-slate-200 px-3 py-2">
        <button ref={first} type="button" className={icon} title={result ? '返回列表' : '返回聊天'} aria-label={result ? '返回列表' : '返回聊天'}
          disabled={!!result && busy} onClick={() => { if (result) { setResult(null); setConfirmDelete(false); setError(''); } else onClose(); }}><ArrowLeftOutlined /></button>
        <h3 className="flex-1 text-sm font-semibold">{result ? '历史回复' : eventMode ? '赛事辅助历史' : '普通聊天历史'}</h3>
        {!result ? <button type="button" className={icon} title="刷新历史" aria-label="刷新历史" disabled={busy}
          onClick={resetList}><ReloadOutlined /></button> : null}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-3 text-sm text-slate-800" aria-busy={busy}>
        {error ? <p role="alert" className="mb-2 break-words text-xs text-red-700">{error}</p> : null}
        {result ? <>
          <AiProgressCard summary={result.progressSummary} />
          <p className="whitespace-pre-wrap break-words">{result.text}</p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {result.report && typeof result.report.filename === 'string' && result.report.filename.endsWith('.md') && typeof result.report.markdown === 'string'
              ? <button type="button" disabled={busy || confirmDelete} className="inline-flex items-center gap-2 rounded-md border border-sky-200 px-3 py-2 text-xs text-sky-800 disabled:opacity-50"
                onClick={() => onDownload(result.report!)}><DownloadOutlined />下载 Markdown</button> : null}
            {!confirmDelete ? <button type="button" disabled={busy} aria-label="删除历史回复" title="删除历史回复"
              onClick={() => setConfirmDelete(true)} className={`${icon} text-red-700`}><DeleteOutlined /></button> : null}
          </div>
          {confirmDelete ? <div className="mt-3 rounded-md border border-red-200 p-3 text-xs">
            <p>删除这条回复及其附件？删除后无法恢复，已扣积分不退回。</p>
            <div className="mt-2 flex flex-wrap gap-2">
              <button type="button" disabled={busy} onClick={() => setConfirmDelete(false)} className="rounded-md border border-slate-300 px-3 py-2 disabled:opacity-50">取消</button>
              <button type="button" disabled={busy} onClick={() => void remove()} className="rounded-md bg-red-700 px-3 py-2 text-white disabled:opacity-50">{busy ? '正在删除…' : '确认删除'}</button>
            </div>
          </div> : null}
        </> : <>
          <ul className="divide-y divide-slate-100">
            {page.items.map(item => <li key={item.messageId}>
              <button type="button" disabled={busy} onClick={() => void open(item)} className="w-full rounded-md px-2 py-2.5 text-left hover:bg-slate-50 disabled:opacity-60">
                <span className="block break-words font-medium">{item.preview || labels[item.feature] || '赛事辅助'}</span>
                <span className="mt-1 block break-words text-xs text-slate-600">{item.tournamentName ? `${item.tournamentName} · ` : ''}{time.format(new Date(item.createdAt))} · {item.charged} 点</span>
              </button>
            </li>)}
          </ul>
          {busy ? <p role="status" className="px-2 py-3 text-xs text-slate-600">正在加载…</p> : null}
          {!busy && !error && !page.items.length ? <p className="px-2 py-3 text-xs text-slate-600">暂无可查看的历史回复。</p> : null}
          {page.next ? <button disabled={busy} type="button" className="px-2 py-3 text-xs text-sky-800"
            onClick={() => { setBusy(true); setError(''); setBefore(page.next!); setRevision(n => n + 1); }}>加载更多</button> : null}
        </>}
      </div>
    </section>
  );
}
