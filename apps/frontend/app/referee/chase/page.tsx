'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { Alert, Button, Empty, Spin, Tag } from 'antd';
import { ReloadOutlined } from '@ant-design/icons';
import { useSession } from 'next-auth/react';
import { apiFetch } from '@/lib/api';

type Tournament = { id: string; name: string };
type ChaseMatch = {
  id: string;
  competitionId: string;
  competitionName: string;
  round: string;
  status: string;
  team1: { id: string; name: string } | null;
  team2: { id: string; name: string } | null;
  team1Wins: number;
  team2Wins: number;
  current: { gameNo: number; status: string; side1Score: number; side2Score: number } | null;
};

export default function RefereeChaseListPage() {
  const { data: session, status } = useSession();
  const token = session?.user?.accessToken;
  const [rows, setRows] = useState<Array<ChaseMatch & { tournamentName: string }>>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!token) return;
    const controller = new AbortController();
    (async () => {
      try {
        const tournaments = await apiFetch<Tournament[]>('/referee/tournaments', { token, signal: controller.signal });
        const all: Array<ChaseMatch & { tournamentName: string }> = [];
        for (const tournament of tournaments) {
          const matches = await apiFetch<ChaseMatch[]>(`/team-chase/tournaments/${tournament.id}/matches`, { token, signal: controller.signal });
          for (const match of matches) all.push({ ...match, tournamentName: tournament.name });
        }
        if (!controller.signal.aborted) { setRows(all); setError(''); }
      } catch (err) {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : '加载追分赛对阵失败');
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    })();
    return () => controller.abort();
  }, [token]);

  if (status === 'loading') return <div className="grid min-h-screen place-items-center"><Spin /></div>;
  if (!token) return <main className="!p-6"><Alert type="info" title="请使用裁判账号登录" /></main>;

  return <main className="min-h-screen bg-gradient-to-b from-blue-50 to-white !px-4 !py-5 text-slate-900">
    <div className="!mx-auto flex max-w-4xl flex-col gap-4">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-black">追分赛</h1>
        <div className="flex gap-2">
          <Button icon={<ReloadOutlined />} onClick={() => window.location.reload()}>刷新</Button>
          <Button href="/referee">返回</Button>
        </div>
      </div>
      <p className="text-sm text-slate-500">按赛事选择一场对阵开始记分。累计到目标分的一方赢下本局，到节点会提示换人。</p>
      {error && <Alert type="error" showIcon title={error} />}
      {loading ? <div className="!py-10 text-center"><Spin /></div> : rows.length ? <section className="flex flex-col gap-3">
        {rows.map((row) => <Link key={row.id} href={`/referee/chase/${row.id}`} className="flex items-center justify-between gap-4 rounded-2xl border border-blue-100 bg-white !p-4 shadow-sm hover:border-blue-400">
          <div>
            <p className="text-xs text-slate-400">{row.tournamentName} · {row.competitionName}</p>
            <h3 className="!mt-1 font-black">{row.team1?.name ?? '待定'} vs {row.team2?.name ?? '待定'}</h3>
            <p className="!mt-1 text-sm text-slate-500">
              局分 {row.team1Wins}:{row.team2Wins}
              {row.current ? ` · 第${row.current.gameNo}局 ${row.current.side1Score}:${row.current.side2Score}` : ' · 未开始'}
            </p>
          </div>
          <Tag color={row.status === 'COMPLETED' ? 'default' : row.status === 'LIVE' ? 'red' : 'blue'}>
            {row.status === 'COMPLETED' ? '已结束' : row.status === 'LIVE' ? '进行中' : '未开始'}
          </Tag>
        </Link>)}
      </section> : <Empty description="当前账号下没有追分赛对阵" />}
    </div>
  </main>;
}
