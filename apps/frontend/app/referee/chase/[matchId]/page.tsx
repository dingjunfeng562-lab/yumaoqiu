'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Button, Modal, Spin, Tag } from 'antd';
import { useSession } from 'next-auth/react';
import { apiFetch } from '@/lib/api';

const EVENT_LABEL: Record<string, string> = {
  MENS_SINGLES: '男单', WOMENS_SINGLES: '女单', MENS_DOUBLES: '男双', WOMENS_DOUBLES: '女双', MIXED_DOUBLES: '混双',
};
const BRANCH_LABEL = ['第一棒', '第二棒', '第三棒', '第四棒', '第五棒'];

type Lineup = { itemId: string; teamId: string; player1Id: string; player2Id: string | null; player1Name: string | null; player2Name: string | null };
type Segment = { idx: number; itemId: string | null; side1Score: number; side2Score: number; side1Player1Id: string | null; side1Player2Id: string | null; side2Player1Id: string | null; side2Player2Id: string | null; finished: boolean };
type ChaseGame = { id: string; gameNo: number; status: string; target: number; breakpoints: number[]; side1Score: number; side2Score: number; segmentIndex: number; servingSide: number | null; winnerTeamId: string | null; segments: Segment[] };
type State = {
  match: { id: string; status: string; team1: { id: string; name: string } | null; team2: { id: string; name: string } | null; team1Wins: number; team2Wins: number; winnerTeamId: string | null; round: string };
  config: { target: number; breakpoints: number[]; deuce: boolean; gamesToWin: number };
  items: Array<{ id: string; eventType: string; sortOrder: number }>;
  lineups: Lineup[];
  games: ChaseGame[];
};

