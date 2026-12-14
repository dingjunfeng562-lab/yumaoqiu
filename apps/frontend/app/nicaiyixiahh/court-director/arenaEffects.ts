import { gameLeader, signalDuration, type Arena, type CourtSignal, type CourtState, type DirectorCourt } from '@/lib/court-director';

type Ctx = CanvasRenderingContext2D;
type Point = ReturnType<Arena['project']>;
const colors = { 1: '#ff5747', 2: '#26caff' };
const clamp = (t: number) => Math.max(0, Math.min(1, t));

function path(ctx: Ctx, pts: Point[]) {
  ctx.beginPath();
  for (const pt of pts) {
    if (pt.k <= 0 || pt.k > 1000) return false;
    ctx.lineTo(pt.x, pt.y);
  }
  return true;
}

function glow(ctx: Ctx, p: Point, radius: number, color: string) {
  const g = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, radius);
  g.addColorStop(0, '#ffffff');
  g.addColorStop(0.14, color);
  g.addColorStop(0.42, color + '59');
  g.addColorStop(1, color + '00');
  ctx.fillStyle = g;
  ctx.fillRect(p.x - radius, p.y - radius, radius * 2, radius * 2);
}

// 得分光弧从该方半场升起，指向同一侧看台的灯带。轨迹只表达记分事件。
function arc(ctx: Ctx, arena: Arena, x: number, z: number, color: string, t: number) {
  const { width, depth, rim, tiers, project } = arena;
  const endX = (x < 0 ? -1 : 1) * (width / 2 + rim - 1.3);
  const endZ = (z < 0 ? -1 : 1) * depth * 0.23;
  const height = 6 + Math.hypot(endX - x, endZ - z) * 0.23;
  const sample = (v: number) => project(x + (endX - x) * v, z + (endZ - z) * v,
    0.35 + (tiers * 0.51 + 1) * v + 4 * height * v * (1 - v));
  const head = 1 - Math.pow(1 - clamp(t * 1.65), 1.45);
  const from = clamp((t - 0.28) * 1.52);
  const pts = Array.from({ length: 41 }, (_, i) => sample(from + (head - from) * i / 40));
  const tip = pts[40];
  if (!path(ctx, pts)) return;
  ctx.save();
  ctx.globalAlpha *= clamp((1 - t) * 3);
  const line = ctx.createLinearGradient(pts[0].x, pts[0].y, tip.x, tip.y);
  line.addColorStop(0, color + '36');
  line.addColorStop(0.32, color);
  line.addColorStop(1, '#ffffff');
  ctx.lineCap = 'round';
  ctx.lineWidth = Math.max(1.7, Math.min(3.5, arena.scale * 0.2));
  ctx.strokeStyle = line;
  ctx.shadowColor = color;
  ctx.shadowBlur = 12;
  ctx.stroke();
  ctx.shadowBlur = 4;
  ctx.stroke();
  ctx.shadowBlur = 0;
  for (let i = 4; i < 40; i += 5) glow(ctx, pts[i], i * 0.14, color);
  glow(ctx, tip, head === 1 ? 32 : 19, color);
  ctx.restore();
}

function ripple(ctx: Ctx, arena: Arena, x: number, z: number, color: string, t: number) {
  const center = arena.project(x, z, 0.24);
  const radius = Math.min(68, center.k * 3.2);
  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  glow(ctx, center, radius, color);
  for (const delay of [0, 0.18, 0.36]) {
    const p = (t - delay) * 1.6;
    if (p <= 0 || p >= 1) continue;
    const r = 0.5 + (1 - (1 - p) ** 2) * 5.1;
    const pts = Array.from({ length: 49 }, (_, i) => {
      const a = i * Math.PI / 24;
      return arena.project(x + Math.cos(a) * r, z + Math.sin(a) * r, 0.15);
    });
    if (!path(ctx, pts)) continue;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = Math.min(4, 1.8 + center.k * 0.04);
    ctx.globalAlpha *= 1 - p;
    ctx.stroke();
    ctx.lineWidth = 0.8;
    ctx.strokeStyle = '#ffffff';
    ctx.stroke();
    ctx.restore();
  }
  // 粒子在三维坐标中向外抛出，固定初相避免转动时闪动。
  for (let i = 0; i < 26; i++) {
    const p = (t * 1.3 + (i % 4) * 0.13) % 1;
    const r = p * (1 + (i % 5) * 0.6);
    const pt = arena.project(x + Math.cos(i * 2.4) * r, z + Math.sin(i * 2.4) * r,
      0.2 + (2.5 + i % 4) * p * (2 - p));
    if (pt.k > 0) glow(ctx, pt, (2.4 + i % 3) * (1 - p), color);
  }
  ctx.restore();
}

type Badge = { at: Point; text: string; color: string; t: number };
type Bounds = { x: number; y: number; w: number; h: number };

