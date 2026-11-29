'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Alert, Button, Select, Spin, Tag, message } from 'antd';
import { useSession } from 'next-auth/react';
import { apiFetch } from '@/lib/api';

const EVENT_LABEL: Record<string, string> = {
  MENS_SINGLES: '男单', WOMENS_SINGLES: '女单', MENS_DOUBLES: '男双', WOMENS_DOUBLES: '女双', MIXED_DOUBLES: '混双',
};

type Member = { id: string; name: string; gender: string | null; affiliation: string };
type Team = { id: string; name: string; members: Member[] };
type Item = { id: string; eventType: string; sortOrder: number };
type Lineup = { itemId: string; teamId: string; player1Id: string | null; player2Id: string | null };
type Rosters = { matchId: string; items: Item[]; team1: Team | null; team2: Team | null; lineups: Lineup[] };

const isDouble = (type: string) => type === 'MENS_DOUBLES' || type === 'WOMENS_DOUBLES' || type === 'MIXED_DOUBLES';

export default function ChaseLineupPage({ params }: { params: Promise<{ matchId: string }> }) {
  const { data: session, status } = useSession();
  const token = session?.user?.accessToken;
  const [matchId, setMatchId] = useState('');
  const [data, setData] = useState<Rosters | null>(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [picks, setPicks] = useState<Record<string, string[]>>({});

  useEffect(() => { params.then((value) => setMatchId(value.matchId)); }, [params]);

  const load = useCallback(async () => {
    if (!token || !matchId) return;
    try {
      const result = await apiFetch<Rosters>(`/team-chase/matches/${matchId}/rosters`, { token });
      setData(result);
      setError('');
      const next: Record<string, string[]> = {};
      for (const lineup of result.lineups) {
        next[`${lineup.itemId}|${lineup.teamId}`] = [lineup.player1Id ?? '', lineup.player2Id ?? ''];
      }
      setPicks(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载失败');
    }
  }, [token, matchId]);

  useEffect(() => { void load(); }, [load]);

  const setPick = (itemId: string, teamId: string, index: number, value: string) => {
    setPicks((prev) => {
      const key = `${itemId}|${teamId}`;
      const current = [...(prev[key] ?? ['', ''])];
      current[index] = value;
      return { ...prev, [key]: current };
    });
  };

  const save = async () => {
    if (!token || !data) return;
    const rows: Array<{ itemId: string; teamId: string; player1Id: string; player2Id: string | null }> = [];
    for (const item of data.items) {
      for (const team of [data.team1, data.team2]) {
        if (!team) continue;
        const values = picks[`${item.id}|${team.id}`] ?? [];
        if (!values[0]) continue;
        rows.push({ itemId: item.id, teamId: team.id, player1Id: values[0], player2Id: isDouble(item.eventType) ? values[1] ?? null : null });
      }
    }
    if (!rows.length) { message.warning('还没有选择队员'); return; }
    setSaving(true);
    try {
      await apiFetch(`/team-chase/matches/${matchId}/lineups`, { token, method: 'PUT', body: JSON.stringify({ lineups: rows }) });
      message.success('阵容已保存');
      await load();
    } catch (err) {
      message.error(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const teams = useMemo(() => [data?.team1 ?? null, data?.team2 ?? null], [data]);

  if (status === 'loading') return <div className="grid min-h-screen place-items-center"><Spin /></div>;
  if (!token) return <main className="!p-6"><Alert type="info" title="请使用裁判账号登录" /></main>;
  if (!data) return <main className="!p-6">{error ? <Alert type="error" showIcon title={error} /> : <div className="!py-10 text-center"><Spin /></div>}</main>;

  return <main className="min-h-screen bg-slate-50 !px-4 !py-5">
    <div className="!mx-auto flex max-w-4xl flex-col gap-4">
      <div className="flex items-center justify-between">
        <h1 className="text-xl font-black">赛前阵容</h1>
        <div className="flex gap-2">
          <Button href={`/referee/chase/${matchId}`}>去记分</Button>
          <Button type="primary" loading={saving} onClick={save}>保存阵容</Button>
        </div>
      </div>
      <Alert type="info" showIcon title="每个项目分别选择左右两边上场的队员；双打要选两人，单打一人。保存后开始比赛时会自动带入对应项目。" />
      {error && <Alert type="error" showIcon title={error} />}
      <section className="flex flex-col gap-3">
        {data.items.map((item) => <div key={item.id} className="rounded-2xl border border-slate-200 bg-white !p-4">
          <div className="mb-2 flex items-center gap-2">
            <Tag color="blue">第 {item.sortOrder + 1} 项</Tag>
            <b>{EVENT_LABEL[item.eventType] ?? item.eventType}</b>
            {isDouble(item.eventType) ? <span className="text-xs text-slate-400">双打（选 2 人）</span> : <span className="text-xs text-slate-400">单打（选 1 人）</span>}
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            {teams.map((team) => team ? <div key={team.id}>
              <p className="mb-1 text-xs font-bold text-slate-500">{team.name}</p>
              <div className="flex gap-2">
                <Select
                  className="flex-1"
                  placeholder="选择队员"
                  value={(picks[`${item.id}|${team.id}`] ?? [])[0] || undefined}
                  onChange={(value) => setPick(item.id, team.id, 0, value)}
                  options={team.members.map((member) => ({ value: member.id, label: member.name }))}
                />
                {isDouble(item.eventType) ? <Select
                  className="flex-1"
                  placeholder="搭档"
                  value={(picks[`${item.id}|${team.id}`] ?? [])[1] || undefined}
                  onChange={(value) => setPick(item.id, team.id, 1, value)}
                  options={team.members.map((member) => ({ value: member.id, label: member.name }))}
                /> : null}
              </div>
            </div> : null)}
          </div>
        </div>)}
      </section>
    </div>
  </main>;
}
