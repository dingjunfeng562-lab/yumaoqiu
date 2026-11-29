'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useSession } from 'next-auth/react';
import { Alert, Button, Card, Image, Result, Space, Spin, Tag, Typography } from 'antd';
import { ReloadOutlined } from '@ant-design/icons';
import { apiFetch } from '@/lib/api';
import { type PaymentGroupView, uploadUrl, yuan } from '@/lib/payments';
import { loadExistingGuestPayment } from '@/lib/registration-payment';
import { PaymentItemsTable, paymentGroupState } from './PaymentGroups';
import { OnlinePaymentPanel } from './OnlinePaymentPanel';

// 接口返回 null 时响应体为空，按「没有缴费信息」处理。
const emptyAsNull = (error: unknown) => (error instanceof SyntaxError ? null : Promise.reject(error));

/** 收费项目提交后进入缴费页；游客凭报名编号，登录用户凭账号。 */
export function PaymentCheckout({ competitionId, guestToken, groupId, onlineRegistrationId, existingGuestPayment }: {
  competitionId: string; guestToken?: string; groupId?: string; onlineRegistrationId?: string; existingGuestPayment?: boolean;
}) {
  const { data: session, status } = useSession();
  const token = session?.user?.accessToken;
  const guest = !!guestToken || !!existingGuestPayment;
  const [group, setGroup] = useState<PaymentGroupView | null>(null);
  const [onlineIds, setOnlineIds] = useState<string[]>();
  const [loaded, setLoaded] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');

  const fetchGroup = useCallback(async (refresh = false) => {
    if (guestToken) {
      return apiFetch<PaymentGroupView | null>(
        `/payments/guest/${competitionId}/${encodeURIComponent(guestToken)}`,
        { redirectOnForbidden: false, cache: 'no-store' },
      ).catch(emptyAsNull);
    }
    if (existingGuestPayment) return loadExistingGuestPayment(competitionId, groupId, refresh);
    if (!token) return null;
    const groups = await apiFetch<PaymentGroupView[]>('/payments/me', { token, redirectOnForbidden: false, cache: 'no-store' });
    const matching = groups.filter((item) => item.competitionId === competitionId);
    const returnedGroup = matching.find((item) => onlineRegistrationId && item.items.some((entry) => entry.id === onlineRegistrationId));
    return returnedGroup ?? (groupId ? matching.find((item) => item.groupId === groupId) : matching[0]) ?? null;
  }, [competitionId, groupId, guestToken, existingGuestPayment, onlineRegistrationId, token]);

  const fetchOnlineIds = useCallback(async (signal?: AbortSignal) => {
    if (guestToken) {
      try {
        const { ids } = await apiFetch<{ ids: string[] }>(
          `/payments/guest/${encodeURIComponent(competitionId)}/${encodeURIComponent(guestToken)}/online/options`,
          { cache: 'no-store', redirectOnForbidden: false, signal },
        );
        return ids;
      } catch {
        return [];
      }
    }
    if (!token || guest) return [];
    try {
      const { ids } = await apiFetch<{ ids: string[] }>(`/payments/online/options/${encodeURIComponent(competitionId)}`, {
        token, cache: 'no-store', redirectOnForbidden: false, signal,
      });
      return ids;
    } catch {
      return [];
    }
  }, [competitionId, guest, guestToken, token]);

  useEffect(() => {
    if (status === 'loading') return;
    let alive = true;
    fetchGroup()
      .then((result) => { if (alive) setGroup(result); })
      .catch((err) => { if (alive) setError(err instanceof Error ? err.message : '缴费信息加载失败'); })
      .finally(() => { if (alive) setLoaded(true); });
    return () => { alive = false; };
  }, [fetchGroup, status]);

  useEffect(() => {
    const request = new AbortController();
    fetchOnlineIds(request.signal).then((ids) => { if (!request.signal.aborted) setOnlineIds(ids); });
    return () => request.abort();
  }, [fetchOnlineIds]);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    setError('');
    try {
      const [updated, ids] = await Promise.all([fetchGroup(true), fetchOnlineIds()]);
      setGroup(updated);
      setOnlineIds(ids);
    } catch (err) {
      setError(err instanceof Error ? err.message : '刷新失败');
    } finally {
      setRefreshing(false);
    }
  }, [fetchGroup, fetchOnlineIds]);

  if (!loaded) return <div className="py-16 text-center"><Spin /></div>;

  if (!group) {
    return (
      <Card>
        <Result
          status="info"
          title={error || (guest || token ? '没有找到这次报名的缴费信息' : '请登录或使用报名查询')}
          subTitle="可在首页「报名查询」输入姓名和联系方式查看缴费状态。"
          extra={<Link href="/registration-query"><Button type="primary">去报名查询</Button></Link>}
        />
      </Card>
    );
  }

  const state = paymentGroupState(group);
  const onlineActor = !!guestToken || (!!token && !guest);
  const hasOnline = onlineActor && group.items.some((item) => item.status === 'UNPAID' && onlineIds?.includes(item.id));
  const manual = group.qrImageUrl || group.instructions ? (
    <div className="grid items-start gap-6 md:grid-cols-[auto_1fr]">
      {group.qrImageUrl ? <Image src={uploadUrl(group.qrImageUrl)} alt="手动转账收款码" width={240} style={{ background: '#fff' }} /> : null}
      <div>
        {group.instructions ? (
          <Typography.Paragraph style={{ whiteSpace: 'pre-wrap' }}>{group.instructions}</Typography.Paragraph>
        ) : null}
        <ol className="list-decimal space-y-1 pl-5 text-sm font-semibold text-slate-600">
          <li>按收款码或说明转账 {yuan(group.totalDue)}</li>
          <li>转账备注写清报名人姓名和项目</li>
          <li>组委会确认收款后，缴费状态会自动更新</li>
        </ol>
      </div>
    </div>
  ) : <Typography.Text type="secondary">请联系组委会获取手动转账方式。</Typography.Text>;
  return (
    <Space orientation="vertical" size={16} style={{ width: '100%', maxWidth: 820, margin: '0 auto', display: 'flex' }}>
      {error ? <Alert type="error" showIcon title={error} /> : null}
      <Card
        title={`${group.competitionName} · ${group.groupLabel}`}
        extra={<Button icon={<ReloadOutlined />} loading={refreshing} onClick={refresh}>刷新状态</Button>}
      >
        {state === 'DUE' ? (
          <>
            <Typography.Text type="secondary">应缴金额</Typography.Text>
            <div className="mt-1 text-4xl font-black text-amber-600">{yuan(group.totalDue)}</div>
          </>
        ) : null}
        {onlineActor ? (
          <OnlinePaymentPanel competitionId={competitionId} groupId={group.groupId ?? group.entrantType}
            items={group.items} eligibleIds={onlineIds ?? []} token={token} guestToken={guestToken}
            returnId={onlineRegistrationId} onSettled={refresh} />
        ) : null}
        {state === 'DUE' && (onlineIds !== undefined || !onlineActor) ? (
          hasOnline && !group.items.some((item) => item.status === 'UNPAID' && !onlineIds?.includes(item.id)) ? (
            group.qrImageUrl || group.instructions ? <details className="mt-4">
              <summary className="cursor-pointer text-sm text-slate-600">手动转账</summary>
              <div className="mt-3">{manual}</div>
            </details> : null
          ) : <div className="mt-4">{manual}</div>
        ) : null}
        {state === 'SETTLED' ? <Result status="success" title="缴费成功" subTitle={group.totalPaid > 0 ? `已缴 ${yuan(group.totalPaid)}` : undefined} /> : null}
        {state === 'NOT_REQUIRED' ? <Result status="success" title="报名成功，本组别无需缴费" /> : null}
        {state === 'PENDING_REVIEW' ? (
          <Result status="info" title="报名待审核" subTitle="审核通过后，点上方「刷新状态」即可查看收款方式。" />
        ) : null}
        {state === 'REJECTED' ? <Result status="error" title="报名未通过审核" subTitle="可修改信息后重新报名，如有疑问请联系组委会。" /> : null}

        <div className="mt-4">
          <PaymentItemsTable items={group.items} />
        </div>
      </Card>

      {guestToken ? (
        <Card size="small">
          <Space orientation="vertical" size={4}>
            <Typography.Text type="secondary">报名编号（请保存，可用于查询报名状态）</Typography.Text>
            <Typography.Text strong copyable>{guestToken}</Typography.Text>
            <Link href={`/competitions/${competitionId}/registration-status?token=${encodeURIComponent(guestToken)}`}>查看报名状态</Link>
          </Space>
        </Card>
      ) : null}

      <div className="text-center">
        <Link href="/registration-query"><Tag color="blue" style={{ padding: '4px 12px', fontSize: 13 }}>也可以在首页「报名查询」随时查看缴费状态 →</Tag></Link>
      </div>
    </Space>
  );
}
