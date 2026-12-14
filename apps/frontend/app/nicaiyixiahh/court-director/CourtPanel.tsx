import { useEffect, useRef } from 'react';
import { ArrowUpOutlined, ClockCircleOutlined, UserOutlined } from '@ant-design/icons';
import { sidePlayerNames } from '@/lib/match-management';
import { timeText, scoreText } from '@/components/admin/match-management/display';
import { directorSideName as nameOf, type CourtSignal, type DirectorCourt, type DirectorMatch } from '@/lib/court-director';
import styles from './director.module.css';

function project(match: DirectorMatch) {
  return [match.teamMatchId ? '团体赛' : '', match.itemTypeLabel ?? match.eventTypeLabel, match.stageLabel].filter(Boolean).join(' · ');
}

function FeatureMatch({ match, href, signal }: { match: DirectorMatch; href: string; signal?: CourtSignal }) {
  const scored = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!signal?.points || !scored.current) return;
    const elapsed = performance.now() - signal.time;
    if (elapsed > 800) return;
    const animation = scored.current.animate([
      { transform: 'translateY(7px) scale(.88)' },
      { transform: 'translateY(-3px) scale(1.17)', color: '#fff',
        textShadow: '0 0 22px ' + (signal.side === 1 ? '#ff5747' : '#26caff'), offset: 0.34 },
      { transform: 'none' },
    ], { duration: 800, easing: 'ease-out' });
    animation.currentTime = elapsed;
    return () => animation.cancel();
  }, [signal]);
  const live = match.status === 'LIVE';
  const game = match.games.at(-1);
  return <article className={styles.feature}>
    <div className={styles.caption}>
      <strong>{live ? project(match) : '下一场 · ' + project(match)}</strong>
      <span>{match.code || '第' + match.matchNo + '场'}</span>
    </div>
    <div className={styles.scoreboard}>
      {live && <div className={styles.gameNo}>
        {match.winnerSide ? '待确认结束' : game ? '第 ' + game.gameNo + ' 局' : '等待记分'}
      </div>}
      <div className={styles.score}>
        {([1, 2] as const).map(side => {
          const name = nameOf(match, side);
          const player = sidePlayerNames(side === 1 ? match.side1 : match.side2);
          const point = side === 1 ? game?.side1Score : game?.side2Score;
          const ahead = game && point === Math.max(game.side1Score, game.side2Score) && game.side1Score !== game.side2Score;
          return <div key={side} className={styles.side}>
            {live && <b ref={signal?.side === side ? scored : null} className={ahead ? styles.ahead : undefined}>{point ?? '–'}</b>}
            <div><i />{name}</div>
            {player && player !== name && <small>{player}</small>}
          </div>;
        })}
        <em aria-hidden>{live ? '∶' : 'VS'}</em>
      </div>
      {live && match.games.length > 1 && <div className={styles.games}>
        {match.games.slice(0, -1).map(g => <span key={g.gameNo}>第 {g.gameNo} 局 <b>{g.side1Score} : {g.side2Score}</b></span>)}
      </div>}
    </div>
    <div className={styles.meta}>
      <span><ClockCircleOutlined /> {timeText(match.scheduledAt)}</span>
      <span><UserOutlined /> {match.referee?.username ?? '未分配裁判'}</span>
    </div>
    <a className={styles.primary} href={href} target="_blank" rel="noopener noreferrer">管理本场 <ArrowUpOutlined rotate={45} /></a>
  </article>;
}

export function CourtPanel({ court, managerUrl, signal }: { court: DirectorCourt; managerUrl: string; signal?: CourtSignal }) {
  const link = (m: DirectorMatch) => managerUrl + '&matchId=' + encodeURIComponent(m.id);
  const featured = court.live.length ? court.live : court.pending.slice(0, 1);
  const upcoming = court.live.length ? court.pending : court.pending.slice(1);
  const row = (match: DirectorMatch) => {
    const pending = match.status === 'PENDING';
    return <a key={match.id} className={styles.row} href={link(match)} target="_blank" rel="noopener noreferrer">
      <strong>{pending && match.scheduledAt ?
        <><span>{timeText(match.scheduledAt, false)}</span><small>{timeText(match.scheduledAt).split(' ')[0]}</small></>
        : pending ? '待排时间' : match.status === 'CANCELLED' ? '已取消' : scoreText(match)}</strong>
      <div>
        <p>{nameOf(match, 1)} <em>VS</em> {nameOf(match, 2)}</p>
        <small>{match.code || '第' + match.matchNo + '场'} · {project(match)}</small>
      </div>
      <ArrowUpOutlined rotate={45} />
    </a>;
  };
  return <div className={styles.matches}>
    {court.live.length > 1 && <div className={styles.warning}>同一场地有 {court.live.length} 场正在进行，请核对。</div>}
    {featured.map(match => <FeatureMatch key={match.id} match={match} signal={signal?.matchId === match.id ? signal : undefined} href={link(match)} />)}
    {!featured.length && <p className={styles.empty}>这片场地当前空闲，暂无后续安排。</p>}
    {!!upcoming.length && <>
      <h3>接下来 <span>{upcoming.length}</span></h3>
      {upcoming.map(row)}
    </>}
    {!!court.finished.length && <details>
      <summary>已结束及取消 · {court.finished.length} 场</summary>
      {court.finished.slice().reverse().map(row)}
    </details>}
  </div>;
}
