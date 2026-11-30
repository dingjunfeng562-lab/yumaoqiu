'use client';

import { useDeferredValue, useEffect, useMemo, useState } from 'react';
import { useLiveBrackets } from '@/lib/use-live-brackets';
import { KnockoutBracket, type KnockoutBracketData } from './KnockoutBracket';

// Live wrapper around the bracket section: keeps the server-rendered
// brackets as initial state. Live score ticks patch the affected match in
// place (bracket:match), and advances / forfeits / clears refetch only this
// tournament, so everything updates without a page reload (see useLiveBrackets).
export function LiveBracketsSection({
  tournamentId,
  initialBrackets,
}: {
  tournamentId: string;
  initialBrackets: KnockoutBracketData[];
}) {
  const { brackets: allBrackets } = useLiveBrackets(initialBrackets, { tournamentId });
  const brackets = useMemo(() => allBrackets.filter((bracket) => bracket.tournamentId === tournamentId), [allBrackets, tournamentId]);

  // 报名组别名（小学生甲组、初中组…）：对阵接口只给项目名，这里从赛事详情里取 eventOptions 的组别。
  const API = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000/api';
  const [groupNames, setGroupNames] = useState<Record<string, string>>({});
  const [query, setQuery] = useState('');
  useEffect(() => {
    let alive = true;
    fetch(`${API}/competitions/${encodeURIComponent(tournamentId)}`, { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((payload) => {
        if (!alive || !payload?.eventOptions) return;
        const map: Record<string, string> = {};
        for (const option of payload.eventOptions as Array<{ id?: string; groupLabel?: string | null }>) {
          if (option?.id && option?.groupLabel) map[option.id] = option.groupLabel;
        }
        setGroupNames(map);
      })
      .catch(() => {});
    return () => { alive = false; };
  }, [API, tournamentId]);

  const deferredQuery = useDeferredValue(query);
  const keyword = deferredQuery.trim().toLowerCase();

  // 搜索：匹配组别名、项目名、参赛者姓名（含双打搭档）。命中的项目自动展开。
  const visible = useMemo(() => {
    if (!keyword) return brackets.map((bracket) => ({ bracket, hits: 0, matched: false }));
    return brackets
      .map((bracket) => {
        const names = bracket.participants.map((participant) => participant.name ?? '').join(' ').toLowerCase();
        const label = `${groupNames[bracket.id] ?? ''} ${bracket.title ?? ''}`.toLowerCase();
        const hitPeople = keyword
          ? bracket.participants.filter((participant) => (participant.name ?? '').toLowerCase().includes(keyword)).length
          : 0;
        const matched = hitPeople > 0 || label.includes(keyword);
        return { bracket, hits: hitPeople, matched };
      })
      .filter((item) => item.matched);
  }, [brackets, groupNames, keyword]);

  if (!brackets.length) {
    return (
      <div className="rounded-xl border border-dashed border-blue-200 bg-white px-5 py-8 text-center shadow-sm sm:py-10">
        <p className="text-sm font-black text-slate-700">该赛事未发布对阵表</p>
        <p className="mt-1 text-xs font-semibold text-slate-500">
          报名截止并完成抽签后,这里会自动展示完整的淘汰赛签表。
        </p>
      </div>
    );
  }

  return (
    <>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg border border-blue-100 bg-white px-3 py-2 shadow-sm">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1.5">
          <label className="relative block w-full sm:max-w-sm">
            <span className="sr-only">搜索组别、项目或选手</span>
            <svg
              viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round"
              className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" aria-hidden
            >
              <circle cx="11" cy="11" r="6.5" />
              <path d="M20 20l-4-4" />
            </svg>
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索组别、项目或选手姓名"
              className="h-10 w-full rounded-lg border border-blue-100 bg-white pl-9 pr-3 text-sm font-semibold text-slate-900 placeholder:font-medium placeholder:text-slate-400 focus:border-blue-400 focus:outline-none focus:ring-2 focus:ring-blue-100"
            />
          </label>
          <span className="shrink-0 text-xs font-semibold text-slate-500" aria-live="polite">
            {keyword ? `找到 ${visible.length} 个项目` : `共 ${brackets.length} 个项目`}
          </span>
        </div>
      </div>

      {keyword && !visible.length ? (
        <div className="rounded-xl border border-blue-100 bg-white px-6 py-10 text-center shadow-sm">
          <p className="text-base font-black text-slate-800">没有找到包含「{query.trim()}」的项目或选手</p>
          <p className="mt-2 text-sm font-semibold text-slate-500">换个关键词试试，或者清空搜索查看全部项目。</p>
        </div>
      ) : null}

      {visible.map(({ bracket, hits }) => (
        <KnockoutBracket
          key={bracket.id}
          data={bracket}
          groupName={groupNames[bracket.id]}
          defaultOpen={keyword ? true : false}
          searchKeyword={keyword || undefined}
          searchHits={hits}
        />
      ))}
    </>
  );
}
