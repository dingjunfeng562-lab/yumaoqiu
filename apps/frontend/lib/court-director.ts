import type { MMMatch, MMVenue } from './match-management';

export type DirectorMatch = MMMatch & {
  games: { gameNo: number; side1Score: number; side2Score: number }[];
};

export type DirectorOverview = {
  tournament: { name: string; screenSettings?: { titleFontSize: number } | null };
  venues: MMVenue[];
  matches: DirectorMatch[];
};

type Side = 1 | 2;
export type CourtSignal = {
  matchId: string;
  venueId: string;
  time: number;
  kind: 'start' | 'point' | 'lead' | 'tie' | 'finish';
  side: Side | null;
  points: number;
};

export const signalDuration = 3000;

export function gameLeader(match?: DirectorMatch): Side | null {
  const game = match?.games.at(-1);
  if (!game || game.side1Score === game.side2Score) return null;
  return game.side1Score > game.side2Score ? 1 : 2;
}

// 只比较同一场地的同一场比赛。首次载入、调场、撤销及两边同时变分不推测得分方。
export function courtSignals(previous: DirectorOverview | undefined, next: DirectorOverview, now: number, active: CourtSignal[]) {
  if (!previous) return [];
  const before = new Map(previous.matches.map(m => [m.id, m]));
  const signals = new Map(active.filter(s => now - s.time < signalDuration).map(s => [s.venueId, s]));
  for (const match of next.matches) {
    const old = before.get(match.id);
    if (!old || old === match) continue;
    const venueId = match.venue?.id;
    if (!venueId || old.venue?.id !== venueId) {
      if (old.venue && signals.get(old.venue.id)?.matchId === match.id) signals.delete(old.venue.id);
      continue;
    }
    const send = (kind: CourtSignal['kind'], side: Side | null = null, points = 0) =>
      signals.set(venueId, { venueId, matchId: match.id, time: now, kind, side, points });
    if (old.status !== match.status) {
      if (old.status === 'PENDING' && match.status === 'LIVE') send('start');
      else if (old.status === 'LIVE' && match.status === 'COMPLETED') {
        send('finish', match.winnerSide === 1 || match.winnerSide === 2 ? match.winnerSide : null);
      } else if (signals.get(venueId)?.matchId === match.id) signals.delete(venueId);
      continue;
    }
    if (match.status !== 'LIVE') continue;
    const game = match.games.at(-1), prev = old.games.at(-1);
    if (game?.gameNo !== prev?.gameNo && prev) {
      if (signals.get(venueId)?.matchId === match.id) signals.delete(venueId);
      continue;
    }
    if (!game) continue;
    const a = game.side1Score - (prev?.side1Score ?? 0);
    const b = game.side2Score - (prev?.side2Score ?? 0);
    if (!a && !b) continue;
    if (a < 0 || b < 0 || (a && b)) {
      if (signals.get(venueId)?.matchId === match.id) signals.delete(venueId);
      continue;
    }
    const side = a ? 1 : 2;
    const leader = gameLeader(match);
    send(!leader ? 'tie' : leader === side && gameLeader(old) !== side ? 'lead' : 'point', side, a + b);
  }
  return Array.from(signals.values());
}

export function directorSideName(match: DirectorMatch, side: 1 | 2) {
  const value = side === 1 ? match.side1 : match.side2;
  return (side === 1 ? match.team1Name : match.team2Name) || value?.teamName?.trim() || value?.name || '待定';
}

export const courtStates = {
  live: { label: '进行中', color: '#57ecc0' },
  pending: { label: '待开赛', color: '#ffbd62' },
  idle: { label: '空闲', color: '#94aed4' },
};

export type CourtState = keyof typeof courtStates;
export type DirectorCourt = {
  venue: MMVenue;
  state: CourtState;
  live: DirectorMatch[];
  pending: DirectorMatch[];
  finished: DirectorMatch[];
};

// 场地以赛事设置为准。已删除但留有比赛记录的场地在后台会被标记为停用。
export function directorBoard({ venues, matches }: DirectorOverview) {
  const courts: DirectorCourt[] = venues.filter(v => v.isActive)
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .map(venue => ({ venue, state: 'idle', live: [], pending: [], finished: [] }));
  const byId = new Map(courts.map(court => [court.venue.id, court]));
  let outside = 0;
  for (const match of matches) {
    const court = match.venue && byId.get(match.venue.id);
    if (!court) {
      if (match.status === 'LIVE' || match.status === 'PENDING') outside++;
      continue;
    }
    if (match.status === 'LIVE') court.live.push(match);
    else if (match.status === 'PENDING') court.pending.push(match);
    else court.finished.push(match);
  }
  for (const court of courts) {
    court.state = court.live.length ? 'live' : court.pending.length ? 'pending' : 'idle';
  }
  return { courts, outside };
}

