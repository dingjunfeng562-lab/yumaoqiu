'use client';

import { Suspense, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { useSession } from 'next-auth/react';
import { Alert, Empty, Select, Space, Spin, Typography } from 'antd';
import { apiFetch } from '@/lib/api';
import { useCurrentAccess } from '@/lib/use-current-role';
import { CheckInBoard } from '@/components/check-in/CheckInBoard';

export default function CheckInPage() {
  return <Suspense fallback={<Spin />}><CheckInPageContent /></Suspense>;
}

function CheckInPageContent() {
  const query = useSearchParams();
  const { data: session } = useSession();
  const access = useCurrentAccess();
  const token = session?.user?.accessToken;
  const allowed = access.can('SCHEDULING') || access.can('SCORING');
  const [snapshot, setSnapshot] = useState<{ token: string; tournaments: Array<{ id: string; name: string }> }>();
  const tournaments = snapshot?.token === token ? snapshot?.tournaments ?? [] : [];
  const requestedIds = query.getAll('tournamentId');
  const requested = requestedIds[0];
  const requestedIsValid = requestedIds.length === 1 && tournaments.some(item => item.id === requested);
  const selected = requestedIds.length === 0 ? tournaments[0]?.id ?? '' : requestedIsValid ? requested : '';
  const unavailable = snapshot?.token === token && snapshot && requestedIds.length > 0 && !requestedIsValid;

  function selectTournament(id: string) {
    const url = new URL(window.location.href);
    url.searchParams.set('tournamentId', id);
    window.history.replaceState(null, '', url);
  }

  useEffect(() => {
    if (allowed && selected && (requested !== selected || query.getAll('tournamentId').length !== 1)) {
      selectTournament(selected);
    }
  }, [allowed, query, requested, selected]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!token || !access.ready || !allowed) return;
    const abort = new AbortController();
    apiFetch<Array<{ id: string; name: string }>>('/check-in/tournaments', { token, signal: abort.signal, cache: 'no-store', redirectOnForbidden: false })
      .then((items) => {
        if (!abort.signal.aborted) setSnapshot({ token, tournaments: items });
      })
      .catch((reason) => { if (!abort.signal.aborted) setError(reason instanceof Error ? reason.message : '加载赛事失败'); })
      .finally(() => { if (!abort.signal.aborted) setLoading(false); });
    return () => abort.abort();
  }, [token, access.ready, allowed]);
  if (access.ready && !allowed) return <Alert type="error" title="需要赛事排程或裁判分配权限才能办理签到。" />;
  return <div>
    <Space wrap style={{ marginBottom: 16 }}><Typography.Title level={3} style={{ margin: 0, marginRight: 12 }}>赛事签到</Typography.Title><Select aria-label="选择赛事" showSearch optionFilterProp="label" loading={loading} placeholder="选择赛事" value={selected || undefined} onChange={selectTournament} style={{ width: 320, maxWidth: '100%' }} options={tournaments.map((item) => ({ value: item.id, label: item.name }))} /></Space>
    {error && <Alert type="error" title={error} />}
    {unavailable && <Alert type="warning" title="链接中的赛事不可访问，请选择其他赛事。" />}
    {selected && token ? <CheckInBoard key={selected} tournamentId={selected} token={token} staff canForfeit={access.ready && access.can('SCORING')} /> : loading ? <Spin /> : !unavailable && <Empty description="暂无可管理的赛事" />}
  </div>;
}
