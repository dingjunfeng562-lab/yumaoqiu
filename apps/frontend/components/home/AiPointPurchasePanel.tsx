'use client';

import { useEffect, useRef, useState } from 'react';
import { ArrowLeftOutlined } from '@ant-design/icons';

type Offer = { skuId: string; amountFen: number; points: number; quoteVersion: string };
type Intent = Offer & { clientOrderId: string };
type Order = {
  clientOrderId: string; skuId: string; amountFen: number; points: number;
  status: string; verified: boolean; purchaseUrl: string | null; expiresAt: string | null;
};
export type PointCatalog = { purchaseEnabled: boolean; packages: Offer[] };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const terminal = new Set(['PAID', 'REFUNDED', 'EXPIRED', 'QUOTE_EXPIRED']);
const statusText: Record<string, string> = {
  CREATING: '购买入口待确认', PENDING: '待付款', PAID: '已核验付款，付费余额以权益查询为准',
  REFUNDED: '已退款', EXPIRED: '支付链接已过期', REVIEW: '订单需要人工复核',
  QUOTE_EXPIRED: '原报价已失效，请重新选择套餐',
};
const price = (fen: number) => `¥${(fen / 100).toFixed(2)}`;
export const pointPurchaseKey = (accountId: string) => `yd-ai-point-purchase:${accountId}`;

function isOffer(value: unknown): value is Offer {
  if (!value || typeof value !== 'object') return false;
  const offer = value as Partial<Offer>;
  return typeof offer.skuId === 'string' && offer.skuId.length > 0 && offer.skuId.length <= 191
    && typeof offer.amountFen === 'number' && Number.isSafeInteger(offer.amountFen) && offer.amountFen > 0
    && typeof offer.points === 'number' && Number.isSafeInteger(offer.points) && offer.points > 0
    && typeof offer.quoteVersion === 'string' && /^[a-f0-9]{64}$/.test(offer.quoteVersion);
}

export function readPurchaseIntent(accountId: string): Intent | null {
  try {
    const value = JSON.parse(localStorage.getItem(pointPurchaseKey(accountId)) ?? 'null');
    return isOffer(value) && 'clientOrderId' in value && typeof value.clientOrderId === 'string' && uuid.test(value.clientOrderId)
      ? value as Intent : null;
  } catch { return null; }
}

