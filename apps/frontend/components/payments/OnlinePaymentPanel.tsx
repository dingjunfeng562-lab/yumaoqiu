import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Modal, QRCode, Space, Spin, Typography } from 'antd';
import { apiFetch } from '@/lib/api';
import { registrationPaymentIntentKey, type PaymentItemView, yuan } from '@/lib/payments';

type OnlineView = {
  status: 'AVAILABLE' | 'PROCESSING' | 'AWAITING_PAYMENT' | 'SETTLED' | 'REVIEW';
  purchaseUrl: string | null;
  canPurchase: boolean;
  canConsume: boolean;
  entitlementUnavailable?: boolean;
  remaining: number | null;
  quotaUnit: 'COUNT' | 'POINT' | null;
  quotaAmount: number | null;
  priceFen?: number;
};

export function OnlinePaymentPanel({ competitionId, groupId, items, eligibleIds, token, guestToken, returnId, onSettled }: {
  competitionId: string;
  groupId: string;
  items: PaymentItemView[];
  eligibleIds: string[];
  token?: string;
  guestToken?: string;
  returnId?: string;
  onSettled: () => void;
}) {
  const intentKey = registrationPaymentIntentKey(competitionId, groupId);
  const [registrationIntent] = useState(() => {
    if (returnId || typeof window === 'undefined') return false;
    try {
      const age = Date.now() - Number(sessionStorage.getItem(intentKey));
      return age >= 0 && age < 120_000;
    } catch { return false; }
  });
  const [selection, setSelection] = useState<string | null | undefined>(returnId);
  const eligible = items.filter((item) => item.status === 'UNPAID' && eligibleIds.includes(item.id));
  const automaticItem = registrationIntent && selection === undefined && items.length === 1 ? eligible[0] : undefined;
  const selected = items.find((item) => item.id === selection) ?? automaticItem;

  function clearIntent() {
    try { sessionStorage.removeItem(intentKey); } catch { /* storage is optional */ }
  }
  return (
    <>
      {eligible.length ? (
        <Space wrap className="mt-4">
          {eligible.map((item) => (
            <Button key={item.id} type="primary" onClick={() => setSelection(item.id)}>
              {eligible.length === 1 ? '支付宝缴费' : `支付宝缴费 · ${item.itemName}`}
            </Button>
          ))}
        </Space>
      ) : null}
      {selected ? (
        <OnlinePaymentModal key={selected.id} item={selected} token={token}
          basePath={guestToken
            ? `/payments/guest/${encodeURIComponent(competitionId)}/${encodeURIComponent(guestToken)}/online`
            : '/payments/online'}
          launch={selected.id !== returnId} intentKey={intentKey}
          onSettled={onSettled} close={() => { clearIntent(); setSelection(null); }} />
      ) : null}
    </>
  );
}

