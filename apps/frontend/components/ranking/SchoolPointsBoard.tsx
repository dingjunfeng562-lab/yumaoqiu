'use client';

import { useEffect, useMemo, useState } from 'react';

const API_BASE = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000/api';

export type SchoolTournamentOption = { id: string; name: string };

type MatchLine = {
  round: string;
  opponent: string;
  scoreText: string;
  status: string;
  won: boolean | null;
};

type PlayerLine = {
  id: string;
  name: string;
  eventTypeLabel: string;
  rank: number;
  points: number;
  matches: MatchLine[];
};

type SchoolRow = {
  school: string;
  points: number;
  players: PlayerLine[];
};

type SchoolPointsResponse = {
  tournament: { id: string; name: string } | null;
  pointsTable: Record<string, number>;
  schools: SchoolRow[];
  generatedAt: string;
};

function Chevron({ open }: { open: boolean }) {
  return (
    <svg viewBox="0 0 20 20" aria-hidden className={`h-4 w-4 transition-transform duration-300 ${open ? 'rotate-180' : ''}`}>
      <path d="M5 7.5 10 12.5 15 7.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function SchoolPointsBoard({ tournaments, loadError }: { tournaments: SchoolTournamentOption[]; loadError: boolean }) {
  const initial = useMemo(
    () => tournaments.find((item) => item.name.includes('繁星杯'))?.id ?? tournaments[0]?.id ?? '',
    [tournaments],
  );
  const [tournamentId, setTournamentId] = useState(initial);
  const [data, setData] = useState<SchoolPointsResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [openSchool, setOpenSchool] = useState<string | null>(null);

  useEffect(() => {
    if (!tournamentId) return;
    let alive = true;
    setLoading(true);
    setError('');
    setOpenSchool(null);
    fetch(`${API_BASE}/public/school-points?tournamentId=${encodeURIComponent(tournamentId)}`, { cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) throw new Error('积分榜加载失败');
        return (await response.json()) as SchoolPointsResponse;
      })
      .then((payload) => { if (alive) setData(payload); })
      .catch((err) => { if (alive) setError(err instanceof Error ? err.message : '积分榜加载失败'); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [tournamentId]);

  const pointsNote = data?.pointsTable
    ? Object.entries(data.pointsTable).sort((a, b) => Number(a[0]) - Number(b[0])).map(([rank, points]) => `第${rank}名 ${points}分`).join(' · ')
    : '';

  if (loadError) {
    return <div className="rounded-2xl border border-rose-200 bg-rose-50 p-5 text-sm text-rose-700">赛事列表加载失败，请稍后重试。</div>;
  }

  return (
    <div className="mx-auto w-full max-w-5xl px-4 pb-16 sm:px-6">
      <div className="flex flex-col gap-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <p className="text-xs font-bold text-slate-500">选择赛事</p>
          <select
            value={tournamentId}
            onChange={(event) => setTournamentId(event.target.value)}
            className="mt-1 w-full min-w-0 rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm font-bold text-slate-900 outline-none focus:border-blue-500 sm:w-96"
          >
            {tournaments.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </div>
        <div className="text-left sm:text-right">
          <p className="text-xs font-bold text-slate-500">统计口径</p>
          <p className="mt-1 text-sm font-black text-slate-900">各项目前 1–8 名 · 按学校累加</p>
        </div>
      </div>

      {pointsNote && <p className="mt-3 rounded-xl bg-blue-50 px-4 py-3 text-xs font-bold text-blue-900">暂定分值：{pointsNote}（正式分值待确认）</p>}

      {loading && <div className="mt-6 rounded-2xl border border-slate-200 bg-white p-10 text-center text-sm text-slate-500">正在统计积分…</div>}
      {error && <div className="mt-6 rounded-2xl border border-rose-200 bg-rose-50 p-5 text-sm text-rose-700">{error}</div>}

      {!loading && !error && data && (
        <div className="mt-5 overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
          <div className="grid grid-cols-[52px_1fr_88px_72px] gap-2 border-b border-slate-200 bg-slate-50 px-4 py-3 text-[11px] font-black text-slate-500 sm:grid-cols-[64px_1fr_110px_90px]">
            <span>名次</span><span>学校</span><span className="text-right">积分</span><span className="text-right">入榜人数</span>
          </div>
          {data.schools.length === 0 && <p className="p-8 text-center text-sm text-slate-500">还没有可统计的名次，先完成比赛排名。</p>}
          {data.schools.map((row, index) => {
            const open = openSchool === row.school;
            return (
              <div key={row.school} className="border-b border-slate-100 last:border-b-0">
                <button
                  type="button"
                  onClick={() => setOpenSchool(open ? null : row.school)}
                  aria-expanded={open}
                  className="grid w-full grid-cols-[52px_1fr_88px_72px] items-center gap-2 px-4 py-3 text-left transition-colors hover:bg-blue-50/60 sm:grid-cols-[64px_1fr_110px_90px]"
                >
                  <span className={`inline-flex h-7 w-7 items-center justify-center rounded-lg text-xs font-black ${index < 3 ? 'bg-blue-600 text-white' : 'bg-slate-100 text-slate-600'}`}>{index + 1}</span>
                  <span className="min-w-0">
                    <span className="flex items-center gap-2">
                      <span className="truncate text-sm font-black text-slate-900">{row.school}</span>
                      <span className="text-slate-400"><Chevron open={open} /></span>
                    </span>
                  </span>
                  <span className="text-right text-base font-black tabular-nums text-blue-700">{row.points}</span>
                  <span className="text-right text-sm font-bold tabular-nums text-slate-500">{row.players.length}</span>
                </button>
                <div className={`grid transition-[grid-template-rows] duration-300 ease-out ${open ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'}`}>
                  <div className="overflow-hidden">
                    <div className="space-y-3 border-t border-slate-100 bg-slate-50/70 px-4 py-4">
                      {row.players.map((player) => (
                        <div key={player.id} className="rounded-xl border border-slate-200 bg-white p-3">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="min-w-0">
                              <p className="truncate text-sm font-black text-slate-900">{player.name}</p>
                              <p className="mt-0.5 text-[11px] font-bold text-slate-500">{player.eventTypeLabel} · 第 {player.rank} 名</p>
                            </div>
                            <span className="rounded-lg bg-blue-50 px-2 py-1 text-xs font-black text-blue-700">+{player.points} 分</span>
                          </div>
                          {player.matches.length > 0 ? (
                            <div className="mt-2 space-y-1 border-t border-slate-100 pt-2">
                              {player.matches.map((match, matchIndex) => (
                                <div key={`${player.id}-${matchIndex}`} className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                                  <span className="font-bold text-slate-500">{match.round} · vs {match.opponent}</span>
                                  <span className="flex items-center gap-2">
                                    <span className="font-black tabular-nums text-slate-900">{match.scoreText || '—'}</span>
                                    <span className={`font-black ${match.won === true ? 'text-emerald-600' : match.won === false ? 'text-rose-600' : 'text-slate-400'}`}>
                                      {match.won === true ? '胜' : match.won === false ? '负' : '未完'}
                                    </span>
                                  </span>
                                </div>
                              ))}
                            </div>
                          ) : (
                            <p className="mt-2 border-t border-slate-100 pt-2 text-[11px] text-slate-400">暂无比赛记录</p>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
