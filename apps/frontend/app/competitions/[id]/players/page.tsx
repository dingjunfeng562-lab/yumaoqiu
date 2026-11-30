'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { PortalFeaturePage } from '@/components/home/PortalFeaturePage';
import { SchoolUnitRanking } from '@/components/bracket/SchoolUnitRanking';
import { PersonalResults } from '@/components/bracket/PersonalResults';
import type { KnockoutBracketData } from '@/components/bracket/KnockoutBracket';

const API_BASE = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000/api';

type EventType = 'MENS_SINGLES' | 'WOMENS_SINGLES' | 'MENS_DOUBLES' | 'WOMENS_DOUBLES' | 'MIXED_DOUBLES';
type EventGroupKey = 'mensSingles' | 'womensSingles' | 'mensDoubles' | 'womensDoubles' | 'mixedDoubles';

const EVENT_GROUPS: Array<{ type: EventType; key: EventGroupKey; fallbackTitle: string }> = [
  { type: 'MENS_SINGLES', key: 'mensSingles', fallbackTitle: '男子单打' },
  { type: 'WOMENS_SINGLES', key: 'womensSingles', fallbackTitle: '女子单打' },
  { type: 'MENS_DOUBLES', key: 'mensDoubles', fallbackTitle: '男子双打' },
  { type: 'WOMENS_DOUBLES', key: 'womensDoubles', fallbackTitle: '女子双打' },
  { type: 'MIXED_DOUBLES', key: 'mixedDoubles', fallbackTitle: '混合双打' },
];

type EventOption = {
  id: string;
  type: EventType;
  label: string;
  isDouble: boolean;
  entrantType?: 'SCHOOL' | 'SOCIAL';
  groupLabel?: string | null;
};

type Competition = {
  id: string;
  title: string;
  location?: string | null;
  /** REGISTRATION_NOT_STARTED | REGISTRATION_OPEN | REGISTRATION_CLOSED | ONGOING | FINISHED */
  status?: string;
  eventOptions?: EventOption[];
};

// 公开名单只有姓名、性别、单位和打码后的联系方式（后端接口也只返回这几项）。
// 单位：学生组是学校，第三方是报名时填的单位。
type Partner = {
  name: string;
  genderLabel?: string;
  unit?: string;
  phone?: string;
};

type Player = {
  id: string;
  name: string;
  primaryName?: string;
  partner?: Partner | null;
  unit?: string;
  phone?: string;
  genderLabel?: string;
  eventId?: string;
  eventType?: string;
  eventName: string;
};

const DOUBLES_TYPES = new Set<string>(['MENS_DOUBLES', 'WOMENS_DOUBLES', 'MIXED_DOUBLES']);

// 左栏固定在屏幕上时离顶部的距离（px）。
const PIN_TOP = 12;

type PinMode = 'static' | 'fixed' | 'bottom';
type PinState = { mode: PinMode; left: number; width: number; height: number };

type PlayersResponse = {
  players: Player[];
  eventGroups?: Array<{ eventId: string; label: string; players: Player[] }>;
  groups: Record<EventGroupKey, Player[]>;
};

// 团体赛名单：一个团体赛（TeamCompetition）下所有代表队的队员。
// 字段来自 GET /competitions/:id/team-rosters（公开接口，只有姓名和性别）。
type TeamMember = { name: string; gender: string | null };
type TeamRow = {
  id: string;
  name: string;
  affiliation?: string;
  groupName: string | null;
  members: TeamMember[];
};
type TeamRoster = {
  id: string;
  name: string;
  /** 所属报名组别；前台按组别分组显示。 */
  groupLabel?: string | null;
  format?: string;
  groupCount?: number | null;
  advancePerGroup?: number | null;
  teams: TeamRow[];
};

// 一个项目的名单；shown 是按搜索词过滤后的部分（没搜索时等于 players）。
type EventList = {
  id: string;
  title: string;
  isDoubles: boolean;
  players: Player[];
  shown: Player[];
};

// 左栏的一个组别。label 是完整组别名；name 是冒号前的短名（「小学组」），detail 是冒号后的说明（出生日期范围等）。
type GroupList = {
  key: string;
  label: string;
  name: string;
  detail: string;
  events: EventList[];
  /** 该组别下的团体赛（同单项一样放在左栏，点开看代表队名单）。 */
  teams: TeamRoster[];
};

type Person = { name: string; genderLabel?: string; unit?: string; phone?: string };

