'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { Alert, Collapse, Empty, Input, Spin, Tag } from 'antd';
import { MinusOutlined, PlusOutlined } from '@ant-design/icons';

const API_BASE = process.env.NEXT_PUBLIC_API_URL ?? '/api';
const EVENT_LABEL: Record<string, string> = {
  MENS_SINGLES: '男单', WOMENS_SINGLES: '女单', MENS_DOUBLES: '男双', WOMENS_DOUBLES: '女双', MIXED_DOUBLES: '混双',
};

type Member = { name: string; gender: string | null };
type Team = { id: string; name: string; affiliation: string; groupName: string | null; members: Member[] };
type TeamCompetition = {
  id: string;
  name: string;
  format: string;
  groupCount: number | null;
  advancePerGroup: number | null;
  items: Array<{ id: string; eventType: string; sortOrder: number }>;
  teams: Team[];
};

function TeamPanel({ team }: { team: Team }) {
  return <Collapse
    bordered={false}
    expandIconPosition="start"
    expandIcon={({ isActive }) => (isActive ? <MinusOutlined /> : <PlusOutlined />)}
    items={[{
      key: team.id,
      label: <span className="flex flex-wrap items-baseline gap-2">
        <b className="text-base text-slate-900">{team.name}</b>
        <span className="text-xs text-slate-400">{team.members.length} 人</span>
      </span>,
      children: <div className="flex flex-wrap gap-1.5">
        {team.members.map((member) => <span key={member.name} className="rounded-md bg-white px-2 py-1 text-sm text-slate-700 shadow-sm">
          {member.name}
          {member.gender ? <Tag className="!ml-1 !mr-0 !px-1 !text-[10px]" color={member.gender === 'FEMALE' ? 'magenta' : 'blue'}>{member.gender === 'FEMALE' ? '女' : '男'}</Tag> : null}
        </span>)}
      </div>,
    }]}
  />;
}

export default function CompetitionTeamsPage({ params }: { params: Promise<{ id: string }> }) {
  const [id, setId] = useState('');
  const [rows, setRows] = useState<TeamCompetition[] | null>(null);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');

  useEffect(() => { params.then((value) => setId(value.id)); }, [params]);

  useEffect(() => {
    if (!id) return;
    let alive = true;
    fetch(`${API_BASE}/competitions/${encodeURIComponent(id)}/team-rosters`, { cache: 'no-store' })
      .then((res) => { if (!res.ok) throw new Error('名单加载失败'); return res.json(); })
      .then((data) => { if (alive) { setRows(data); setError(''); } })
      .catch((err) => { if (alive) setError(err instanceof Error ? err.message : '名单加载失败'); });
    return () => { alive = false; };
  }, [id]);

  const keyword = query.trim();
  const filtered = useMemo(() => {
    if (!rows) return [];
    if (!keyword) return rows;
    return rows.map((competition) => ({
      ...competition,
      teams: competition.teams
        .map((team) => ({ ...team, members: team.members.filter((member) => member.name.includes(keyword)) }))
        .filter((team) => team.name.includes(keyword) || team.affiliation.includes(keyword) || team.members.length > 0),
    })).filter((competition) => competition.teams.length > 0);
  }, [rows, keyword]);

  const totalTeams = rows?.reduce((sum, row) => sum + row.teams.length, 0) ?? 0;
  const totalMembers = rows?.reduce((sum, row) => sum + row.teams.reduce((n, team) => n + team.members.length, 0), 0) ?? 0;

  return <main className="min-h-screen bg-slate-50 !px-4 !py-6">
    <div className="!mx-auto flex max-w-3xl flex-col gap-4">
      <header className="rounded-2xl border border-blue-100 bg-white !p-5 shadow-sm">
        <h1 className="text-2xl font-black text-slate-900">团体赛名单</h1>
        <p className="!mt-2 text-sm text-slate-500">
          {rows ? `共 ${totalTeams} 支代表队、${totalMembers} 名队员 · 点左侧加号展开名单` : '正在加载…'}
        </p>
        <div className="!mt-3 flex flex-wrap items-center gap-3">
          <Input.Search allowClear placeholder="搜索代表队或队员姓名" style={{ maxWidth: 280 }} onChange={(event) => setQuery(event.target.value)} />
          <Link className="text-sm text-blue-600 hover:underline" href={`/competitions/${encodeURIComponent(id)}/players`}>个人项目名单 →</Link>
        </div>
      </header>

      {error && <Alert type="error" showIcon title={error} />}
      {!rows && !error && <div className="!py-16 text-center"><Spin /></div>}
      {rows && !filtered.length && <Empty description={keyword ? '没有匹配的代表队或队员' : '暂无团体赛名单'} />}

      {filtered.map((competition) => <section key={competition.id} className="rounded-2xl border border-blue-100 bg-white !p-5 shadow-sm">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-lg font-black text-slate-900">{competition.name}</h2>
        </div>
        <div className="!mt-3 flex flex-col divide-y divide-slate-100">
          {[...competition.teams].sort((a, b) => a.name.localeCompare(b.name, "zh-CN")).map((team) => <TeamPanel key={team.id} team={team} />)}
        </div>
      </section>)}
    </div>
  </main>;
}