export default function ChaseScorePage({ params }: { params: Promise<{ matchId: string }> }) {
  const { data: session, status } = useSession();
  const token = session?.user?.accessToken;
  const [matchId, setMatchId] = useState('');
  const [state, setState] = useState<State | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [changeOpen, setChangeOpen] = useState(false);
  const lastSegment = useRef(-1);

  useEffect(() => { params.then((value) => setMatchId(value.matchId)); }, [params]);

  const sync = useCallback((data: State) => {
    setState(data);
    const game = data.games[data.games.length - 1];
    if (game && game.status === 'PLAYING') {
      if (lastSegment.current >= 0 && game.segmentIndex > lastSegment.current) setChangeOpen(true);
      lastSegment.current = game.segmentIndex;
    }
  }, []);

  const load = useCallback(async () => {
    if (!token || !matchId) return;
    try {
      const data = await apiFetch<State>(`/team-chase/matches/${matchId}?t=${Date.now()}`, { token, cache: 'no-store' });
      sync(data);
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载失败');
    }
  }, [token, matchId, sync]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    const timer = setInterval(() => { void load(); }, 4000);
    return () => clearInterval(timer);
  }, [load]);

  const post = async (path: string, body?: unknown) => {
    if (!token || !matchId || busy) return;
    setBusy(true);
    try {
      const data = await apiFetch<State>(`/team-chase/matches/${matchId}${path}`, { token, method: 'POST', cache: 'no-store', body: JSON.stringify(body ?? {}) });
      sync(data);
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : '操作失败');
    } finally {
      setBusy(false);
    }
  };

  const game = state?.games[state.games.length - 1] ?? null;
  const items = state?.items ?? [];
  const segmentIndex = game ? game.segmentIndex : 0;
  const item = items[segmentIndex] ?? null;
  const target = state?.config.target ?? 55;
  const breakpoints = game?.breakpoints ?? state?.config.breakpoints ?? [11, 22, 33, 44];
  const nextBreak = game ? breakpoints.find((value) => Math.max(game.side1Score, game.side2Score) < value) ?? target : breakpoints[0] ?? target;
  const maxScore = Math.max(game?.side1Score ?? 0, game?.side2Score ?? 0);
  const progressPct = Math.min(100, Math.round((maxScore / target) * 100));
  const finished = state?.match.status === 'COMPLETED';
  const live = Boolean(game && game.status === 'PLAYING');
  const servingSide = game?.servingSide ?? null;

  const playersOf = useMemo(() => (teamId?: string | null) => {
    if (!teamId || !item) return [] as string[];
    const row = (state?.lineups ?? []).find((lineup) => lineup.teamId === teamId && lineup.itemId === item.id);
    if (!row) return [] as string[];
    return [row.player1Name, row.player2Name].filter(Boolean) as string[];
  }, [state, item]);

  if (status === 'loading') return <div className="grid min-h-screen place-items-center"><Spin /></div>;
  if (!token) return <main className="!p-6"><Alert type="info" title="请使用裁判账号登录" /></main>;
  if (!state) return <main className="!p-6">{error ? <Alert type="error" showIcon title={error} /> : <div className="!py-10 text-center"><Spin /></div>}</main>;

  const team1Name = state.match.team1?.name ?? 'A 方';
  const team2Name = state.match.team2?.name ?? 'B 方';
  const side1Players = playersOf(state.match.team1?.id);
  const side2Players = playersOf(state.match.team2?.id);

  const playerCard = (name: string, side: 1 | 2, index: number) => {
    const serving = servingSide === side && index === 0;
    const receiving = servingSide && servingSide !== side && index === 0;
    return <div key={`${side}-${index}`} className="flex items-center gap-2 rounded-md bg-[#1F6B4F] !px-3 !py-2 text-white shadow-inner">
      <span className="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-white/15 text-sm font-black">{name.slice(0, 1)}</span>
      <span className="min-w-0 flex-1 truncate text-sm font-bold">{name}</span>
      {serving && <span className="rounded bg-[#E7F55C] !px-1.5 !py-0.5 text-[11px] font-black text-[#1B2A1F]">发球</span>}
      {receiving && <span className="rounded bg-white !px-1.5 !py-0.5 text-[11px] font-black text-[#1B2A1F]">接发球</span>}
    </div>;
  };

  return <main className="flex min-h-screen flex-col bg-[#F5F7F2] text-[#12352A]">
    <header className="flex items-center justify-between gap-2 border-b border-[#DCE4D7] bg-white !px-4 !py-2">
      <Button size="small" href={`/referee/team-matches/${encodeURIComponent(matchId)}`} className="!font-bold">返回</Button>
      <div className="text-center">
        <p className="text-sm font-black">{item ? `${EVENT_LABEL[item.eventType] ?? '团体赛'} · ${BRANCH_LABEL[segmentIndex] ?? `第 ${segmentIndex + 1} 棒`}` : '团体追分赛'}</p>
        <p className="text-[11px] text-slate-500">{state.match.round}</p>
      </div>
      <Tag color={finished ? 'default' : live ? 'green' : 'blue'} className="!m-0">{finished ? '已结束' : live ? '进行中' : '未开始'}</Tag>
    </header>

    {error && <div className="!px-4 !pt-2"><Alert type="error" showIcon title={error} /></div>}

    <section className="grid grid-cols-[1fr_auto_1fr] items-center !px-4 !py-2">
      <div className="text-center">
        <p className="truncate text-xs font-black text-[#1E3E33]">{team1Name} · 本局得分</p>
        <p className="text-[clamp(2rem,9vw,4rem)] font-black leading-none tabular-nums">{game?.side1Score ?? 0}</p>
      </div>
      <div className="!px-4 text-center">
        <p className="text-xs font-black text-[#1E3E33]">大比分</p>
        <p className="text-2xl font-black tabular-nums">{state.match.team1Wins} : {state.match.team2Wins}</p>
        <p className="!mt-1 text-[11px] text-slate-500">第 {game?.gameNo ?? 1} 局 · {state.config.gamesToWin >= 2 ? `${state.config.gamesToWin} 局两胜` : '一局定胜负'}</p>
        <p className="!mt-0.5 text-[11px] font-bold text-[#2F7A5B]">累计 {game?.side1Score ?? 0} : {game?.side2Score ?? 0} / {target}</p>
      </div>
      <div className="text-center">
        <p className="truncate text-xs font-black text-[#1E3E33]">{team2Name} · 本局得分</p>
        <p className="text-[clamp(2rem,9vw,4rem)] font-black leading-none tabular-nums">{game?.side2Score ?? 0}</p>
      </div>
    </section>

    <section className="!mx-3 flex-1 rounded-xl bg-[#0F5B41] !p-3 shadow-inner">
      <div className="grid h-full min-h-[190px] grid-cols-2 gap-3">
        <div className="flex flex-col justify-center gap-2 border-r border-white/25 !pr-3">
          {side1Players.length ? side1Players.map((name, index) => playerCard(name, 1, index)) : <p className="text-center text-xs text-white/70">本棒未填名单</p>}
        </div>
        <div className="flex flex-col justify-center gap-2 !pl-1">
          {side2Players.length ? side2Players.map((name, index) => playerCard(name, 2, index)) : <p className="text-center text-xs text-white/70">本棒未填名单</p>}
        </div>
      </div>
      <div className="!mt-3">
        <div className="h-1.5 rounded bg-white/20"><div className="h-1.5 rounded bg-[#E7F55C]" style={{ width: `${progressPct}%` }} /></div>
        <div className="!mt-1 flex justify-between text-[10px] text-white/70">{[0, ...breakpoints, target].map((point) => <span key={point}>{point}</span>)}</div>
        <p className="!mt-1 text-center text-[11px] text-white/80">{nextBreak ? `${nextBreak} 分换棒` : ''}{servingSide ? ` · ${servingSide === 1 ? team1Name : team2Name} 发球` : ''}</p>
      </div>
    </section>

    {finished ? <section className="!p-4 text-center">
      <p className="text-lg font-black">比赛结束</p>
      <p className="!mt-1 text-sm text-slate-600">胜方：{state.match.winnerTeamId === state.match.team1?.id ? team1Name : team2Name}</p>
    </section> : !live ? <section className="!p-4">
      {game && <p className="!mb-2 text-center text-sm font-bold text-[#B45309]">第 {game.gameNo} 局已结束（{game.side1Score}:{game.side2Score}）</p>}
      <Button type="primary" size="large" block loading={busy} onClick={() => post('/start')} className="!h-16 !text-lg !font-black">
        {game ? `开始第 ${game.gameNo + 1} 局` : '开始比赛'}
      </Button>
      <p className="!mt-2 text-center text-[11px] text-slate-500">五棒累计到 {target} 分赢一局，{state.config.gamesToWin >= 2 ? `${state.config.gamesToWin} 局两胜` : '一局定胜负'}</p>
    </section> : <section className="flex flex-col gap-2 !p-3">
      <div className="grid grid-cols-2 gap-2">
        <Button size="large" loading={busy} onClick={() => post('/point', { side: 1 })} className="!h-20 !text-2xl !font-black">+1 得分</Button>
        <Button size="large" loading={busy} onClick={() => post('/point', { side: 2 })} className="!h-20 !text-2xl !font-black">+1 得分</Button>
      </div>
      <Button danger size="large" block loading={busy} className="!h-12 !text-base !font-black" onClick={() => Modal.confirm({
        title: '撤销上一分？',
        content: '比分、当前棒次和子项结果会一起回退到加分前。',
        okText: '撤销', cancelText: '取消', okButtonProps: { danger: true },
        onOk: () => post('/undo'),
      })}>减 1 分（撤销上一分）</Button>
      <div className="grid grid-cols-2 gap-2 text-[11px] text-slate-500">
        <span className="text-center">左：{team1Name}</span><span className="text-center">右：{team2Name}</span>
      </div>
    </section>}

    <Modal open={changeOpen} title={`该换${BRANCH_LABEL[segmentIndex] ? '棒' : '人'}了`} okText="已换人，继续" cancelText="稍后"
      onOk={() => setChangeOpen(false)} onCancel={() => setChangeOpen(false)}>
      <p>已经到节点，请双方更换下一组队员。</p>
      <p className="!mt-2 text-slate-500">下一棒：{item ? EVENT_LABEL[item.eventType] ?? item.eventType : '—'}</p>
    </Modal>
  </main>;
}
