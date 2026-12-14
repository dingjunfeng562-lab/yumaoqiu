'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useSession } from 'next-auth/react';
import { ConfigProvider, Select, Spin, theme } from 'antd';
import {
  AimOutlined, ArrowLeftOutlined, FullscreenExitOutlined, FullscreenOutlined,
  LeftOutlined, ReloadOutlined, RightOutlined, SearchOutlined, ThunderboltFilled, TrophyOutlined,
} from '@ant-design/icons';
import { apiFetch } from '@/lib/api';
import { TournamentScreenTitle } from '@/components/screen/TournamentScreenTitle';
import { readLocalScreenSettings } from '@/lib/screen-settings';
import { sortTournaments, type MMTournament } from '@/lib/match-management';
import { courtStates, directorBoard, type CourtState } from '@/lib/court-director';
import { CourtScene, type SceneControls } from './CourtScene';
import { CourtPanel } from './CourtPanel';
import { useDirectorOverview } from './useDirectorOverview';
import styles from './director.module.css';

const management = '/nicaiyixiahh/match-management';
const states = Object.keys(courtStates) as CourtState[];

function useFullscreenControls() {
  const [mode, setMode] = useState<'windowed' | 'clean' | 'controls'>('windowed');
  useEffect(() => {
    let timer: number | undefined;
    const sync = () => {
      window.clearTimeout(timer);
      setMode(document.fullscreenElement ? 'clean' : 'windowed');
    };
    const hide = () => {
      // 下拉菜单关闭后输入框仍可能持有焦点，此时允许恢复全屏标题。
      if (document.activeElement?.matches('[role="combobox"][aria-expanded="true"], :is(button, a, summary):focus-visible')) {
        timer = window.setTimeout(hide, 1000);
        return;
      }
      setMode('clean');
    };
    const reveal = (event: Event) => {
      if (!document.fullscreenElement) return;
      if (event instanceof PointerEvent && event.type === 'pointermove' && !event.movementX && !event.movementY) return;
      if (event instanceof KeyboardEvent && event.key === 'Escape') return;
      setMode('controls');
      window.clearTimeout(timer);
      timer = window.setTimeout(hide, 3000);
    };
    const events = ['pointermove', 'pointerdown', 'pointerup', 'wheel', 'keydown'];
    document.addEventListener('fullscreenchange', sync);
    // 先让画布按按下时的状态处理触点，避免唤出控件的一次轻触选中场次。
    for (const event of events) document.addEventListener(event, reveal);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('fullscreenchange', sync);
      for (const event of events) document.removeEventListener(event, reveal);
    };
  }, []);
  return mode;
}