function splitGroupLabel(label: string) {
  const match = label.match(/^(.+?)[：:]\s*(.+)$/);
  return match ? { name: match[1].trim(), detail: match[2].trim() } : { name: label, detail: '' };
}

// 项目名：去掉 label 里的「组别 · 」前缀，只留「男子单打」这类项目名。
function eventTitle(option: EventOption, fallback: string) {
  const label = option.label?.trim() ?? '';
  const group = option.groupLabel?.trim() ?? '';
  if (group && label.startsWith(group)) {
    return label.slice(group.length).replace(/^\s*[·•・]\s*/, '').trim() || fallback;
  }
  return label || fallback;
}

function buildGroups(competition: Competition | null, data: PlayersResponse | null, rosters: TeamRoster[] = []): GroupList[] {
  const options = competition?.eventOptions ?? [];
  if (options.length) {
    const groups = new Map<string, GroupList>();
    for (const option of options) {
      const base = EVENT_GROUPS.find((item) => item.type === option.type);
      if (!base) continue;
      const key = option.groupLabel?.trim() ?? '';
      let group = groups.get(key);
      if (!group) {
        group = { key, label: key, ...splitGroupLabel(key), events: [], teams: [] };
        groups.set(key, group);
      }
      const players = data?.eventGroups?.find((item) => item.eventId === option.id)?.players
        ?? (data?.players ?? []).filter((player) => player.eventId === option.id);
      group.events.push({
        id: option.id,
        title: eventTitle(option, base.fallbackTitle),
        isDoubles: option.isDouble ?? DOUBLES_TYPES.has(option.type),
        players,
        shown: players,
      });
    }
    // 团体赛在左栏单独成一块（和小学组、初中组同级），不挂到报名组别下面。
    const teamList = rosters.filter((roster) => roster.teams?.length);
    if (teamList.length) {
      groups.set('__teams', {
        key: '__teams',
        label: '团体赛',
        name: '团体赛',
        detail: '',
        events: [],
        teams: teamList,
      });
    }
    return [...groups.values()];
  }

  // 赛事没有配置项目选项时（老数据），按五个固定项目分。
  if (!data) return [];
  return [{
    key: '',
    label: '',
    name: '',
    detail: '',
    teams: [],
    events: EVENT_GROUPS.map((group) => {
      const players = data.groups?.[group.key] ?? [];
      return { id: group.type, title: group.fallbackTitle, isDoubles: DOUBLES_TYPES.has(group.type), players, shown: players };
    }),
  }];
}

function playerMatches(player: Player, q: string) {
  return [player.primaryName, player.name, player.unit, player.phone, player.partner?.name, player.partner?.unit, player.partner?.phone]
    .some((value) => value?.toLowerCase().includes(q));
}

function entryPeople(player: Player): Person[] {
  const first = { name: player.primaryName || player.name, genderLabel: player.genderLabel, unit: player.unit, phone: player.phone };
  if (!player.partner) return [first];
  return [
    first,
    { name: player.partner.name, genderLabel: player.partner.genderLabel, unit: player.partner.unit || player.unit, phone: player.partner.phone },
  ];
}

function countLabel(event: EventList) {
  return `${event.players.length} ${event.isDoubles ? '队' : '人'}`;
}