export function paintBadge(ctx: Ctx, { at: p, text, color, t }: Badge, labels: Bounds[]) {
  const size = Math.max(14, Math.min(23, p.k * 1.6));
  const bounce = 1 - 0.5 * (1 - clamp(t * 9)) ** 2 + 0.12 * Math.sin(clamp(t * 5) * Math.PI);
  ctx.save();
  ctx.font = 'italic 900 ' + size + 'px Arial, "Microsoft YaHei", sans-serif';
  const w = ctx.measureText(text).width + 19, h = size + 10;
  // 避开相邻场地的编号，场边特写时把提示抬到球员头顶。
  const x = Math.max(w / 2 + 4, Math.min(ctx.canvas.clientWidth - w / 2 - 4, p.x));
  let y = p.y - Math.max(size * 1.6, p.k * 2.1) - size * (0.45 * clamp(t * 3) + 0.3 * t);
  for (const l of labels) {
    if (Math.abs(x - l.x - l.w / 2) > (l.w + w) / 2 + 4) continue;
    if (Math.abs(y - l.y - l.h / 2) < (l.h + h) / 2 + 4) {
      y = y < l.y + l.h / 2 ? l.y - h / 2 - 4 : l.y + l.h + h / 2 + 4;
    }
  }
  y = Math.max(h / 2 + 4, y);
  ctx.globalAlpha = clamp(t * 14) * clamp((1 - t) * 4);
  ctx.translate(x, y);
  ctx.scale(bounce, bounce);
  ctx.beginPath();
  ctx.moveTo(-w / 2 + 5, -h / 2);
  ctx.lineTo(w / 2 + 3, -h / 2);
  ctx.lineTo(w / 2 - 5, h / 2);
  ctx.lineTo(-w / 2 - 3, h / 2);
  ctx.closePath();
  ctx.fillStyle = '#041020f7';
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.6;
  ctx.shadowBlur = 12;
  ctx.shadowColor = color;
  ctx.fill();
  ctx.stroke();
  ctx.shadowBlur = 0;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#fff';
  ctx.fillText(text, 0, 1);
  ctx.restore();
  return { x: x - w / 2, y: y - h / 2, w, h };
}

export function paintEffects(ctx: Ctx, arena: Arena, courts: DirectorCourt[], filter: CourtState | null,
  events: CourtSignal[], selectedId: string | null, now: number) {
  const badges = new Map<number, Badge>();
  const visible = new Map<string, number>();
  courts.forEach((court, i) => {
    if (filter && court.state !== filter) return;
    visible.set(court.venue.id, i);
    const side = gameLeader(court.live[0]);
    if (!side) return;
    const { x, z } = arena.positions[i];
    const sign = side === 1 ? -1 : 1;
    const base = z + sign * 7.12;
    const pts = [-1, 1].map(s => arena.project(x + s * 2.18, base, 0.12));
    if (!path(ctx, pts)) return;
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineWidth = Math.min(8, Math.max(2.5, pts[0].k * 0.28));
    ctx.strokeStyle = colors[side];
    ctx.shadowBlur = arena.scale > 7 ? 10 : 0;
    ctx.shadowColor = colors[side];
    ctx.stroke();
    ctx.lineWidth = 1;
    ctx.strokeStyle = '#ffffffcc';
    ctx.stroke();
    ctx.restore();
  });

  // 高密度赛事在批量刷新时限制同屏光弧，当前场地始终优先。
  const active = events.filter(e => visible.has(e.venueId) && now - e.time < signalDuration)
    .sort((a, b) => Number(a.venueId === selectedId) - Number(b.venueId === selectedId) || a.time - b.time)
    .slice(-8);
  for (const e of active) {
    const index = visible.get(e.venueId)!;
    const { x, z } = arena.positions[index];
    const t = clamp((now - e.time) / signalDuration);
    const color = e.kind === 'finish' ? '#ffc23d' : e.side ? colors[e.side] : '#42ffcf';
    const base = z + (e.side === 1 ? -3 : e.side === 2 ? 3 : 0);
    const at = arena.project(x, base, 0.3);
    if (at.k <= 0 || at.k > 1000 || at.x < -60 || at.x > ctx.canvas.clientWidth + 60
      || at.y < -60 || at.y > ctx.canvas.clientHeight + 60) continue;
    ctx.save();
    ctx.globalAlpha = clamp(t * 14) * clamp((1 - t) * 4);
    if (e.points) arc(ctx, arena, x, base, color, t);
    ripple(ctx, arena, x, base, color, t);
    ctx.restore();
    const text = e.kind === 'start' ? '开赛' : e.kind === 'finish' ? '完赛'
      : '+' + e.points + (e.kind === 'lead' ? '  领先' : e.kind === 'tie' ? '  追平' : '');
    badges.set(index, { at, text, color, t });
  }
  return badges;
}
