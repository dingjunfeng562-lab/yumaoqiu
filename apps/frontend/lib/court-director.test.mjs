import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { courtSignals, gameLeader, signalDuration, arenaLayout, directorBoard, initialView, moveView, SPAN_X, SPAN_Z } from './court-director.ts';
import { canAccessAdminPage } from './admin-permissions.ts';

const venues = Array.from({ length: 96 }, (_, i) => ({
  id: 'court-' + i, name: (i + 1) + ' 号场', isActive: true, sortOrder: i,
}));

describe('3D 导演台', () => {
  it('按配置顺序保留空场，停用和未分配的场次不增加场地数', () => {
    const retired = { id: 'old', isActive: false };
    const board = directorBoard({
      venues: [retired, ...venues.slice().reverse()],
      matches: [
        { status: 'PENDING', venue: venues[0] },
        { status: 'LIVE', venue: venues[0] },
        { status: 'LIVE', venue: venues[0] },
        { status: 'PENDING', venue: venues[1], scheduledAt: null },
        { status: 'COMPLETED', venue: venues[2] },
        { status: 'CANCELLED', venue: venues[2] },
        { status: 'LIVE', venue: retired },
        { status: 'PENDING', venue: null },
        { status: 'COMPLETED', venue: retired },
      ],
    });
    assert.deepEqual(board.courts.map(c => c.venue), venues);
    assert.equal(board.courts[0].live.length, 2);
    assert.equal(board.courts[0].pending.length, 1);
    assert.equal(board.courts[0].state, 'live');
    assert.equal(board.courts[1].state, 'pending');
    assert.equal(board.courts[2].finished.length, 2);
    assert.equal(board.courts[2].state, 'idle');
    assert.equal(board.courts[95].state, 'idle');
    assert.equal(board.outside, 2);
    assert.equal(directorBoard({ venues: [retired], matches: [] }).courts.length, 0);
  });

  it('不同场地数、视角和屏幕下，全馆可见且能反向定位每一片场地', () => {
    for (const count of [1, 2, 7, 12, 91, 96, 99, 128]) {
      for (const [w, h] of [[1030, 636], [370, 320]]) {
        for (const yaw of [initialView.yaw, 0, Math.PI * 0.7, Math.PI / 2]) {
          const view = { ...initialView, yaw, pitch: yaw === 0 ? Math.PI / 2 : initialView.pitch };
          const layout = arenaLayout(count, w, h, view);
          assert.equal(layout.positions.length, count);
          const centers = new Set();
          for (const { x, z } of layout.positions) {
            centers.add(x + ',' + z);
            const point = layout.project(x, z);
            const world = layout.unproject(point.x, point.y);
            assert.ok(Math.abs(world.x - x) + Math.abs(world.z - z) < 1e-8);
            for (const dx of [-SPAN_X / 2, SPAN_X / 2]) for (const dz of [-SPAN_Z / 2, SPAN_Z / 2]) {
              const pt = layout.project(x + dx, z + dz);
              assert.ok(pt.x >= 0 && pt.x <= w && pt.y >= 0 && pt.y <= h);
            }
          }
          assert.equal(centers.size, count);
        }
      }
    }
  });

  it('双指缩放与平移跟随触点，旋转和俯视保留焦点', () => {
    const scene = view => arenaLayout(96, 900, 600, view);
    const start = scene(initialView);
    const pos = start.positions[95];
    const point = start.project(pos.x, pos.z);
    const moved = moveView(initialView, start, point, { x: 450, y: 300 }, 2.5);
    assert.equal(moved.zoom, 2.5);
    for (const yaw of [0, Math.PI, -1.72]) for (const pitch of [0.37, 0.92, Math.PI / 2]) {
      const projected = scene({ ...moved, yaw, pitch }).project(pos.x, pos.z);
      assert.ok(Math.hypot(projected.x - 450, projected.y - 300) < 1e-6);
    }
  });

  it('收起比分栏后球场保持原来的排列，特写仍对准同一场地', () => {
    const original = arenaLayout(12, 1080, 827, initialView);
    const target = original.positions[2];
    const view = { ...initialView, targetX: target.x, targetZ: target.z, zoom: 4, yaw: 1.21 };
    const expanded = arenaLayout(12, 1480, 827, view, original.columns);
    assert.deepEqual(expanded.positions, original.positions);
    const point = expanded.project(target.x, target.z);
    assert.equal(point.x, 740);
    assert.equal(point.y, 413.5);
  });

  it('环绕整圈时 96 片场地的场牌都给底部工具栏留出空间', () => {
    for (const [width, height, gap] of [[1080, 827, 110], [390, 465, 84]]) {
      for (let i = 0; i < 72; i++) {
        const layout = arenaLayout(96, width, height, { ...initialView, yaw: i * Math.PI / 36 });
        for (const { x, z } of layout.positions) {
          assert.ok(layout.project(x, z + 7.75, 0.12).y <= height - gap);
        }
      }
    }
  });

  const match = (a, b, props = {}) => ({
    id: 'm1', venue: venues[0], status: 'LIVE',
    games: [{gameNo: 1, side1Score: a, side2Score: b}], ...props,
  });
  const snapshot = (...matches) => ({ venues, matches });
  it('开赛、追平、领先、得分和完赛分别触发且对准得分方', () => {
    const change = (before, after) => courtSignals(snapshot(before), snapshot(after), 1, [])[0];
    const start = change(match(0, 0, { status: 'PENDING' }), match(0, 0));
    assert.equal(start.kind, 'start');
    const tie = change(match(12, 13), match(13, 13));
    assert.equal(tie.kind, 'tie');
    assert.equal(tie.side, 1);
    assert.equal(gameLeader(match(13, 13)), null);
    const lead = change(match(13, 13), match(13, 14));
    assert.equal(lead.kind, 'lead');
    assert.equal(lead.side, 2);
    const gain = change(match(13, 14), match(13, 16));
    assert.equal(gain.kind, 'point');
    assert.equal(gain.points, 2);
    const end = change(match(17, 21), match(17, 21, {status: 'COMPLETED', winnerSide: 2}));
    assert.equal(end.kind, 'finish');
    assert.equal(end.side, 2);
  });

  it('首屏、回退、转场、换局、两边同时更新均不误报得分', () => {
    const before = snapshot(match(7, 9));
    assert.deepEqual(courtSignals(undefined, before, 0, []), []);
    for (const next of [match(7, 9), match(6, 9), match(8, 9, {venue: venues[1]}), match(8, 10),
      match(7, 9, {games: [{gameNo: 2, side1Score: 0, side2Score: 0}]}), match(7, 9, { status: 'CANCELLED' })]) {
      assert.deepEqual(courtSignals(before, snapshot(next), 0, []), []);
    }
  });

  it('多场连续得分互不覆盖，重复同步不重播，撤分立刻停掉该场特效', () => {
    const pair = (a, b) => snapshot(match(a, 5), match(2, b, { id: 'm2', venue: venues[1] }));
    const one = courtSignals(pair(5, 2), pair(6, 2), 100, []);
    const two = courtSignals(pair(6, 2), pair(6, 3), 200, one);
    assert.deepEqual(two.map(e => e.time), [100, 200]);
    assert.deepEqual(courtSignals(pair(6, 3), pair(6, 3), 750, two), two);
    assert.deepEqual(courtSignals(pair(6, 3), pair(5, 3), 800, two), [two[1]]);
    assert.deepEqual(courtSignals(pair(6, 3), pair(6, 3), 200 + signalDuration, two), []);
  });

  it('后台单独入口跟随对局管理权限', () => {
    const path = '/nicaiyixiahh/court-director';
    assert.ok(canAccessAdminPage('ROOT', path));
    assert.ok(canAccessAdminPage('ADMIN', path, ['MATCH_MANAGEMENT']));
    assert.equal(canAccessAdminPage('ADMIN', path, ['SCORING']), false);
    assert.equal(canAccessAdminPage('REFEREE', path, ['MATCH_MANAGEMENT']), false);
  });
});