export default function CompetitionPlayersPage() {
  const params = useParams<{ id: string }>();
  const id = params?.id;
  const [competition, setCompetition] = useState<Competition | null>(null);
  const [data, setData] = useState<PlayersResponse | null>(null);
  const [teamRosters, setTeamRosters] = useState<TeamRoster[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [selectedEventId, setSelectedEventId] = useState<string | null>(null);
  const [pin, setPin] = useState<PinState>({ mode: 'static', left: 0, width: 0, height: 0 });
  const layoutRef = useRef<HTMLDivElement>(null);
  const railRef = useRef<HTMLDivElement>(null);
  const asideRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!id) return;
    let alive = true;
    async function loadPlayers() {
      setLoading(true);
      setError('');
      try {
        const [competitionRes, playersRes, rostersRes] = await Promise.all([
          fetch(`${API_BASE}/competitions/${id}`, { cache: 'no-store' }),
          fetch(`${API_BASE}/competitions/${id}/players`, { cache: 'no-store' }),
          fetch(`${API_BASE}/competitions/${id}/team-rosters`, { cache: 'no-store' }),
        ]);
        if (!competitionRes.ok || !playersRes.ok) throw new Error('选手列表加载失败');
        const [competitionData, playersData, rostersData] = await Promise.all([
          competitionRes.json(),
          playersRes.json(),
          rostersRes.json().catch(() => []),
        ]);
        if (!alive) return;
        setCompetition(competitionData);
        setData(playersData);
        setTeamRosters(Array.isArray(rostersData) ? rostersData : []);
      } catch (err) {
        if (alive) setError(err instanceof Error ? err.message : '选手列表加载失败');
      } finally {
        if (alive) setLoading(false);
      }
    }
    loadPlayers();
    return () => {
      alive = false;
    };
  }, [id]);

  const groups = useMemo(() => buildGroups(competition, data, teamRosters), [competition, data, teamRosters]);
  const q = query.trim().toLowerCase();
  const shownGroups = useMemo(
    () => (q
      ? groups.map((group) => ({
        ...group,
        events: group.events.map((event) => ({ ...event, shown: event.players.filter((player) => playerMatches(player, q)) })),
      }))
      : groups),
    [groups, q],
  );

  const allEvents = shownGroups.flatMap((group) => group.events.map((event) => ({ group, event })));
  const totalEntries = allEvents.reduce((sum, item) => sum + item.event.players.length, 0);
  const matchedEntries = allEvents.reduce((sum, item) => sum + item.event.shown.length, 0);
  const matchedEvents = allEvents.filter((item) => item.event.shown.length > 0).length;
  // 选中的项目；没选过（或选中的不存在）时取第一个有人的项目。
  const groupTeamsList = shownGroups.flatMap((group) => group.teams.map((roster) => ({ group, roster })));
  const explicitTeam = groupTeamsList.find((item) => `team:${item.roster.id}` === selectedEventId) ?? null;
  // 没有单项名单、也没手动选过时，默认打开第一个团体赛。
  const activeTeam = explicitTeam
    ?? (selectedEventId || allEvents.some((item) => item.event.shown.length > 0) ? null : groupTeamsList[0] ?? null);
  const active = activeTeam
    ? null
    : allEvents.find((item) => item.event.id === selectedEventId)
      ?? allEvents.find((item) => item.event.shown.length > 0)
      ?? allEvents[0]
      ?? null;
  const registrationOpen = competition?.status === 'REGISTRATION_OPEN';
  const showLayout = (totalEntries > 0 && Boolean(active)) || Boolean(activeTeam) || groupTeamsList.length > 0;

  // 左栏固定：名单翻过屏幕顶部后，把左栏钉在屏幕上方；名单到底时左栏跟着名单底部走。
  // 不能用 CSS sticky：globals.css 给 html 和 body 都设了 overflow-x: hidden，sticky 不会生效
  //（站点顶栏也因此不固定）。做法同 LiveMatchBoard：按滚动位置切换成 fixed。
  useEffect(() => {
    const rail = railRef.current;
    const aside = asideRef.current;
    if (!showLayout || !rail || !aside) return;
    let frame = 0;
    const update = () => {
      frame = 0;
      const box = rail.getBoundingClientRect();
      const height = aside.offsetHeight;
      const mode: PinMode = box.top >= PIN_TOP ? 'static' : box.bottom - height < PIN_TOP ? 'bottom' : 'fixed';
      setPin((prev) => (
        prev.mode === mode && prev.left === box.left && prev.width === box.width && prev.height === height
          ? prev
          : { mode, left: box.left, width: box.width, height }
      ));
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    schedule();
    window.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    const observer = new ResizeObserver(schedule);
    observer.observe(rail);
    observer.observe(aside);
    return () => {
      window.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
      observer.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [showLayout]);

  // 搜索时如果当前项目里没有匹配的人，自动跳到第一个有匹配的项目。
  function handleQueryChange(value: string) {
    setQuery(value);
    const nextQ = value.trim().toLowerCase();
    if (!nextQ) return;
    if (active?.event.players.some((player) => playerMatches(player, nextQ))) return;
    const hit = groups.flatMap((group) => group.events).find((event) => event.players.some((player) => playerMatches(player, nextQ)));
    if (hit) setSelectedEventId(hit.id);
  }

  // 切换项目后，如果页面已经往下翻过名单，滚回名单顶部。
  // 先同步换好名单再滚动：反过来的话，换名单时浏览器的滚动锚定会把位置又挪走。
  function selectEvent(eventId: string) {
    flushSync(() => setSelectedEventId(eventId));
    const layout = layoutRef.current;
    if (!layout) return;
    const top = layout.getBoundingClientRect().top;
    // 全站 html 设了 scroll-behavior: smooth；名单已经换了，直接跳回去，不播放长距离滚动动画。
    if (top < PIN_TOP) window.scrollTo({ top: window.scrollY + top - PIN_TOP, behavior: 'instant' });
  }

  // 团体赛名单：有队伍数据时，选手名单页里就能切过去看，不用另开页面。
  const hasTeams = teamRosters.some((row) => (row.teams?.length ?? 0) > 0);

  // 单位排行：用对阵接口的成绩算，参赛列表页顶部也放一份。
  const [rankBrackets, setRankBrackets] = useState<KnockoutBracketData[]>([]);
  useEffect(() => {
    let alive = true;
    fetch(`${API_BASE}/public/brackets`, { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((payload) => {
        if (!alive || !payload?.brackets) return;
        setRankBrackets((payload.brackets as KnockoutBracketData[]).filter((item) => item.tournamentId === id));
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [id]);

  return (
    <PortalFeaturePage activeHref="/competitions" title="参赛选手列表" hideHero>
      <div className="mb-4 flex flex-col gap-4 sm:mb-5 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
        <div className="min-w-0">
          <h2 className="text-2xl font-black leading-tight text-slate-950 sm:text-3xl">{competition?.title ?? '赛事选手'}</h2>
          <p className="mt-1 text-sm font-semibold text-slate-500 sm:text-base">
            {competition?.location || '地点待公布'}
          </p>
        </div>
        <div className="grid gap-4 lg:grid-cols-2 lg:items-start">
          <SchoolUnitRanking tournamentId={id} brackets={rankBrackets} />
          <PersonalResults tournamentId={id} brackets={rankBrackets} />
        </div>

        {registrationOpen ? (
          <div className="flex gap-3">
            <Link
              href={`/competitions/${id}/register`}
              className="inline-flex h-10 items-center justify-center rounded-lg bg-amber-400 px-4 text-sm font-black text-white"
            >
              立即报名
            </Link>
          </div>
        ) : null}
      </div>

      {loading ? (
        <div className="rounded-lg border border-blue-100 bg-white p-8 text-sm font-semibold text-slate-500 shadow-sm">
          选手列表加载中...
        </div>
      ) : error ? (
        <div className="rounded-lg border border-red-200 bg-red-50 p-8 text-sm font-bold text-red-600">
          {error}
        </div>
      ) : (
        <>
          {showLayout ? (
            <>
          <div className="mb-3 flex flex-col gap-2 sm:mb-4 sm:flex-row sm:items-center sm:gap-4">
            <label className="relative block w-full sm:max-w-md">
              <span className="sr-only">搜索选手</span>
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                className="pointer-events-none absolute left-3 top-1/2 h-5 w-5 -translate-y-1/2 text-slate-400"
                aria-hidden
              >
                <circle cx="11" cy="11" r="6.5" />
                <path d="M20 20l-4-4" />
              </svg>
              <input
                type="search"
                value={query}
                onChange={(event) => handleQueryChange(event.target.value)}
                placeholder="搜索姓名、单位或手机尾号"
                className="h-12 w-full rounded-lg border border-blue-100 bg-white pl-10 pr-3 text-base font-semibold text-slate-900 shadow-sm placeholder:font-medium placeholder:text-slate-400 focus:border-blue-400 focus:outline-none focus:ring-2 focus:ring-blue-100"
              />
            </label>
            {q ? (
              <p className="text-sm font-bold text-slate-600">
                {matchedEntries > 0 ? (
                  <>
                    找到 <span className="text-amber-600">{matchedEntries}</span> 条，分布在 {matchedEvents} 个项目
                  </>
                ) : (
                  <>没有找到「{query.trim()}」</>
                )}
              </p>
            ) : null}
          </div>

          <div ref={layoutRef} className="flex items-start gap-3 sm:gap-5">
            {/* rail 占住左栏的位置；左栏 fixed 后，rail 保持原来的宽高，名单不会跳动 */}
            <div
              ref={railRef}
              className="relative w-[6.75rem] shrink-0 self-stretch md:w-56"
              style={pin.mode === 'static' ? undefined : { minHeight: pin.height }}
            >
              <aside
                ref={asideRef}
                style={
                  pin.mode === 'fixed'
                    ? { position: 'fixed', top: PIN_TOP, left: pin.left, width: pin.width }
                    : pin.mode === 'bottom'
                      ? { position: 'absolute', bottom: 0, left: 0, right: 0 }
                      : undefined
                }
                className="z-10 max-h-[calc(100dvh-118px)] overflow-y-auto overscroll-contain rounded-lg border border-blue-100 bg-white py-1 shadow-sm lg:max-h-[calc(100dvh-24px)]"
              >
                <nav aria-label="组别与项目">
                  {shownGroups.map((group, groupIndex) => {
                    const groupName = group.name || (shownGroups.length > 1 ? '其他项目' : '');
                    const divider = groupIndex > 0 ? 'border-t border-blue-50' : '';
                    // 只有一个项目的组别合成一项：组别名 + 小字项目名。
                    if (groupName && group.events.length === 0 && group.teams.length === 1) {
                      const roster = group.teams[0];
                      return (
                        <div key={group.key} className={divider}>
                          <SideButton
                            label={groupName}
                            sub={`${roster.teams.length} 队`}
                            count={roster.teams.length}
                            searching={Boolean(q)}
                            active={activeTeam?.roster.id === roster.id}
                            onClick={() => selectEvent(`team:${roster.id}`)}
                          />
                        </div>
                      );
                    }
                    if (groupName && group.events.length === 1 && group.teams.length === 0) {
                      const event = group.events[0];
                      return (
                        <div key={group.key} className={divider}>
                          <SideButton
                            label={groupName}
                            sub={event.title}
                            detail={group.detail}
                            count={q ? event.shown.length : event.players.length}
                            searching={Boolean(q)}
                            active={Boolean(active && active.event.id === event.id)}
                            onClick={() => selectEvent(event.id)}
                          />
                        </div>
                      );
                    }
                    return (
                      <div key={group.key} className={divider}>
                        {groupName ? (
                          <div className="px-2.5 pb-1 pt-3 sm:px-4">
                            <p className="break-words text-[13px] font-black leading-5 text-slate-900 sm:text-sm">{groupName}</p>
                            {group.detail ? (
                              <p className="mt-0.5 hidden text-[11px] font-semibold leading-4 text-slate-400 md:block">{group.detail}</p>
                            ) : null}
                          </div>
                        ) : null}
                        {group.events.map((event) => (
                          <SideButton
                            key={event.id}
                            label={event.title}
                            count={q ? event.shown.length : event.players.length}
                            searching={Boolean(q)}
                            active={Boolean(active && active.event.id === event.id)}
                            indent={Boolean(groupName)}
                            onClick={() => selectEvent(event.id)}
                          />
                        ))}
                        {group.teams.map((roster) => {
                          const members = roster.teams.reduce((n, team) => n + team.members.length, 0);
                          return (
                            <SideButton
                              key={roster.id}
                              label={roster.name || '团体赛'}
                              sub={`${roster.teams.length} 队`}
                              count={roster.teams.length}
                              searching={Boolean(q)}
                              active={activeTeam?.roster.id === roster.id}
                              indent={Boolean(groupName)}
                              onClick={() => selectEvent(`team:${roster.id}`)}
                            />
                          );
                        })}
                      </div>
                    );
                  })}
                </nav>
              </aside>
            </div>

            {activeTeam
              ? <TeamRosterPanel rosters={[activeTeam.roster]} />
              : active
                ? <EventPanel group={active.group} event={active.event} query={query.trim()} q={q} />
                : null}
          </div>
            </>
          ) : !hasTeams ? (
            <div className="rounded-lg border border-blue-100 bg-white p-10 text-center shadow-sm">
              <h3 className="text-xl font-black text-slate-950">还没有可展示的名单。</h3>
              <p className="mt-2 text-sm font-semibold text-slate-500">报名通过管理员审核后，会按组别和项目显示在这里。</p>
            </div>
          ) : null}

        </>
      )}
    </PortalFeaturePage>
  );
}

function teamNameHit(team: TeamRow, q: string) {
  return team.name.toLowerCase().includes(q) || (team.affiliation ?? '').toLowerCase().includes(q);
}

// 团体名单：按组别（A组/B组…）分组，每支代表队一张卡片，点开看队员。
// 搜索命中队伍名/单位时展开全部队员；只命中队员名时只显示命中的人。
function TeamRosterPanel({ rosters }: { rosters: TeamRoster[] }) {
  const [query, setQuery] = useState('');
  const [openIds, setOpenIds] = useState<Set<string>>(() => new Set());
  const q = query.trim().toLowerCase();

  const sections = useMemo(
    () => rosters
      .map((row) => ({
        row,
        teams: row.teams
          .filter((team) => !q || teamNameHit(team, q) || team.members.some((member) => member.name.toLowerCase().includes(q)))
          .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN')),
      }))
      .filter((section) => section.teams.length > 0),
    [rosters, q],
  );

  const totalTeams = rosters.reduce((n, row) => n + row.teams.length, 0);
  const totalMembers = rosters.reduce((n, row) => n + row.teams.reduce((m, team) => m + team.members.length, 0), 0);
  const visibleTeams = sections.reduce((n, section) => n + section.teams.length, 0);
  const allOpen = totalTeams > 0 && openIds.size >= totalTeams;

  function toggle(teamId: string) {
    setOpenIds((prev) => {
      const next = new Set(prev);
      if (next.has(teamId)) next.delete(teamId);
      else next.add(teamId);
      return next;
    });
  }

  function toggleAll() {
    if (allOpen) {
      setOpenIds(new Set());
      return;
    }
    setOpenIds(new Set(rosters.flatMap((row) => row.teams.map((team) => team.id))));
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:gap-3">
        <label className="relative block w-full sm:max-w-md">
          <span className="sr-only">搜索代表队或队员</span>
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
            className="pointer-events-none absolute left-3 top-1/2 h-5 w-5 -translate-y-1/2 text-slate-400"
            aria-hidden
          >
            <circle cx="11" cy="11" r="6.5" />
            <path d="M20 20l-4-4" />
          </svg>
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索代表队、单位或队员姓名"
            className="h-12 w-full rounded-lg border border-blue-100 bg-white pl-10 pr-3 text-base font-semibold text-slate-900 shadow-sm placeholder:font-medium placeholder:text-slate-400 focus:border-blue-400 focus:outline-none focus:ring-2 focus:ring-blue-100"
          />
        </label>
        <div className="flex items-center justify-between gap-3 sm:justify-end">
          <p className="text-sm font-semibold text-slate-500">
            共 <span className="font-black text-slate-700">{totalTeams}</span> 支代表队、
            <span className="font-black text-slate-700">{totalMembers}</span> 名队员
            {q ? <span className="ml-1 text-amber-600">（找到 {visibleTeams} 队）</span> : null}
          </p>
          <button
            type="button"
            onClick={toggleAll}
            className="tappable shrink-0 rounded-md border border-blue-100 bg-white px-2.5 py-1.5 text-xs font-black text-blue-700 shadow-sm hover:bg-blue-50"
          >
            {allOpen ? '全部收起' : '全部展开'}
          </button>
        </div>
      </div>

      {!sections.length ? (
        <p className="rounded-lg border border-blue-100 bg-white p-6 text-center text-sm font-semibold text-slate-500 shadow-sm">
          没有找到「{query.trim()}」对应的代表队或队员。
        </p>
      ) : null}

      {sections.map(({ row, teams }) => (
        <section key={row.id} className="rounded-lg border border-blue-100 bg-white p-3 shadow-sm sm:p-4">
          <div className="flex flex-wrap items-baseline justify-between gap-2 px-1 pb-2">
            <h3 className="text-base font-black text-slate-900 sm:text-lg">
              {row.groupLabel ? <span className="mr-1.5 rounded bg-blue-50 px-1.5 py-0.5 text-[11px] font-black text-blue-700 align-middle">{row.groupLabel}</span> : null}
              {row.name}
            </h3>
            <span className="text-xs font-semibold text-slate-400">
              {row.teams.length} 队 · {row.teams.reduce((n, team) => n + team.members.length, 0)} 人
            </span>
          </div>
          <div className="flex flex-col gap-3">
            {teams.map((team) => {
                  const members = q && !teamNameHit(team, q)
                    ? team.members.filter((member) => member.name.toLowerCase().includes(q))
                    : team.members;
                  const open = q ? true : openIds.has(team.id);
                  return (
                    <div key={team.id} className="overflow-hidden rounded-lg border border-blue-100 bg-white">
                      <button
                        type="button"
                        onClick={() => toggle(team.id)}
                        aria-expanded={open}
                        className="tappable flex w-full items-center justify-between gap-3 px-3 py-2.5 text-left transition hover:bg-blue-50/60 sm:px-4"
                      >
                        <span className="min-w-0">
                          <span className="block break-words text-[15px] font-black text-slate-900 sm:text-base">
                            <Highlight text={team.name} q={q} />
                          </span>
                          <span className="mt-0.5 block text-xs font-semibold text-slate-400">
                            {members.length} 人
                          </span>
                        </span>
                        <span
                          aria-hidden
                          className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-blue-50 text-base font-black text-blue-700 transition ${open ? 'rotate-45' : ''}`}
                        >
                          +
                        </span>
                      </button>
                      {open ? (
                        <div className="flex flex-wrap gap-1.5 border-t border-blue-50 bg-blue-50/40 px-3 py-2.5 sm:px-4">
                          {members.length ? members.map((member) => (
                            <span
                              key={`${team.id}-${member.name}`}
                              className="inline-flex items-baseline gap-1 rounded-md bg-white px-2 py-1 text-sm font-semibold text-slate-700 shadow-sm"
                            >
                              <Highlight text={member.name} q={q} />
                              {member.gender ? (
                                <span className={`text-[10px] font-black ${member.gender === 'FEMALE' ? 'text-pink-500' : 'text-blue-500'}`}>
                                  {member.gender === 'FEMALE' ? '女' : '男'}
                                </span>
                              ) : null}
                            </span>
                          )) : (
                            <span className="text-xs font-semibold text-slate-400">暂无队员</span>
                          )}
                        </div>
                      ) : null}
                    </div>
                  );
            })}
          </div>
        </section>
      ))}
    </div>
  );
}

// 按组别名（A组、B组…；没有组别时归到「未分组」）分组，组内按队伍名排。
function groupTeams(teams: TeamRow[]) {
  const map = new Map<string, TeamRow[]>();
  for (const team of teams) {
    const key = team.groupName?.trim() ?? '';
    const list = map.get(key);
    if (list) list.push(team);
    else map.set(key, [team]);
  }
  return [...map.entries()]
    .sort((a, b) => {
      if (!a[0]) return 1;
      if (!b[0]) return -1;
      return a[0].localeCompare(b[0], 'zh-CN', { numeric: true });
    })
    .map(([name, list]) => ({ name, teams: [...list].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN')) }));
}

function SideButton({
  label,
  sub,
  detail,
  count,
  searching,
  active,
  indent,
  onClick,
}: {
  label: string;
  sub?: string;
  detail?: string;
  count: number;
  searching: boolean;
  active: boolean;
  indent?: boolean;
  onClick: () => void;
}) {
  const dim = count === 0 && !active;
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={active ? 'true' : undefined}
      className={`tappable flex w-full items-start justify-between gap-1.5 border-l-[3px] py-2.5 pr-2.5 text-left transition sm:pr-4 ${
        indent ? 'pl-3.5 sm:pl-6' : 'pl-2.5 sm:pl-4'
      } ${active ? 'border-blue-600 bg-blue-50' : 'border-transparent hover:bg-slate-50'}`}
    >
      <span className={`min-w-0 ${dim ? 'opacity-50' : ''}`}>
        <span
          className={`block break-words leading-5 ${indent ? 'text-[13px] font-bold sm:text-sm' : 'text-[13px] font-black sm:text-sm'} ${
            active ? 'text-blue-800' : 'text-slate-800'
          }`}
        >
          {label}
        </span>
        {sub ? <span className="mt-0.5 block text-[11px] font-semibold leading-4 text-slate-500 sm:text-xs">{sub}</span> : null}
        {detail ? <span className="mt-0.5 hidden text-[11px] font-semibold leading-4 text-slate-400 md:block">{detail}</span> : null}
      </span>
      <span
        className={`shrink-0 text-[11px] font-black tabular-nums leading-5 sm:text-xs ${
          searching && count > 0 ? 'rounded bg-amber-100 px-1 text-amber-700' : active ? 'text-blue-700' : 'text-slate-400'
        } ${dim ? 'opacity-50' : ''}`}
      >
        {count}
      </span>
    </button>
  );
}

function EventPanel({ group, event, query, q }: { group: GroupList; event: EventList; query: string; q: string }) {
  const entries = event.shown.map((player) => ({ player, index: event.players.indexOf(player) + 1 }));
  return (
    <section className="min-w-0 flex-1 overflow-hidden rounded-lg border border-blue-100 bg-white shadow-sm">
      <div className="border-b border-blue-50 bg-blue-50 px-3 py-3 sm:px-5 sm:py-4">
        <div className="flex items-start justify-between gap-2">
          <h3 className="min-w-0 text-lg font-black text-blue-900 sm:text-xl">{event.title}</h3>
          <span className="shrink-0 rounded-full bg-white px-2.5 py-1 text-xs font-black text-blue-700">
            {q ? `${event.shown.length} / ${countLabel(event)}` : countLabel(event)}
          </span>
        </div>
        {group.label ? (
          <p className="mt-1 break-words text-xs font-semibold leading-5 text-blue-900/60 sm:text-sm">{group.label}</p>
        ) : null}
      </div>

      {event.players.length === 0 ? (
        <p className="p-4 text-sm font-semibold text-slate-500 sm:p-6">该项目暂无已通过审核的参赛选手。</p>
      ) : entries.length === 0 ? (
        <p className="p-4 text-sm font-semibold text-slate-500 sm:p-6">该项目里没有找到「{query}」。</p>
      ) : (
        <>
          {/* 手机：每人（每队）一行卡片，姓名+性别一行，单位、联系方式小字 */}
          <ol className="md:hidden">
            {entries.map(({ player, index }) => (
              <li
                key={player.id}
                className={`flex gap-2.5 px-3 py-2.5 ${event.isDoubles ? 'border-t-2 border-blue-100' : 'border-t border-blue-50'} first:border-t-0`}
              >
                <span className="w-6 shrink-0 pt-0.5 text-right text-xs font-bold tabular-nums text-slate-400">{index}</span>
                <div className="min-w-0 flex-1 space-y-2">
                  {entryPeople(player).map((person, i) => (
                    <PersonLines key={i} person={person} q={q} />
                  ))}
                </div>
              </li>
            ))}
          </ol>

          {/* 电脑：表格；双打每队两行，序号跨两行，搭档行浅色底 */}
          <table className="hidden w-full text-left text-[15px] md:table lg:text-base">
            <thead className="text-sm font-black text-slate-500">
              <tr>
                <th className="w-16 whitespace-nowrap px-4 py-3 text-center">序号</th>
                <th className="whitespace-nowrap px-4 py-3">姓名</th>
                <th className="whitespace-nowrap px-4 py-3">性别</th>
                <th className="whitespace-nowrap px-4 py-3">单位</th>
                <th className="whitespace-nowrap px-4 py-3">联系方式</th>
              </tr>
            </thead>
            <tbody>
              {entries.map(({ player, index }) => {
                const people = entryPeople(player);
                return (
                  <Fragment key={player.id}>
                    {people.map((person, i) => (
                      <tr
                        key={i}
                        className={
                          i > 0
                            ? 'border-t border-blue-50/60 bg-blue-50/30'
                            : event.isDoubles
                              ? 'border-t-2 border-blue-100'
                              : 'border-t border-blue-50'
                        }
                      >
                        {i === 0 ? (
                          <td rowSpan={people.length} className="bg-white px-4 py-3.5 text-center font-bold tabular-nums text-slate-400">
                            {index}
                          </td>
                        ) : null}
                        <td className="px-4 py-3.5 font-bold text-slate-900">
                          <Highlight text={person.name} q={q} />
                        </td>
                        <td className="whitespace-nowrap px-4 py-3.5 text-slate-600">{person.genderLabel ?? '-'}</td>
                        <td className="px-4 py-3.5 font-semibold text-slate-700">
                          <Highlight text={person.unit || '-'} q={q} />
                        </td>
                        <td className="whitespace-nowrap px-4 py-3.5 tabular-nums text-slate-600">
                          <Highlight text={person.phone || '-'} q={q} />
                        </td>
                      </tr>
                    ))}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </>
      )}
    </section>
  );
}

function PersonLines({ person, q }: { person: Person; q: string }) {
  return (
    <div className="min-w-0">
      <p className="flex flex-wrap items-baseline gap-x-1.5">
        <span className="text-base font-bold text-slate-900">
          <Highlight text={person.name} q={q} />
        </span>
        {person.genderLabel ? <span className="text-sm font-semibold text-slate-500">{person.genderLabel}</span> : null}
      </p>
      <p className="mt-0.5 break-words text-sm font-semibold leading-5 text-slate-600">
        <Highlight text={person.unit || '-'} q={q} />
      </p>
      {person.phone ? (
        <p className="text-sm tabular-nums leading-5 text-slate-500">
          <Highlight text={person.phone} q={q} />
        </p>
      ) : null}
    </div>
  );
}

// 把搜索词在文本里标黄。
function Highlight({ text, q }: { text: string; q: string }) {
  if (!q) return <>{text}</>;
  const lower = text.toLowerCase();
  const parts: ReactNode[] = [];
  let from = 0;
  let at = lower.indexOf(q);
  while (at !== -1) {
    if (at > from) parts.push(text.slice(from, at));
    parts.push(
      <mark key={at} className="rounded-sm bg-amber-200 px-0.5 text-inherit">
        {text.slice(at, at + q.length)}
      </mark>,
    );
    from = at + q.length;
    at = lower.indexOf(q, from);
  }
  if (from < text.length) parts.push(text.slice(from));
  return <>{parts}</>;
}
