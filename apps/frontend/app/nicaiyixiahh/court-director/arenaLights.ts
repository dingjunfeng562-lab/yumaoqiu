import type { Arena } from '@/lib/court-director';

// 每个灯架的位置、方向与光束共用，转动镜头时只显示朝向镜头的光晕。
export function arenaLights({ width, depth, tiers, rim }: Arena) {
  const fixtures = [];
  for (let i = 0; i < 4; i++) {
    const angle = i * Math.PI / 2;
    const dx = Math.sin(angle), dz = Math.cos(angle);
    const length = i % 2 ? depth : width;
    const offset = (i % 2 ? width : depth) / 2 + rim - 0.8;
    const height = tiers * 0.51 + 3.9;
    const halfCount = Math.min(5, Math.max(1, Math.round(length / 23)));
    for (const sign of [-1, 1]) for (let j = 0; j < halfCount; j++) {
      const u = ((j + 0.5) * 0.46 / halfCount) * sign * length;
      fixtures.push({
        x: u * dz - offset * dx, z: -u * dx - offset * dz, y: height,
        angle, dx, dz, span: Math.min(5.4, length * 0.18),
      });
    }
  }
  return fixtures;
}

export function paintFloodlights(ctx: CanvasRenderingContext2D, arena: Arena) {
  const { project, view } = arena;
  if (view.pitch > 1.34) return;
  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  for (const lamp of arenaLights(arena)) {
    const facing = Math.cos(view.yaw - lamp.angle);
    if (facing < 0.14) continue;
    const start = project(lamp.x, lamp.z, lamp.y);
    if (start.k <= 0) continue;
    const spread = Math.min(225, start.k * lamp.span * 1.9);
    const length = Math.min(arena.depth, arena.width) * 0.38 + arena.rim;
    const end = project(lamp.x * 0.82 + lamp.dx * length, lamp.z * 0.82 + lamp.dz * length);
    if (end.k <= 0) continue;
    ctx.save();
    ctx.globalAlpha = Math.min(1, facing * 1.2) * Math.min(1, (1.34 - view.pitch) * 3);
    ctx.translate(start.x, start.y);
    const size = Math.hypot(end.x - start.x, end.y - start.y);
    if (size > 1 && size < 2400) {
      ctx.save();
      ctx.rotate(Math.atan2(end.y - start.y, end.x - start.x));
      // 雾中的光束沿轴向衰减，边缘用不同宽度的薄层柔化。
      const shaft = ctx.createLinearGradient(0, 0, size, 0);
      shaft.addColorStop(0, 'rgba(148,200,255,.029)');
      shaft.addColorStop(0.35, 'rgba(112,171,245,.012)');
      shaft.addColorStop(1, 'rgba(76,150,255,0)');
      ctx.fillStyle = shaft;
      for (let n = 1; n <= 10; n++) {
        const from = spread * (0.1 + n * 0.014), to = size * (0.09 + n * 0.032);
        ctx.beginPath();
        ctx.moveTo(0, -from);
        ctx.lineTo(size, -to);
        ctx.lineTo(size, to);
        ctx.lineTo(0, from);
        ctx.fill();
      }
      ctx.restore();
    }
    for (const ratio of [0.56, 0.055]) {
      ctx.save();
      ctx.scale(1, ratio);
      const g = ctx.createRadialGradient(0, 0, 0, 0, 0, spread);
      g.addColorStop(0, '#d8eeffbc');
      g.addColorStop(0.2, '#71baff58');
      g.addColorStop(0.55, '#4389ef18');
      g.addColorStop(1, '#2a61cb00');
      ctx.fillStyle = g;
      ctx.fillRect(-spread, -spread, spread * 2, spread * 2);
      ctx.restore();
    }
    ctx.restore();
  }
  ctx.restore();
}
