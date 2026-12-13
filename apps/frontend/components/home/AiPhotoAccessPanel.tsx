'use client';

import { useEffect, useRef, useState } from 'react';

export type PhotoAccessTarget = { type: 'TOURNAMENT' | 'ACTIVITY'; id: string };

type Summary = {
  targetId: string;
  targetType: PhotoAccessTarget['type'];
  title: string;
  status: string;
  photoCount: number | null;
  requestedAt: string | null;
  href: string | null;
};

const labels: Record<string, string> = {
  APPROVED: '已开通', NOT_REQUESTED: '未申请', PENDING: '待审核',
  REJECTED: '已驳回', REVOKED: '已撤销', UNKNOWN: '状态待核对',
};
const time = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'short' });

type PanelProps = {
  apiBase: string;
  token: string;
  onClose: () => void;
  onNavigate: (href: string) => void;
};

export function AiPhotoAccessPanel({ initialTarget, ...props }: PanelProps & { initialTarget: PhotoAccessTarget | null }) {
  const [target, setTarget] = useState(initialTarget);
  if (target) return <PhotoAccessSummary key={`${target.type}:${target.id}`} {...props} target={target}
    onClose={initialTarget ? props.onClose : () => setTarget(null)} />;
  return <PhotoActivityPicker {...props} onSelect={id => setTarget({ type: 'ACTIVITY', id })} />;
}

function PhotoActivityPicker({ apiBase, token, onClose, onSelect }: PanelProps & { onSelect: (id: string) => void }) {
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState({ value: '', revision: 0 });
  const [result, setResult] = useState<{ revision: number; items: { id: string; title: string }[]; error?: string }>();
  useEffect(() => {
    const controller = new AbortController();
    fetch(`${apiBase}/ai-chat/photo-activities?search=${encodeURIComponent(query.value)}`, {
      headers: { Authorization: `Bearer ${token}` }, cache: 'no-store', signal: controller.signal,
    }).then(async response => {
      if (!response.ok) throw new Error('无法读取可查询的图片活动。');
      const items = await response.json() as { id: string; title: string }[];
      if (!controller.signal.aborted) setResult({ revision: query.revision, items });
    }).catch(() => {
      if (!controller.signal.aborted) setResult({ revision: query.revision, items: [], error: '无法读取可查询的图片活动。' });
    });
    return () => controller.abort();
  }, [apiBase, token, query]);
  const current = result?.revision === query.revision ? result : undefined;
  return (
    <section aria-label="选择图片活动" className="min-h-0 flex-1 overflow-y-auto p-4 text-sm">
      <button type="button" onClick={onClose} className="text-sky-800 underline">返回聊天</button>
      <form className="my-3 flex gap-2" onSubmit={event => {
        event.preventDefault();
        setQuery(previous => ({ value: search.trim(), revision: previous.revision + 1 }));
      }}>
        <input aria-label="活动名称" placeholder="搜索图片活动" value={search} maxLength={80}
          onChange={event => setSearch(event.target.value)} className="min-w-0 flex-1 rounded-md border border-slate-300 px-2 py-1" />
        <button type="submit" className="rounded-md border border-slate-300 px-3 py-1">搜索</button>
      </form>
      {!current ? <p role="status">正在加载活动…</p> : current.error ? <p role="alert">{current.error}</p> : (
        current.items.length ? <ul className="divide-y divide-slate-200">
          {current.items.map(item => <li key={item.id}>
            <button type="button" onClick={() => onSelect(item.id)} className="w-full break-words px-2 py-2 text-left text-sky-800">{item.title}</button>
          </li>)}
        </ul> : <p>没有符合条件的图片活动。</p>
      )}
    </section>
  );
}

function PhotoAccessSummary({ apiBase, token, target, onClose, onNavigate }: PanelProps & { target: PhotoAccessTarget }) {
  const [summary, setSummary] = useState<Summary | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const active = useRef<AbortController | null>(null);

  async function query(entryStatus?: 'APPROVED' | 'NOT_REQUESTED') {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError('');
    setSummary(null);
    try {
      const response = await fetch(`${apiBase}/ai-chat/photo-access/${target.type}/${encodeURIComponent(target.id)}`, {
        headers: { Authorization: `Bearer ${token}` }, cache: 'no-store', signal: controller.signal,
      });
      if (!response.ok) throw new Error(response.status === 403 || response.status === 404
        ? '目标不存在或当前账号无权查看。' : '暂时无法查询，请重试。');
      const result: Summary = await response.json();
      if (controller.signal.aborted) return;
      if (result.targetId !== target.id || result.targetType !== target.type || !Object.hasOwn(labels, result.status)) {
        throw new Error('图片管理状态待核对，请重试。');
      }
      setSummary(result);
      const base = target.type === 'TOURNAMENT' ? '/nicaiyixiahh/competitions' : '/nicaiyixiahh/photo-activities';
      const expected = result.status === 'APPROVED' ? `${base}/${encodeURIComponent(target.id)}/photos`
        : result.status === 'NOT_REQUESTED' ? '/nicaiyixiahh/photo-activities' : null;
      if (entryStatus === result.status && expected && result.href === expected) onNavigate(expected);
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '图片管理状态查询失败。');
    } finally {
      if (active.current === controller) active.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  useEffect(() => {
    void query();
    return () => { active.current?.abort(); active.current = null; };
    // The panel is keyed by the authenticated account and target.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [apiBase, token, target.type, target.id]);

  return (
    <section className="min-h-0 flex-1 overflow-y-auto p-4 text-sm" aria-label="图片管理授权" aria-busy={busy}>
      <div className="mb-4 flex items-center justify-between gap-2">
        <button type="button" onClick={onClose} className="text-sky-800 underline">返回聊天</button>
        <button type="button" disabled={busy} onClick={() => void query()} className="text-sky-800 underline disabled:opacity-50">刷新状态</button>
      </div>
      {busy && <p role="status">正在核对授权…</p>}
      {error && <p role="alert" className="text-red-700">{error}</p>}
      {summary && <div className="space-y-2">
        <h3 className="break-words font-semibold">{summary.title}</h3>
        <p>图片管理 · {labels[summary.status]}</p>
        {summary.requestedAt && Number.isFinite(Date.parse(summary.requestedAt)) && <p>申请时间 {time.format(new Date(summary.requestedAt))}（北京时间）</p>}
        {summary.status === 'APPROVED' && summary.photoCount !== null && <p>图片 {summary.photoCount} 张</p>}
        {summary.href && (summary.status === 'APPROVED' || summary.status === 'NOT_REQUESTED') && (
          <button type="button" onClick={() => void query(summary.status === 'APPROVED' ? 'APPROVED' : 'NOT_REQUESTED')} className="rounded-md bg-sky-800 px-3 py-2 text-xs text-white">
            {summary.status === 'APPROVED' ? '打开图片管理' : '打开图片中心'}
          </button>
        )}
      </div>}
    </section>
  );
}