// 场馆在 XZ 平面上，Y 向上。场地排列与相机旋转、缩放无关。
export const SPAN_X = 9.4;
export const SPAN_Z = 18.6;
export const initialView = { yaw: -0.16, pitch: 0.71, zoom: 1, targetX: 0, targetZ: 0 };
export const fieldOfView = 29;
export type View = typeof initialView;

function footprint(columns: number, rows: number, { yaw, pitch }: View) {
  const width = columns * SPAN_X + 4;
  const depth = rows * SPAN_Z + 3;
  const c = Math.abs(Math.cos(yaw)), s = Math.abs(Math.sin(yaw));
  return { width, depth, w: c * width + s * depth, h: (s * width + c * depth) * Math.sin(pitch) + 3 };
}

export function courtColumns(count: number, width: number, height: number) {
  let columns = 1, best = 0;
  // 兼顾可见面积和末排空位。切换俯视时保留原有的场地顺序和行列。
  for (let n = 1; n <= count; n++) {
    const rows = Math.ceil(count / n);
    const { w, h } = footprint(n, rows, initialView);
    const score = Math.min(width / w, height / h) * Math.sqrt(count / (rows * n));
    if (score > best) { columns = n; best = score; }
  }
  return columns;
}

export function arenaLayout(count: number, width: number, height: number, view: View, columns = courtColumns(count, width, height)) {
  const rows = Math.ceil(count / columns);
  const size = footprint(columns, rows, view);
  const tiers = Math.min(12, 7 + Math.floor(Math.sqrt(count) / 2));
  const rim = 3 + tiers * 0.92;
  const focal = height / (2 * Math.tan(fieldOfView * Math.PI / 360));
  const c = Math.cos(view.yaw), s = Math.sin(view.yaw);
  const tilt = Math.sin(view.pitch), rise = Math.cos(view.pitch);
  // 给比赛区和前排看台留出空间，远端看台延伸至画面边缘。
  let distance = 0;
  const a = size.width / 2 + 3, b = size.depth / 2 + 3;
  for (const x of [-a, a]) for (const z of [-b, b]) for (const y of [-1.2, tiers * 0.51 + 2.2]) {
    const along = x * s + z * c;
    const extent = Math.max(Math.abs(x * c - z * s) / width, Math.abs(along * tilt - y * rise) / height);
    distance = Math.max(distance, along * rise + y * tilt + 2.08 * extent * focal);
  }
  // 保留上方的筛选条和下方的镜头操作区，尤其是九十多片场地的最后一排。
  const bottom = Math.min(height * 0.22, width > 560 ? 110 : 84);
  const front = (size.width / 2 - 3) * Math.abs(s) + (size.depth / 2 - 2.5) * Math.abs(c);
  distance = Math.max(distance, front * (rise + tilt * focal / (height / 2 - bottom)));
  distance /= view.zoom;
  const scale = focal / distance;
  const project = (x: number, z: number, y = 0) => {
    const dx = x - view.targetX, dz = z - view.targetZ;
    const along = dx * s + dz * c;
    const k = focal / (distance - along * rise - y * tilt);
    return { x: width / 2 + (dx * c - dz * s) * k, y: height / 2 + (along * tilt - y * rise) * k, k };
  };
  // 透视相机发出的射线与球馆地板求交，供拾取场地、平移和双指缩放使用。
  const unproject = (px: number, py: number) => {
    const slope = (py - height / 2) / focal;
    const dz = slope * distance / (tilt + slope * rise);
    const dx = (px - width / 2) * (distance - dz * rise) / focal;
    return { x: view.targetX + dx * c + dz * s, z: view.targetZ + dz * c - dx * s };
  };
  const positions = Array.from({ length: count }, (_, i) => ({
    x: (i % columns - (columns - 1) / 2) * SPAN_X,
    z: (Math.floor(i / columns) - (rows - 1) / 2) * SPAN_Z,
  }));
  return { ...size, scale, project, unproject, positions, columns, rows, tiers, rim, view, distance };
}

export type Arena = ReturnType<typeof arenaLayout>;

export type ScreenPoint = { x: number; y: number };

// 让原来在 from 下的地面点随手指移动到 to，双指缩放时使用两指中点。
export function moveView(view: View, arena: Arena, from: ScreenPoint, to: ScreenPoint, factor = 1): View {
  const zoom = Math.max(0.6, Math.min(12, view.zoom * factor));
  const start = arena.unproject(from.x, from.y);
  const end = arena.unproject(to.x, to.y);
  return {
    ...view, zoom,
    targetX: start.x - (end.x - view.targetX) * view.zoom / zoom,
    targetZ: start.z - (end.z - view.targetZ) * view.zoom / zoom,
  };
}
