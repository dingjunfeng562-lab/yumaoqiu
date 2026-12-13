'use client';

import { useEffect, useMemo, useState } from 'react';
import type { BracketMatch, KnockoutBracketData } from './KnockoutBracket';

const PLACE_TEXT: Record<number, string> = { 1: '冠军', 2: '亚军', 3: '季军' };
const MAX_ROWS = 8;  // 个人成绩按赛制能决出几名就列几名（最多前八），同轮次负者并列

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

/**
 * 个人成绩的名次：按赛制能决出几名就决出几名，同一轮次被淘汰的并列为同一名次。
 * 决赛胜者 1、负者 2；有季军赛时按季军赛定 3/4，否则半决赛负者并列 3；
 * 更早的轮次按 2^(剩余轮次)+1 并列（八强负者并列 5）。
 */
function placementsWithTies(bracket: KnockoutBracketData): Map<string, number> {
  const result = new Map<string, number>();
  const byes = new Set(bracket.participants.filter((p) => p.isBye).map((p) => p.id));
  const all = bracket.matches ?? [];
  const labelOf = (m: BracketMatch) => String(m.roundLabel ?? '');
  // 主淘汰轮次：单淘汰是 1-89；第二阶段（A-H 排位）是 100+。90/91 是 5-8 名，单独算。
  const knockout = all.filter((m) => {
    const n = Number(m.roundNo ?? 0);
    return n >= 1 && (n < 90 || n >= 100);
  });
  if (!knockout.length) return result;

  const isBronze = (m: BracketMatch) => /BRONZE|季军|三四名/i.test(labelOf(m));
  const isFifth = (m: BracketMatch) => /五六名|5-6/.test(labelOf(m));
  const isSeventh = (m: BracketMatch) => /七八名|7-8/.test(labelOf(m));

  const maxRound = Math.max(...knockout.filter((m) => !isBronze(m)).map((m) => Number(m.roundNo)));
  const ofRound = (round: number) =>
    knockout.filter((m) => Number(m.roundNo) === round).sort((a, b) => Number(a.matchNo) - Number(b.matchNo));

  const finals = ofRound(maxRound).filter((m) => !isBronze(m));
  const final = finals[finals.length - 1];
  if (!final?.winnerId) return result;
  result.set(final.winnerId, 1);
  const runnerUp = loserOf(final, byes);
  if (runnerUp) result.set(runnerUp, 2);

  const bronze = knockout.find((m) => isBronze(m));
  if (bronze?.winnerId) {
    result.set(bronze.winnerId, 3);
    const bronzeLoser = loserOf(bronze, byes);
    if (bronzeLoser) result.set(bronzeLoser, 4);
  }

  // 5-8 名：有五六名 / 七八名决赛就按结果落位（第二阶段与单淘汰的排位赛都适用）。
  const fifth = knockout.find((m) => isFifth(m));
  const seventh = knockout.find((m) => isSeventh(m));
  let placedLower = false;
  if (fifth?.winnerId) {
    result.set(fifth.winnerId, 5);
    const l = loserOf(fifth, byes);
    if (l) result.set(l, 6);
    placedLower = true;
  }
  if (seventh?.winnerId) {
    result.set(seventh.winnerId, 7);
    const l = loserOf(seventh, byes);
    if (l) result.set(l, 8);
    placedLower = true;
  }

  for (let round = maxRound - 1; round >= 1; round -= 1) {
    const place = 2 ** (maxRound - round) + 1;
    if (place > MAX_ROWS) break;
    if (placedLower && place >= 5) continue;
    for (const match of ofRound(round)) {
      const loser = loserOf(match, byes);
      if (loser && !result.has(loser)) result.set(loser, place);
    }
  }
  return result;
}

function stageOf(label: string | null | undefined): string {
  const text = String(label ?? '');
  const hit = text.match(/(小学组|初中组|高中组)/);
  if (hit) return hit[1];
  const loose = text.match(/(小学|初中|高中)/);
  if (loose) return `${loose[1]}组`;
  return '其他组';
}

type PersonRow = { place: number; name: string; unit: string };
type EventBlock = { id: string; title: string; stage: string; rows: PersonRow[] };

