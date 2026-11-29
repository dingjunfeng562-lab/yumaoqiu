'use client';

import { useEffect, useMemo, useState } from 'react';
import { Alert, Modal, Spin, Tag } from 'antd';

const EVENT_LABEL: Record<string, string> = {
  MENS_SINGLES: '男单', WOMENS_SINGLES: '女单', MENS_DOUBLES: '男双', WOMENS_DOUBLES: '女双', MIXED_DOUBLES: '混双',
};
const API_BASE = process.env.NEXT_PUBLIC_API_URL ?? '/api';

type ChaseSegment = { idx: number; itemId: string | null; side1Score: number; side2Score: number; side1Players: string[]; side2Players: string[] };
type ChaseGame = { gameNo: number; status: string; side1Score: number; side2Score: number; winnerTeamId: string | null };
type Encounter = {
  id: string;
  status: string;
  team1: { id: string; name: string } | null;
  team2: { id: string; name: string } | null;
  team1Wins: number;
  team2Wins: number;
  chase: { games: ChaseGame[]; current: { gameNo: number; status: string; target: number; side1Score: number; side2Score: number; segmentIndex: number; segments: ChaseSegment[] } } | null;
};
type Board = { competitions: Array<{ id: string; name: string; items: Array<{ id: string; eventType: string; sortOrder: number }>; encounters: Encounter[] }> };

export function ChaseLiveBoard({ tournamentId, compact = false }: { tournamentId: string; compact?: boolean }) {
  const [board, setBoard] = useState<Board | null>(null);
  const [error, setError] = useState('');
  const [detail, setDetail] = useState<{ encounter: Encounter; items: Array<{ id: string; eventType: string; sortOrder: number }> } | null>(null);

  useEffect(() => {
    let disposed = false;
    const load = async () => {
      try {
        const res = await fetch(`${API_BASE}/public/team-board?tournamentId=${encodeURIComponent(tournamentId)}`, { cache: 'no-store' });
        if (!res.ok) throw new Error('加载追分赛失败');
        const data = await res.json();
        if (!disposed) { setBoard({ competitions: data.teamCompetitions ?? [] }); setError(''); }
      } catch (err) {
        if (!disposed) setError(err instanceof Error ? err.message : '加载失败');
      }
    };
    void load();
    const timer = setInterval(load, 5000);
    return () => { disposed = true; clearInterval(timer); };
  }, [tournamentId]);

  const rows = useMemo(() => {
    if (!board) return [];
    return board.competitions.flatMap((competition) =>
      competition.encounters
        .filter((encounter) => encounter.chase)
        .map((encounter) => ({ competition, encounter })),
    );
  }, [board]);

  if (error) return compact ? null : <Alert type="warning" showIcon title={error} />;
  if (!board) return compact ? null : <div className="!py-6 text-center"><Spin /></div>;
  if (!rows.length) return null;

  const itemLabel = (items: Array<{ id: string; eventType: string; sortOrder: number }>, itemId: string | null) => {
    const item = items.find((row) => row.id === itemId);
    return item ? `第 ${item.sortOrder + 1} 项 ${EVENT_LABEL[item.eventType] ?? item.eventType}` : '—';
  };

  return <section className={compact ? 'fixed inset-x-0 bottom-0 z-20 bg-slate-900/90 px-4 py-2 text-white backdrop-blur' : 'rounded-2xl border border-blue-100 bg-white p-4 shadow-sm'}>
    <div className="mb-2 flex items-center justify-between">
      <h2 className={compact ? 'text-sm font-black' : 'text-lg font-black'}>追分赛</h2>
      <span className={compact ? 'text-[11px] text-slate-400' : 'text-xs text-slate-400'}>累计分，先到目标分赢一局</span>
    </div>
    <div className={compact ? 'flex gap-3 overflow-x-auto' : 'flex flex-col gap-2'}>
      {rows.map(({ competition, encounter }) => {
        const current = encounter.chase!.current;
        const live = current.status === 'PLAYING';
        return <button
          key={encounter.id}
          type="button"
          onClick={() => setDetail({ encounter, items: competition.items })}
          className={compact
            ? 'flex shrink-0 items-center gap-2 rounded-lg bg-slate-800 px-3 py-1.5 text-left'
            : 'flex w-full items-center justify-between gap-3 rounded-xl border border-blue-100 bg-blue-50/40 px-4 py-3 text-left hover:border-blue-400'}
        >
          <div className="min-w-0">
            <p className={compact ? 'text-xs font-black' : 'font-black'}>
              {encounter.team1?.name ?? '待定'} <span className="text-slate-400">vs</span> {encounter.team2?.name ?? '待定'}
            </p>
            {!compact ? <p className="text-xs text-slate-500">局分 {encounter.team1Wins}:{encounter.team2Wins} · 第 {current.gameNo} 局</p> : null}
          </div>
          <div className="flex items-center gap-2">
            <span className={compact ? 'text-sm font-black tabular-nums text-emerald-300' : 'text-xl font-black tabular-nums text-emerald-600'}>{current.side1Score}</span>
            <span className="text-slate-400">:</span>
            <span className={compact ? 'text-sm font-black tabular-nums text-sky-300' : 'text-xl font-black tabular-nums text-sky-600'}>{current.side2Score}</span>
            {live ? <Tag color="red" className="!m-0">进行中</Tag> : <Tag className="!m-0">{current.status === 'FINISHED' ? '本局结束' : '未开始'}</Tag>}
          </div>
        </button>;
      })}
    </div>

    <Modal
      open={Boolean(detail)}
      onCancel={() => setDetail(null)}
      footer={null}
      title={detail ? `${detail.encounter.team1?.name ?? '待定'} vs ${detail.encounter.team2?.name ?? '待定'}` : ''}
    >
      {detail ? <div className="flex flex-col gap-3">
        <p className="text-sm text-slate-500">局分 {detail.encounter.team1Wins}:{detail.encounter.team2Wins} · 目标 {detail.encounter.chase!.current.target} 分</p>
        <div className="flex flex-col gap-1">
          {detail.encounter.chase!.games.map((game) => <p key={game.gameNo} className="text-sm">
            第 {game.gameNo} 局：
            <b className="tabular-nums"> {game.side1Score} : {game.side2Score}</b>
            {game.status === 'FINISHED' ? <span className="ml-2 text-slate-400">{game.winnerTeamId === detail.encounter.team1?.id ? detail.encounter.team1?.name : detail.encounter.team2?.name} 胜</span> : null}
          </p>)}
        </div>
        <div>
          <p className="mb-1 text-sm font-bold">本局分段</p>
          {detail.encounter.chase!.current.segments.map((segment) => <div key={segment.idx} className="flex items-center justify-between border-b border-slate-100 py-1 text-sm">
            <span>{itemLabel(detail.items, segment.itemId)}</span>
            <span className="text-slate-500">
              {segment.side1Players.join('/') || '—'} <b className="tabular-nums text-slate-800">{segment.side1Score}:{segment.side2Score}</b> {segment.side2Players.join('/') || '—'}
            </span>
          </div>)}
        </div>
      </div> : null}
    </Modal>
  </section>;
}