export function CourtDirector({ requestedId }: { requestedId: string }) {
  const { data: session } = useSession();
  const token = session?.user?.accessToken;
  const [tournaments, setTournaments] = useState<MMTournament[]>();
  const [choice, setChoice] = useState(requestedId);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [effects, setEffects] = useState(true);
  const screen = useFullscreenControls();
  const expanded = screen !== 'windowed';

  useEffect(() => {
    if (!token) return;
    const controller = new AbortController();
    apiFetch<MMTournament[]>('/match-management/tournaments', { token, cache: 'no-store', signal: controller.signal })
      .then(list => {
        if (!controller.signal.aborted) {
          setTournaments(sortTournaments(list, Date.now()));
          setError('');
        }
      })
      .catch(e => { if (!controller.signal.aborted) setError(e instanceof Error ? e.message : '读取赛事失败'); });
    return () => controller.abort();
  }, [token, attempt]);
  const tournament = tournaments?.find(t => t.id === choice) ?? tournaments?.[0];
  return <ConfigProvider theme={{ algorithm: theme.darkAlgorithm, token: {
    colorPrimary: '#d1ff52', colorBgContainer: '#151b26', colorBgElevated: '#1a2130', colorBorder: '#2c3544',
    colorTextPlaceholder: '#95a2b7', colorText: '#f3f6fc', borderRadius: 7, controlHeight: 36,
  } }}>
    <main className={styles.workspace} data-screen={screen}>
      <header className={styles.header}>
        <div className={styles.brand}>
          <svg width="38" height="38" viewBox="0 0 40 40" fill="currentColor" aria-hidden>
            <path d="M7 23 12 4l7-1-9 22Zm5 4L22 3l7 2-14 24Zm5 3L32 7l5 6-17 19Z" />
            <path d="m6 25 12 9a7.6 7.6 0 0 1-12-9Z" fill="white" />
          </svg>
          <h1>3D 导演台</h1>
        </div>
        {tournament && <div className={styles.tournament}>
          <TrophyOutlined />
          <Select aria-label="选择赛事" variant="borderless" showSearch={{ optionFilterProp: 'label' }}
            value={tournament.id} popupMatchSelectWidth={false} style={{ flex: 1, minWidth: 0 }}
            options={tournaments?.map(t => ({ value: t.id, label: t.name + (t.isArchived ? '（已归档）' : '') }))}
            onChange={value => {
              setChoice(value);
              const url = new URL(window.location.href);
              url.searchParams.set('tournamentId', value);
              window.history.replaceState(null, '', url);
            }} />
        </div>}
        <div className={styles.actions}>
          <button className={styles.effects} aria-pressed={effects} aria-label="赛事特效"
            title={effects ? '关闭赛事特效' : '开启赛事特效'} onClick={() => setEffects(value => !value)}>
            <ThunderboltFilled /><span>赛事特效</span>
          </button>
          <a href="/nicaiyixiahh"><ArrowLeftOutlined /> 返回后台</a>
          {typeof document !== 'undefined' && document.fullscreenEnabled &&
            <button title={expanded ? '退出全屏' : '全屏'} onClick={() => {
              const action = expanded ? document.exitFullscreen() : document.documentElement.requestFullscreen();
              void action.catch(() => {});
            }}>{expanded ? <FullscreenExitOutlined /> : <FullscreenOutlined />}</button>}
        </div>
      </header>
      {error ? <div role="alert" className={styles.center}>{error}<button onClick={() => setAttempt(n => n + 1)}>重试</button></div>
        : !token || !tournaments ? <div className={styles.center}><Spin /> 正在读取赛事</div>
        : !tournament ? <div className={styles.center}>暂无可管理的赛事</div>
        : <TournamentView immersive={screen === 'clean'} effects={effects} key={tournament.id} token={token} tournamentId={tournament.id} />}
    </main>
  </ConfigProvider>;
}

