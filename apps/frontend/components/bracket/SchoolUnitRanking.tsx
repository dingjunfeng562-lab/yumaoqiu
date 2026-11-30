'use client';

import { useEffect, useMemo, useState } from 'react';
import type { BracketMatch, KnockoutBracketData } from './KnockoutBracket';

/**
 * 单位（学校）团体总分排行。
 *
 * 数据全部来自对阵接口：每个项目按淘汰赛轮次倒推最终名次，
 * 前八名换算成分数后按「学段（小学组 / 初中组 / 高中组）」分别累计到参赛单位。
 *
 * 分值以组委会公布为准，只需改下面这张表。
 */
const PLACE_POINTS: Record<number, number> = { 1: 9, 2: 7, 3: 6, 4: 5, 5: 4, 6: 3, 7: 2, 8: 1 };
const POINTED_PLACES = Object.keys(PLACE_POINTS).map(Number);
const PLACE_TEXT: Record<number, string> = { 1: '冠军', 2: '亚军', 3: '季军' };

const STAGE_ORDER = ['小学组', '初中组', '高中组', '其他组'];
const STAGE_THEME: Record<string, { chip: string; dot: string }> = {
  小学组: { chip: 'bg-sky-50 text-sky-700 border-sky-200', dot: 'bg-sky-500' },
  初中组: { chip: 'bg-emerald-50 text-emerald-700 border-emerald-200', dot: 'bg-emerald-500' },
  高中组: { chip: 'bg-violet-50 text-violet-700 border-violet-200', dot: 'bg-violet-500' },
  其他组: { chip: 'bg-slate-50 text-slate-600 border-slate-200', dot: 'bg-slate-400' },
};

type EventScore = { event: string; stage: string; place: number; points: number; unit: string };
type UnitRow = {
  unit: string;
  points: number;
  gold: number;
  silver: number;
  bronze: number;
  placed: number;
  events: EventScore[];
};

function stageOf(label: string | null | undefined): string {
  const text = String(label ?? '');
  const hit = text.match(/(小学组|初中组|高中组)/);
  if (hit) return hit[1];
  const loose = text.match(/(小学|初中|高中)/);
  if (loose) return `${loose[1]}组`;
  return '其他组';
}

function isByeId(id: string | null | undefined, byes: Set<string>): boolean {
  if (!id) return true;
  return byes.has(id) || id.startsWith('bye-');
}

function loserOf(match: BracketMatch, byes: Set<string>): string | null {
  if (!match.winnerId) return null;
  const sides = [match.side1Id, match.side2Id].filter(Boolean) as string[];
  const other = sides.find((id) => id !== match.winnerId) ?? null;
  return other && !isByeId(other, byes) ? other : null;
}

/** 从一个项目的对阵里推出最终名次：决赛胜者第 1，决赛负者第 2，半决赛负者 3-4…… */
function placementsOf(bracket: KnockoutBracketData): Map<string, number> {
  const result = new Map<string, number>();
  const byes = new Set(bracket.participants.filter((p) => p.isBye).map((p) => p.id));
  const knockout = (bracket.matches ?? []).filter((m) => Number(m.roundNo ?? 0) >= 1);
  if (!knockout.length) return result;

  const maxRound = Math.max(...knockout.map((m) => Number(m.roundNo)));
  const rounds = new Map<number, BracketMatch[]>();
  for (const match of knockout) {
    const round = Number(match.roundNo);
    const bucket = rounds.get(round) ?? [];
    bucket.push(match);
    rounds.set(round, bucket);
  }
  for (const bucket of rounds.values()) bucket.sort((a, b) => Number(a.matchNo) - Number(b.matchNo));

  let place = 1;
  for (let round = maxRound; round >= 1; round -= 1) {
    const bucket = rounds.get(round) ?? [];
    if (!bucket.length) continue;
    if (round === maxRound) {
      const final = bucket[bucket.length - 1];
      if (!final?.winnerId) return result; // 决赛还没打完，暂不计名次
      result.set(final.winnerId, 1);
      place = 2;
      const loser = loserOf(final, byes);
      if (loser) {
        result.set(loser, place);
        place = 3;
      }
    } else {
      for (const match of bucket) {
        const loser = loserOf(match, byes);
        if (!loser) continue;
        if (!result.has(loser)) {
          result.set(loser, place);
          place += 1;
        }
      }
    }
  }
  return result;
}

function pointsFor(place: number): number {
  return PLACE_POINTS[place] ?? 0;
}