export function PersonalResults({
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
  // 默认收起，只显示项目名和冠军，点开才铺完整名次列表。
  const [collapsed, setCollapsed] = useState(true);
  const [openEvents, setOpenEvents] = useState<Set<string>>(new Set());

  useEffect(() => {
    if (presetStageLabels && Object.keys(presetStageLabels).length) return;
    let alive = true;
    fetch(`${API}/competitions/${encodeURIComponent(tournamentId)}`, { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((payload) => {
        if (!alive || !payload?.eventOptions) return;
        const map: Record<string, string> = {};
        for (const option of payload.eventOptions as Array<{ id?: string; groupLabel?: string | null; label?: string | null }>) {
          if (option?.id) map[option.id] = stageOf(option.groupLabel ?? option.label ?? '');
        }
        setStageLabels(map);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [API, tournamentId]);

  const blocks = useMemo<EventBlock[]>(() => {
    const list: EventBlock[] = [];
    for (const bracket of brackets) {
      if (bracket.tournamentId && bracket.tournamentId !== tournamentId) continue;
      const placements = placementsWithTies(bracket);
      if (!placements.size) continue;
      const people = new Map(bracket.participants.map((p) => [p.id, p]));
      const rows: PersonRow[] = [];
      for (const [participantId, place] of placements.entries()) {
        if (place > MAX_ROWS) continue;
        const person = people.get(participantId);
        if (!person) continue;
        rows.push({
          place,
          name: person.name?.trim() || '—',
          unit: (person.affiliation ?? '').trim() || '未填写单位',
        });
      }
      if (!rows.length) continue;
      rows.sort((a, b) => a.place - b.place);
      list.push({
        id: bracket.id,
        title: (bracket.title ?? '').replace(/^.*?·\s*/, '').trim() || bracket.title || '项目',
        stage: stageLabels[bracket.id] ?? stageOf(bracket.groupLabel ?? bracket.title),
        rows,
      });
    }
    const order = ['小学组', '初中组', '高中组', '其他组'];
    return list.sort(
      (a, b) => order.indexOf(a.stage) - order.indexOf(b.stage) || a.title.localeCompare(b.title),
    );
  }, [brackets, stageLabels, tournamentId]);

  return (
    <section className="rounded-xl border border-blue-100 bg-white p-4 shadow-sm sm:p-5">
      <button type="button" onClick={() => setCollapsed(value => !value)} aria-expanded={!collapsed} className="flex w-full items-center justify-between gap-3 text-left">
        <span aria-hidden="true" className="text-blue-700">{collapsed ? '›' : '⌄'}</span>
        <div>
          <p className="text-xs font-black uppercase tracking-[0.16em] text-blue-700/70">Individual Results</p>
          <h2 className="mt-1 text-lg font-black text-slate-900">个人成绩</h2>
          <p className="mt-1 text-xs font-semibold text-slate-500">按赛制决出的名次列出，同轮次淘汰的并列，点击项目可折叠。</p>
        </div>
        <span className="rounded-full bg-blue-50 px-2.5 py-1 text-[11px] font-black text-blue-700">{blocks.length} 个项目</span>
      </button>

      {!collapsed ? <div className="mt-3 space-y-2">
        {!blocks.length ? <p className="text-sm text-slate-500">比赛成绩公布后显示各项目名次。</p> : null}
        {blocks.map((block) => {
          const open = openEvents.has(block.id);
          const champion = block.rows.find((row) => row.place === 1);
          return (
            <div key={block.id} className="overflow-hidden rounded-lg border border-slate-200">
              <button
                type="button"
                onClick={() =>
                  setOpenEvents((prev) => {
                    const next = new Set(prev);
                    if (next.has(block.id)) next.delete(block.id);
                    else next.add(block.id);
                    return next;
                  })
                }
                aria-expanded={open}
                className="flex w-full items-center justify-between gap-2 bg-slate-50 px-3 py-2 text-left transition hover:bg-slate-100"
              >
                <span className="min-w-0">
                  <span className="block truncate text-sm font-black text-slate-900">{block.title}</span>
                  <span className="block truncate text-[11px] font-semibold text-slate-500">
                    {block.stage} · {block.rows.length} 人
                    {champion ? <span className="ml-1 text-amber-700">冠军 {champion.name}</span> : null}
                  </span>
                </span>
                <span className={`shrink-0 text-xs font-black text-slate-400 transition-transform ${open ? 'rotate-90' : ''}`}>›</span>
              </button>
              {open ? (
                <ol className="divide-y divide-slate-100">
                  {block.rows.map((row) => {
                    const tied = block.rows.filter((item) => item.place === row.place).length > 1;
                    return (
                    <li key={`${block.id}-${row.place}-${row.name}`} className="flex items-start gap-2 px-3 py-1.5">
                      <span
                        className={`mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] font-black ${
                          row.place === 1
                            ? 'bg-amber-400 text-white'
                            : row.place === 2
                              ? 'bg-slate-300 text-white'
                              : row.place === 3
                                ? 'bg-orange-400 text-white'
                                : 'bg-slate-100 text-slate-500'
                        }`}
                      >
                        {row.place}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block break-words text-sm font-bold leading-snug text-slate-900">
                          {row.name}
                          {tied ? <span className="ml-1.5 rounded bg-slate-100 px-1 text-[10px] font-black text-slate-500">并列</span> : null}
                        </span>
                        <span className="block break-words text-[11px] font-semibold leading-snug text-slate-500">{row.unit}</span>
                      </span>
                      {PLACE_TEXT[row.place] ? (
                        <span className="mt-0.5 shrink-0 rounded bg-amber-50 px-1.5 py-0.5 text-[10px] font-black text-amber-700">
                          {PLACE_TEXT[row.place]}
                        </span>
                      ) : null}
                    </li>
                    );
                  })}
                </ol>
              ) : null}
            </div>
          );
        })}
      </div> : null}
    </section>
  );
}