function TournamentView({ tournamentId, token, effects, immersive }: {
  tournamentId: string; token: string; effects: boolean; immersive: boolean;
}) {
  const { data, signals, online, error, loading, refresh } = useDirectorOverview(token, tournamentId);
  const [screenSettings] = useState(() => readLocalScreenSettings(tournamentId));
  const board = useMemo(() => data && directorBoard(data), [data]);
  const [selection, setSelection] = useState('');
  const [filter, setFilter] = useState<CourtState | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const panelAction = collapsed ? '展开比分栏' : '收起比分栏';
  const scene = useRef<SceneControls>(null);
  const managerUrl = management + '?tournamentId=' + encodeURIComponent(tournamentId);

  if (!board) return <div className={styles.center}>
    {error ? <><span role="alert">{error}</span><button onClick={refresh}>重试</button></> : <><Spin /> 正在读取场地</>}
  </div>;

  const { courts, outside } = board;
  const current = courts.find(c => c.venue.id === selection);
  const selected = (filter && current?.state !== filter ? courts.find(c => c.state === filter) : current)
    ?? current ?? courts.find(c => c.state === 'live') ?? courts[0];
  const index = courts.indexOf(selected);
  const choose = (i: number, locate = false) => {
    const court = courts[i];
    if (!court) return;
    setSelection(court.venue.id);
    if (filter && court.state !== filter) setFilter(null);
    if (locate) scene.current?.locate(i);
  };

  return <>
    {immersive && selected && data && (
      <div className={styles.broadcastTitle}>
        <TournamentScreenTitle name={data.tournament.name}
          fontSize={screenSettings?.titleFontSize ?? data.tournament.screenSettings?.titleFontSize} />
      </div>
    )}
    {error && <div role="alert" className={styles.warning}>同步失败，当前数据可能已过期。{error} <button onClick={refresh}>重试</button></div>}
    <div className={styles.body} data-collapsed={collapsed}>
      <section className={styles.map} data-effects={effects}>
        <div className={styles.summary}>
          <div className={styles.stats}>
            <button aria-pressed={!filter} onClick={() => setFilter(null)}>全部场地 <b>{courts.length}</b></button>
            {states.map(s => <button key={s} aria-pressed={filter === s} title={'突出显示' + courtStates[s].label + '场地'}
              disabled={filter !== s && !courts.some(c => c.state === s)}
              onClick={() => setFilter(filter === s ? null : s)}>
              <i style={{ background: courtStates[s].color }} />{courtStates[s].label}
              <b>{courts.filter(c => c.state === s).length}</b>
            </button>)}
          </div>
          <button className={styles.sync} onClick={refresh} title="刷新赛事场地" disabled={loading}>
            <i style={{ background: online && !error ? '#40e9ba' : '#ffbe62' }} />
            {error ? '同步失败' : online ? '实时同步' : '定时刷新'} <ReloadOutlined spin={loading} />
          </button>
        </div>
        {selected ? <CourtScene ref={scene} signals={effects ? signals : null} courts={courts}
          selectedId={collapsed || immersive ? null : selected.venue.id} filter={filter} onSelect={choose} />
          : <div className={styles.center}>这场赛事没有启用的场地，请到赛事配置的“场地与时间”中添加。</div>}
        {selected && <button type="button" className={styles.panelToggle} title={panelAction}
          aria-label={panelAction} aria-controls="court-details" aria-expanded={!collapsed}
          onClick={() => setCollapsed(value => !value)}>
          {collapsed ? <LeftOutlined /> : <RightOutlined />}
          {collapsed && <span>比分</span>}
        </button>}
        <div className={styles.footer}>
          <span>拖动旋转或平移　·　滚轮或双指缩放　·　双击定位</span>
          {outside > 0 && <a href={managerUrl} target="_blank" rel="noopener noreferrer">{outside} 场未分配或场地已停用 ↗</a>}
        </div>
      </section>
      {selected && <aside id="court-details" aria-label="场地比分和赛程" className={styles.panel} hidden={collapsed}>
        <div className={styles.finder}>
          <Select aria-label="搜索场地" showSearch={{ optionFilterProp: 'label' }} value={null}
            placeholder="搜索场地名称或编号" prefix={<SearchOutlined />} style={{ flex: 1, minWidth: 0 }}
            options={courts.map((c, i) => ({ value: i, label: c.venue.name + ' · ' + courtStates[c.state].label }))}
            onChange={i => choose(Number(i), true)} />
          <button title="上一片场地" disabled={index === 0} onClick={() => choose(index - 1, true)}><LeftOutlined /></button>
          <button title="下一片场地" disabled={index === courts.length - 1} onClick={() => choose(index + 1, true)}><RightOutlined /></button>
        </div>
        <div className={styles.title}>
          <h2>{selected.venue.name}</h2>
          <span className={styles.status} style={{ color: courtStates[selected.state].color }}><i />{courtStates[selected.state].label}</span>
          <button title="定位当前场地" onClick={() => scene.current?.locate(index)}><AimOutlined /></button>
        </div>
        <CourtPanel key={selected.venue.id} court={selected} signal={effects ? signals.find(s => s.venueId === selected.venue.id) : undefined} managerUrl={managerUrl} />
      </aside>}
    </div>
  </>;
}
