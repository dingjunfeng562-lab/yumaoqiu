import { paintBadge, paintEffects } from './arenaEffects';
import { paintFloodlights } from './arenaLights';
import { courtStates, type Arena, type CourtState, type CourtSignal, type DirectorCourt } from '@/lib/court-director';

type Label = { index: number; x: number; y: number; w: number; h: number };

// 三维场景上方单独绘制正向场牌。无法建立 WebGL 上下文时保留可操作的场地图。
export function paintArena(
  ctx: CanvasRenderingContext2D, arena: Arena, courts: DirectorCourt[],
  selectedId: string | null, hovered: number, filter: CourtState | null, fallback: boolean,
  signals: CourtSignal[] | null, now: number,
) {
  const labels: Label[] = [];
  const { project, positions } = arena;
  const width = ctx.canvas.clientWidth, height = ctx.canvas.clientHeight;
  const order = positions.map(({ x, z }, index) => ({ x, z, index, at: project(x, z + 7.75, 0.12) }));
  if (fallback) {
    for (const { x, z, index } of order) {
      const court = courts[index];
      function outline(dx: number, dz: number) {
        const pt = project(x - dx, z - dz);
        ctx.beginPath();
        ctx.moveTo(pt.x, pt.y);
        for (const [sx, sz] of [[1, -1], [1, 1], [-1, 1]]) {
          const next = project(x + dx * sx, z + dz * sz);
          ctx.lineTo(next.x, next.y);
        }
        ctx.closePath();
      }
      outline(3.65, 7.35);
      ctx.fillStyle = court.state === 'live' ? '#10866a' : '#2c4766';
      ctx.fill();
      ctx.strokeStyle = court.venue.id === selectedId ? '#fff' : courtStates[court.state].color;
      ctx.lineWidth = court.venue.id === selectedId ? 3 : 1;
      ctx.stroke();
      ctx.strokeStyle = '#cdf5ff';
      ctx.lineWidth = 0.8;
      for (const d of [6.7, 1.98, 0]) { outline(3.05, d); ctx.stroke(); }
    }
  }
  if (!fallback) paintFloodlights(ctx, arena);
  const badges = signals && paintEffects(ctx, arena, courts, filter, signals, selectedId, now);
  const compact = arena.scale < 8.8;
  const priority = (i: number) => courts[i].venue.id === selectedId ? 3 : badges?.has(i) ? 2 : i === hovered ? 1 : 0;
  order.sort((a, b) => priority(b.index) - priority(a.index));
  for (const { index, at } of order) {
    const k = at.k;
    if (k <= 0 || at.x < 0 || at.x > width || at.y < 0 || at.y > height) continue;
    const court = courts[index], active = selectedId === court.venue.id;
    const size = Math.min(15, Math.max(10, k * 1.14));
    const badge = compact ? badges?.get(index) : undefined;
    const h = size + (compact ? 4 : 9);
    const max = Math.max(badge ? 65 : compact ? 13 : 53, k * 8 - (compact ? 7 : 19));
    let name = court.venue.name;
    const number = /^(\d+)\s*号场(?:地)?$/.exec(name)?.[1];
    if (number && arena.scale < 16) name = compact ? number : number.padStart(2, '0');
    ctx.font = 'bold ' + size + 'px Arial, "Microsoft YaHei", sans-serif';
    const game = court.live[0]?.games.at(-1);
    const score = game && !compact ? '  ' + game.side1Score + ':' + game.side2Score : '';
    if (ctx.measureText(name + score).width <= max) name += score;
    else if (number && score && ctx.measureText(number + score).width <= max) name = number + score;
    while (name.length > 2 && ctx.measureText(name).width > max) name = name.slice(0, -2) + '…';
    // 全馆场地密集时直接将得分和场号合并，避免盖住另一片场地。
    if (badge) name = name.slice(0, 4) + '  ' + badge.text.split(' ')[0];
    const w = Math.min(max, ctx.measureText(name).width) + (compact ? 7 : 19);
    const left = at.x - w / 2, top = at.y - h / 2;
    if (labels.some(l => left < l.x + l.w + 1 && left + w + 1 > l.x && top < l.y + l.h + 1 && top + h + 1 > l.y)) continue;
    labels.push({ index, x: left, y: top, w, h });
    ctx.save();
    if (filter && filter !== court.state && hovered !== index) ctx.globalAlpha = 0.35;
    if (badge) ctx.translate(0, -3 * Math.sin(Math.min(badge.t * 4, 1) * Math.PI));
    ctx.beginPath();
    ctx.roundRect(left, top, w, h, 4);
    ctx.fillStyle = active ? '#d1ff52' : '#060c16f7';
    ctx.shadowColor = badge?.color ?? (active ? '#c5ff4180' : '#000a');
    ctx.shadowBlur = badge ? 8 : compact ? 0 : 6;
    ctx.shadowOffsetY = 2;
    ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.lineWidth = badge || hovered === index ? 2 : 1;
    ctx.strokeStyle = badge ? badge.color : active || hovered === index ? '#fff' : compact ? courtStates[court.state].color : '#7999bd66';
    ctx.stroke();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = active ? '#061a30' : '#f4f9ff';
    ctx.fillText(name, at.x + (compact ? 0 : 4), at.y + 0.7, max);
    if (!compact) {
      ctx.beginPath();
      ctx.arc(left + 8, at.y, 3, 0, Math.PI * 2);
      ctx.fillStyle = active ? '#132318' : courtStates[court.state].color;
      ctx.fill();
    }
    ctx.restore();
  }
  if (badges && !compact) {
    for (const [index, badge] of badges) labels.unshift({ index, ...paintBadge(ctx, badge, labels) });
  }
  return labels;
}
