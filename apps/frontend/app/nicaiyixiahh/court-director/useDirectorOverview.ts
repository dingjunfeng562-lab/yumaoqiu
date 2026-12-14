import { useEffect, useRef, useState } from 'react';
import { io } from 'socket.io-client';
import { apiFetch } from '@/lib/api';
import { compareMatches } from '@/lib/match-management';
import { courtSignals, type CourtSignal, type DirectorMatch, type DirectorOverview } from '@/lib/court-director';

const api = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000/api';
type ScorePush = Pick<DirectorMatch, 'id' | 'games' | 'status' | 'referee' | 'winnerSide'> & {
  venue: { id: string } | null;
  event?: { tournament?: { id: string } };
  tournamentId?: string;
};

export function useDirectorOverview(token: string, tournamentId: string) {
  const [{ data, signals }, setSnapshot] = useState<{ data?: DirectorOverview; signals: CourtSignal[] }>({ signals: [] });
  const [error, setError] = useState('');
  const [online, setOnline] = useState(false);
  const [loading, setLoading] = useState(true);
  const refresh = useRef<() => void>(() => {});

  useEffect(() => {
    let current: DirectorOverview | undefined;
    let pending = false, queued = false, disposed = false;
    const controller = new AbortController();
    let timer: number | undefined;
    const pushes = new Map<string, ScorePush>();

    function publish(next: DirectorOverview) {
      const time = performance.now();
      setSnapshot(prev => ({ data: next, signals: courtSignals(prev.data, next, time, prev.signals) }));
      current = next;
    }

    function merge(match: DirectorMatch, push?: ScorePush) {
      if (!push || match.status !== 'LIVE' || push.status !== 'LIVE') return match;
      return {
        ...match, games: push.games, winnerSide: push.winnerSide, referee: push.referee,
        scoreText: push.games.map(g => g.side1Score + ':' + g.side2Score).join(' / '),
      };
    }

    async function reload() {
      if (pending) { queued = true; return; }
      pending = true;
      setLoading(true);
      try {
        const result = await apiFetch<DirectorOverview>(
          '/match-management/tournaments/' + encodeURIComponent(tournamentId) + '/overview',
          { token, cache: 'no-store', signal: controller.signal },
        );
        if (disposed) return;
        // 拉取期间收到的新比分优先，避免慢请求把画面回退一分。
        publish({
          tournament: result.tournament,
          venues: result.venues,
          matches: result.matches.map(m => merge(m, pushes.get(m.id))).sort(compareMatches),
        });
        setError('');
      } catch (e) {
        if (!disposed) setError(e instanceof Error ? e.message : '读取场地失败');
      } finally {
        pushes.clear();
        pending = false;
        if (!disposed) {
          setLoading(false);
          if (queued) { queued = false; queue(); }
        }
      }
    }
    function queue() {
      if (timer !== undefined) return;
      timer = window.setTimeout(() => { timer = undefined; void reload(); }, 500);
    }
    refresh.current = reload;
    const socket = io(api.replace(/\/api\/?$/, '') + '/scores', {
      transports: ['polling', 'websocket'], withCredentials: true,
    });
    socket.on('connect', () => { setOnline(true); if (current) queue(); });
    socket.on('disconnect', () => setOnline(false));
    socket.on('connect_error', () => setOnline(false));
    socket.on('bracket:update', payload => {
      if (payload?.tournamentId === tournamentId) queue();
    });
    socket.on('scoreboard:update', (push: ScorePush) => {
      if ((push?.tournamentId ?? push?.event?.tournament?.id) !== tournamentId) return;
      // 高频计分只更新对应场次，开赛、结束、改场地等结构变化再刷新整场赛事。
      if (push.status !== 'LIVE' || !Array.isArray(push.games)) { queue(); return; }
      if (pending) pushes.set(push.id, push);
      const match = current?.matches.find(m => m.id === push.id);
      if (!current || match?.status !== 'LIVE' || match.venue?.id !== push.venue?.id) { queue(); return; }
      publish({ ...current, matches: current.matches.map(m => m === match ? merge(m, push) : m) });
    });
    // 场地配置不一定有推送，切回窗口和定时同步都重新读取。
    const poll = window.setInterval(() => {
      if (!document.hidden && !pending) queue();
    }, 15000);
    window.addEventListener('focus', queue);
    void reload();
    return () => {
      disposed = true;
      controller.abort();
      socket.removeAllListeners();
      socket.disconnect();
      window.clearInterval(poll);
      window.clearTimeout(timer);
      window.removeEventListener('focus', queue);
    };
  }, [token, tournamentId]);

  return { data, signals, online, loading, error, refresh: () => refresh.current() };
}