function OnlinePaymentModal({ item, token, basePath, launch, intentKey, onSettled, close }: {
  item: PaymentItemView;
  token?: string;
  basePath: string;
  launch: boolean;
  intentKey: string;
  onSettled: () => void;
  close: () => void;
}) {
  const [view, setView] = useState<OnlineView>();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const requestedPurchaseAt = useRef(0);
  const path = `${basePath}/${encodeURIComponent(item.id)}`;

  useEffect(() => {
    const request = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function read() {
      try {
        const result = await apiFetch<OnlineView>(path, { token, cache: 'no-store', redirectOnForbidden: false, signal: request.signal });
        if (request.signal.aborted) return;
        setView(result);
        setError('');
        if (result.status === 'SETTLED') {
          onSettled();
          return;
        }
        if (result.status === 'REVIEW') return;
        if (launch && result.purchaseUrl) {
          try { sessionStorage.removeItem(intentKey); } catch { /* storage is optional */ }
          if (window.matchMedia('(max-width: 767px) and (pointer: coarse)').matches) {
            window.location.replace(result.purchaseUrl);
            return;
          }
        }
        if (launch && result.canPurchase && !requestedPurchaseAt.current) {
          requestedPurchaseAt.current = Date.now();
          setSubmitting(true);
          try {
            await apiFetch(`${path}/purchase`, { method: 'POST', token, redirectOnForbidden: false, signal: request.signal });
          } finally {
            if (!request.signal.aborted) setSubmitting(false);
          }
        }
      } catch (cause) {
        if (request.signal.aborted) return;
        setError(cause instanceof Error ? cause.message : '暂时无法查询缴费状态');
      }
      const awaitingLink = launch && requestedPurchaseAt.current > 0 && Date.now() - requestedPurchaseAt.current < 25_000;
      timer = setTimeout(() => void read(), awaitingLink ? 2_000 : 15_000);
    }
    void read();
    return () => { request.abort(); clearTimeout(timer); };
  }, [intentKey, launch, onSettled, path, reload, token]);

  async function start(action: 'purchase' | 'consume') {
    setSubmitting(true);
    setError('');
    try {
      await apiFetch(`${path}/${action}`, { method: 'POST', token, redirectOnForbidden: false });
      setView(undefined);
      setReload((current) => current + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '暂时无法处理线上缴费');
    } finally {
      setSubmitting(false);
    }
  }

  const unit = view?.quotaUnit === 'POINT' ? '积分' : '次';
  // 能查到权益但没有任何可执行动作：说明套餐/查单能力暂不可用，给出可理解的说明而不是一片空白。
  const idle = view?.status === 'AVAILABLE' && !view.purchaseUrl && !view.canPurchase && !view.canConsume && !view.entitlementUnavailable;
  return (
    <Modal open title={`支付宝缴费 · ${item.itemName}`} onCancel={close} footer={<Button onClick={close}>关闭</Button>}>
      <Space orientation="vertical" style={{ width: '100%' }}>
        {error ? <Alert showIcon type="warning" title={error} /> : null}
        {!view && !error ? <Spin /> : null}
        {view?.status === 'SETTLED' ? <Alert showIcon type="success" title="缴费成功" /> : null}
        {view?.status === 'REVIEW' ? <Alert showIcon type="warning" title="请联系组委会核对这一笔缴费" /> : null}
        {view?.entitlementUnavailable ? <Alert showIcon type="warning" title="暂时无法核验支付宝权益，请稍后再试。" /> : null}
        {idle ? <Alert showIcon type="info" title="当前暂时无法在线缴费，请稍后刷新或使用手动转账；仍不行请联系组委会。" /> : null}
        {view?.status === 'PROCESSING' ? (
          <Alert showIcon type="info" title="正在准备付款入口或核验结果，请勿重复转账" />
        ) : null}
        {view?.quotaAmount && view.status !== 'SETTLED' && view.status !== 'REVIEW' ? (
          <Typography.Text>本项目需要 {view.quotaAmount}{unit}{view.remaining !== null ? `，剩余 ${view.remaining}${unit}` : ''}</Typography.Text>
        ) : null}
        {view?.canConsume ? <Button type="primary" loading={submitting} onClick={() => void start('consume')}>确认使用权益</Button> : null}
        {view?.canPurchase && view.priceFen != null ? (
          <Button type="primary" loading={submitting} onClick={() => void start('purchase')}>
            {view.quotaUnit ? `购买并用于本次报名 · ${yuan(view.priceFen)}` : `创建付款 · ${yuan(view.priceFen)}`}
          </Button>
        ) : null}
        {view?.purchaseUrl && !view.canConsume ? (
          <Space orientation="vertical" align="center" style={{ width: '100%' }}>
            <Typography.Text strong>打开支付宝扫一扫付款</Typography.Text>
            <QRCode value={view.purchaseUrl} size={208} type="svg" />
            <Button type="primary" href={view.purchaseUrl} target="_blank" rel="noopener noreferrer">打开支付宝付款</Button>
          </Space>
        ) : null}
      </Space>
    </Modal>
  );
}