export function SchoolUnitRanking({
  tournamentId,
  brackets,
  stageLabels: presetStageLabels,
}: {
  tournamentId: string;
  brackets: KnockoutBracketData[];
  stageLabels?: Record<string, string>;
}) {
  const API = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000/api';
  const [stageLabels, setStageLabels] = useState<Record<string, string>>(presetStageLabels ?? {});
  const [stage, setStage] = useState<string>('');
  const [openUnit, setOpenUnit] = useState<string>('');
  const [collapsed, setCollapsed] = useState(false);

  // 对阵接口只给项目名，学段（小学组/初中组/高中组）从赛事详情的 eventOptions 里取。
  useEffect(() => {
    if (presetStageLabels && Object.keys(presetStageLabels).length) return;
    let alive = true;
    fetch(`${API}/competitions/${encodeURIComponent(tournamentId)}`, { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((payload) => {
        if (!alive || !payload?.eventOptions) return;
        const map: Record<string, string> = {};
        for (const option of payload.eventOptions as Array<{ id?: string; groupLabel?: string | null; label?: string | null }>) {
          if (!option?.id) continue;
          map[option.id] = stageOf(option.groupLabel ?? option.label ?? '');
        }
        setStageLabels(map);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [API, tournamentId]);

  const scores = useMemo(() => {
    const list: EventScore[] = [];
    for (const bracket of brackets) {
      if (bracket.tournamentId && bracket.tournamentId !== tournamentId) continue;
      const stageName = stageLabels[bracket.id] ?? stageOf(bracket.groupLabel ?? bracket.title);
      const placements = placementsOf(bracket);
      if (!placements.size) continue;
      const people = new Map(bracket.participants.map((p) => [p.id, p]));
      const eventName = (bracket.title ?? '').replace(/^.*?·\s*/, '').trim() || bracket.title || '项目';
      const seen = new Set<string>();
      for (const [participantId, place] of placements.entries()) {
        if (!POINTED_PLACES.includes(place)) continue;
        if (seen.has(participantId)) continue;
        seen.add(participantId);
        const unit = people.get(participantId)?.affiliation?.trim() || '未填写单位';
        list.push({ unit, stage: stageName, event: eventName, place, points: pointsFor(place) });
      }
    }
    return list;
  }, [brackets, stageLabels, tournamentId]);

  const stages = useMemo(() => {
    const used = new Set(scores.map((item) => item.stage));
    const ordered = STAGE_ORDER.filter((name) => used.has(name));
    const extra = [...used].filter((name) => !STAGE_ORDER.includes(name));
    return [...ordered, ...extra];
  }, [scores]);

  // 首屏（服务端渲染）也要能出排行：没选过学段时直接落到第一个学段，而不是等 effect。
  const activeStage = stage && stages.includes(stage) ? stage : stages[0] ?? '';

  const rows = useMemo<UnitRow[]>(() => {
    const map = new Map<string, UnitRow>();
    for (const item of scores) {
      if (item.stage !== activeStage) continue;
      const row = map.get(item.unit) ?? { unit: item.unit, points: 0, gold: 0, silver: 0, bronze: 0, placed: 0, events: [] };
      row.points += item.points;
      row.placed += 1;
      row.events.push(item);
      if (item.place === 1) row.gold += 1;
      else if (item.place === 2) row.silver += 1;
      else if (item.place === 3) row.bronze += 1;
      map.set(item.unit, row);
    }
    return [...map.values()]
      .map((row) => ({ ...row, events: [...row.events].sort((a, b) => a.place - b.place || a.event.localeCompare(b.event)) }))
      .sort((a, b) => b.points - a.points || b.gold - a.gold || b.silver - a.silver || b.bronze - a.bronze || a.unit.localeCompare(b.unit));
  }, [scores, activeStage]);

  const arrow = (
    <button
      type="button"
      onClick={() => setCollapsed((value) => !value)}
      aria-expanded={!collapsed}
      aria-label={collapsed ? '展开单位排行' : '收起单位排行'}
      className="mt-0.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-blue-200 bg-blue-50 text-blue-700 transition hover:border-blue-300 hover:bg-blue-100"
    >
      <svg
        viewBox="0 0 20 20"
        className={`h-4 w-4 transition-transform duration-200 ${collapsed ? '-rotate-90' : ''}`}
        fill="none"
        stroke="currentColor"
        strokeWidth="2.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M5 7.5l5 5 5-5" />
      </svg>
    </button>
  );

  if (!scores.length) {
    return (
      <section className="rounded-xl border border-blue-100 bg-white p-5 shadow-sm">
        <div className="flex items-start gap-2.5">
          {arrow}
          <div className="min-w-0">
            <p className="text-xs font-black uppercase tracking-[0.16em] text-blue-700/70">Unit Ranking</p>
            <h2 className="mt-1 text-lg font-black text-slate-900">单位排行</h2>
            {collapsed ? null : (
              <p className="mt-2 text-sm font-semibold text-slate-500">比赛成绩出来后，这里按小学组、初中组、高中组分别统计各单位团体总分。</p>
            )}
          </div>
        </div>
      </section>
    );
  }

  const totalUnits = rows.length;

  return (
    <section className="rounded-xl border border-blue-100 bg-white p-4 shadow-sm sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-2.5">
          {arrow}
          <div className="min-w-0">
            <p className="text-xs font-black uppercase tracking-[0.16em] text-blue-700/70">Unit Ranking</p>
            <h2 className="mt-1 text-lg font-black text-slate-900">单位排行</h2>
            <p className="mt-1 text-xs font-semibold text-slate-500">
              {collapsed
                ? `${activeStage} · 共 ${rows.length} 个单位上榜`
                : '按最终名次计分，前八名依次 9 / 7 / 6 / 5 / 4 / 3 / 2 / 1 分；同一单位各项得分累加。'}
            </p>
          </div>
        </div>
        <div className={`flex flex-wrap gap-1.5 ${collapsed ? 'hidden' : ''}`}>
          {stages.map((name) => {
            const active = name === activeStage;
            const theme = STAGE_THEME[name] ?? STAGE_THEME['其他组'];
            return (
              <button
                key={name}
                type="button"
                onClick={() => setStage(name)}
                className={`inline-flex h-9 items-center rounded-lg border px-3 text-xs font-black transition ${
                  active ? `${theme.chip} shadow-sm` : 'border-slate-200 bg-white text-slate-500 hover:bg-slate-50'
                }`}
              >
                <span className={`mr-1.5 inline-block h-1.5 w-1.5 rounded-full ${active ? theme.dot : 'bg-slate-300'}`} />
                {name}
              </button>
            );
          })}
        </div>
      </div>

      <div className={`mt-4 overflow-hidden rounded-lg border border-slate-200 ${collapsed ? 'hidden' : ''}`}>
        <div className="grid grid-cols-[44px_1fr_64px] items-center gap-2 bg-slate-50 px-3 py-2 text-[11px] font-black uppercase tracking-wide text-slate-500 sm:grid-cols-[48px_1fr_120px_64px]">
          <span>名次</span>
          <span>单位</span>
          <span className="hidden sm:block">奖牌</span>
          <span className="text-right">总分</span>
        </div>
        <ul className="divide-y divide-slate-100">
          {rows.map((row, index) => {
            const rank = index + 1;
            const open = openUnit === row.unit;
            const medal = `冠军 ${row.gold} · 亚军 ${row.silver} · 季军 ${row.bronze}`;
            return (
              <li key={row.unit} className={open ? 'bg-blue-50/40' : 'bg-white'}>
                <button
                  type="button"
                  onClick={() => setOpenUnit(open ? '' : row.unit)}
                  className="grid w-full grid-cols-[44px_1fr_64px] items-center gap-2 px-3 py-2.5 text-left transition hover:bg-slate-50 sm:grid-cols-[48px_1fr_120px_64px]"
                >
                  <span
                    className={`inline-flex h-7 w-7 items-center justify-center rounded-full text-xs font-black ${
                      rank === 1
                        ? 'bg-amber-400 text-white'
                        : rank === 2
                          ? 'bg-slate-300 text-white'
                          : rank === 3
                            ? 'bg-orange-400 text-white'
                            : 'bg-slate-100 text-slate-500'
                    }`}
                  >
                    {rank}
                  </span>
                  <span className="min-w-0">
                    <span className="block break-words text-sm font-black leading-snug text-slate-900">{row.unit}</span>
                    <span className="mt-0.5 block text-[11px] font-semibold text-slate-500 sm:hidden">{medal}</span>
                  </span>
                  <span className="hidden text-[11px] font-semibold text-slate-500 sm:block">{medal}</span>
                  <span className="text-right text-base font-black text-blue-700">{row.points}</span>
                </button>
                {open ? (
                  <div className="border-t border-blue-100 bg-white px-3 py-2">
                    <ul className="space-y-1">
                      {row.events.map((item, i) => (
                        <li key={`${item.event}-${i}`} className="flex items-center justify-between gap-2 text-xs font-semibold text-slate-600">
                          <span className="min-w-0 truncate">{item.event}</span>
                          <span className="shrink-0 text-slate-500">
                            {PLACE_TEXT[item.place] ?? `第 ${item.place} 名`}
                            <span className="ml-2 font-black text-blue-700">{item.points} 分</span>
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      </div>

      {collapsed ? null : (
        <p className="mt-3 text-[11px] font-semibold text-slate-400">
          共 {totalUnits} 个单位上榜 · {activeStage} · 点击单位可看各项目得分
        </p>
      )}
    </section>
  );
}