function verifiedLink(order: Order | null) {
  if (order?.verified !== true || order.status !== 'PENDING' || typeof order.purchaseUrl !== 'string' || typeof order.expiresAt !== 'string') return null;
  const expiry = Date.parse(order.expiresAt);
  if (!Number.isFinite(expiry) || expiry <= Date.now()) return null;
  try {
    const url = new URL(order.purchaseUrl);
    return ['https:', 'alipays:'].includes(url.protocol) && url.hostname && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

export function AiPointPurchasePanel({ apiBase, token, accountId, catalog, onClose, onRefreshCatalog }: {
  apiBase: string; token: string; accountId: string; catalog: PointCatalog | null;
  onClose: () => void; onRefreshCatalog: () => void;
}) {
  const [intent, setIntent] = useState<Intent | null>(() => readPurchaseIntent(accountId));
  const [selection, setSelection] = useState<Offer | null>(null);
  const [order, setOrder] = useState<Order | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [missing, setMissing] = useState(false);
  const active = useRef<AbortController | null>(null);

  useEffect(() => () => active.current?.abort(), []);

  async function request(target: Intent, submit: boolean) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError('');
    setMissing(false);
    setOrder(null);
    try {
      const endpoint = `${apiBase}/ai-chat/points/purchases`;
      const response = await fetch(submit ? endpoint : `${endpoint}/${encodeURIComponent(target.clientOrderId)}`, {
        method: submit ? 'POST' : 'GET', cache: 'no-store', signal: controller.signal,
        headers: { Authorization: `Bearer ${token}`, ...(submit ? { 'Content-Type': 'application/json' } : {}) },
        ...(submit ? { body: JSON.stringify({ clientOrderId: target.clientOrderId, skuId: target.skuId, quoteVersion: target.quoteVersion }) } : {}),
      });
      if (controller.signal.aborted) return;
      if (!submit && response.status === 404) {
        setMissing(true);
        throw new Error('暂未查到原订单，可用相同编号继续提交。');
      }
      if (!response.ok) {
        if (submit && response.status === 409) {
          const details = await response.json().catch(() => null);
          if (controller.signal.aborted) return;
          onRefreshCatalog();
          if (details?.code === 'AI_POINT_PURCHASE_QUOTE_CHANGED') {
            const current = readPurchaseIntent(accountId);
            if (current?.clientOrderId === target.clientOrderId) {
              localStorage.removeItem(pointPurchaseKey(accountId));
              setIntent(null);
              setSelection(null);
              throw new Error('报价已变化，请重新选择套餐并确认。');
            }
          }
          throw new Error('订单或报价需要核对，请先查询原订单。');
        }
        throw new Error('暂时无法确认订单，请稍后查询。');
      }
      const value: Order = await response.json();
      if (value.clientOrderId !== target.clientOrderId || value.skuId !== target.skuId
        || value.amountFen !== target.amountFen || value.points !== target.points || !Object.hasOwn(statusText, value.status)) {
        throw new Error('订单内容与原报价不一致，请稍后查询。');
      }
      if (!controller.signal.aborted) setOrder(value);
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '订单暂未确认。');
    } finally {
      if (active.current === controller) active.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  function confirm() {
    if (!selection || active.current || !catalog?.purchaseEnabled) return;
    const previous = readPurchaseIntent(accountId);
    if (previous && previous.clientOrderId !== order?.clientOrderId) {
      setIntent(previous);
      setSelection(null);
      setOrder(null);
      setError('已有购点记录，请先查询原订单。');
      return;
    }
    if (intent && (!order?.verified || !terminal.has(order.status))) return;
    const target = { ...selection, clientOrderId: crypto.randomUUID() };
    try { localStorage.setItem(pointPurchaseKey(accountId), JSON.stringify(target)); }
    catch { setError('浏览器无法保存订单编号，请允许本站存储后重试。'); return; }
    setIntent(target);
    setSelection(null);
    void request(target, true);
  }

  const link = verifiedLink(order);
  const canChoose = !!catalog?.purchaseEnabled && (!intent || !!order?.verified && terminal.has(order.status));
  const canResubmit = !!catalog?.purchaseEnabled && !!intent && (missing || order?.status === 'CREATING');
  const button = 'rounded-md border border-slate-200 px-3 py-2 text-xs disabled:opacity-50';
  return (
    <section aria-label="购买点数" className="flex min-h-0 flex-1 flex-col bg-white">
      <div className="flex items-center gap-2 border-b border-slate-200 px-3 py-2">
        <button type="button" aria-label="返回聊天" onClick={onClose} className={button}><ArrowLeftOutlined /></button>
        <h3 className="text-sm font-semibold">购买点数</h3>
      </div>
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3 text-sm" aria-busy={busy}>
        {error && <p role="alert" className="text-red-700">{error}</p>}
        {intent && <div className="space-y-2 rounded-md border border-slate-200 p-3">
          <p>{price(intent.amountFen)} · {intent.points} 点</p>
          <p className="text-xs text-slate-600">{order ? `${statusText[order.status]}${order.verified ? '' : ' · 暂未核实最新状态'}` : '已保存订单编号，可查询原订单。'}</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" disabled={busy} onClick={() => void request(intent, false)} className={button}>{busy ? '正在处理…' : '查询原订单'}</button>
            {canResubmit && <button type="button" disabled={busy} onClick={() => void request(intent, true)} className={button}>继续原订单</button>}
            {link && <a href={link} target="_blank" rel="noopener noreferrer" className="rounded-md bg-sky-800 px-3 py-2 text-xs text-white"
              onClick={event => {
                if (verifiedLink(order)) return;
                event.preventDefault();
                setError('支付链接已过期，请查询原订单。');
                setOrder(null);
              }}>前往支付宝付款</a>}
          </div>
        </div>}
        {canChoose && !selection && <ul className="space-y-2">
          {catalog.packages.filter(isOffer).map(offer => <li key={offer.skuId}>
            <button type="button" disabled={busy} className={`${button} w-full text-left`} onClick={() => { setError(''); setSelection(offer); }}>
              {price(offer.amountFen)} · {offer.points} 点
            </button>
          </li>)}
        </ul>}
        {canChoose && selection && <div className="space-y-2 rounded-md border border-sky-200 p-3">
          <p>支付 {price(selection.amountFen)}，购买 {selection.points} 点。</p>
          <div className="flex gap-2">
            <button type="button" onClick={() => setSelection(null)} className={button}>返回套餐</button>
            <button type="button" onClick={confirm} className="rounded-md bg-sky-800 px-3 py-2 text-xs text-white">确认并创建订单</button>
          </div>
        </div>}
        {!catalog?.purchaseEnabled && !intent && <p className="text-xs text-slate-600">购点暂未开放。</p>}
      </div>
    </section>
  );
}
