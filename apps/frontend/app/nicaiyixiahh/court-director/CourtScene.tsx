import { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type PointerEvent, type Ref } from 'react';
import {
  AimOutlined, BorderOuterOutlined, DragOutlined, MinusOutlined, PlusOutlined, RotateLeftOutlined, RotateRightOutlined, SyncOutlined,
  VideoCameraOutlined,
} from '@ant-design/icons';
import { arenaLayout, courtColumns, initialView, moveView, SPAN_X, SPAN_Z, signalDuration, type Arena, type CourtSignal, type CourtState, type DirectorCourt, type ScreenPoint } from '@/lib/court-director';
import { useOrbit } from './useOrbit';
import { paintArena } from './paintArena';
import { createStadium } from './stadium';
import styles from './director.module.css';

type Drag = { origin: ScreenPoint; start: Arena; moved: boolean; rotate: boolean; span: number; canSelect: boolean };

function gesture(points: Map<number, ScreenPoint>) {
  const [a, b = a] = points.values();
  return { origin: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, span: Math.hypot(a.x - b.x, a.y - b.y) };
}
export type SceneControls = { locate: (index: number) => void };

export function CourtScene({ courts, selectedId, signals, filter, onSelect, ref }: {
  courts: DirectorCourt[];
  signals: CourtSignal[] | null;
  selectedId: string | null;
  filter: CourtState | null;
  onSelect: (index: number) => void;
  ref: Ref<SceneControls>;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const model = useRef<HTMLCanvasElement>(null);
  const stadium = useRef<ReturnType<typeof createStadium>>(null);
  const labels = useRef<ReturnType<typeof paintArena>>([]);
  const drag = useRef<Drag | null>(null);
  const pointers = useRef(new Map<number, ScreenPoint>());
  const [rotate, setRotate] = useState(true);
  const [{ width, height, grid }, setSize] = useState({
    width: 1, height: 1, grid: { width: 1, height: 1, viewport: '' },
  });
  const columns = useMemo(() => courtColumns(courts.length, grid.width, grid.height), [courts.length, grid]);
  const [view, setView] = useState(initialView);
  const { enabled, paused, pause, toggle } = useOrbit(setView);
  const [hoverIndex, setHover] = useState(-1);
  const hover = selectedId === null ? -1 : hoverIndex;
  const arena = useMemo(() => arenaLayout(courts.length, width, height, view, columns), [courts.length, width, height, view, columns]);

  useEffect(() => {
    const element = canvas.current!;
    stadium.current = createStadium(model.current!);
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      if (width && height) {
        // 收放比分栏只改变画布尺寸，保持场地行列和已经选好的镜头。
        const viewport = window.innerWidth + 'x' + window.innerHeight;
        setSize(prev => ({
          width, height,
          grid: prev.grid.viewport === viewport || (document.fullscreenElement && prev.grid.width > 1)
            ? prev.grid : { width, height, viewport },
        }));
      }
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
      stadium.current?.dispose();
      stadium.current = null;
    };
  }, []);

  // 同一帧绘制模型与场牌，环绕和拖动时两层不会错位。
  useLayoutEffect(() => {
    if (width <= 1) return;
    stadium.current?.render(arena, courts, selectedId, filter);
    const el = canvas.current!;
    const ctx = el.getContext('2d');
    if (!ctx) return;
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    if (el.width !== Math.round(width * ratio)) el.width = Math.round(width * ratio);
    if (el.height !== Math.round(height * ratio)) el.height = Math.round(height * ratio);
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    let frame = 0;
    const draw = () => {
      const now = performance.now();
      ctx.clearRect(0, 0, width, height);
      labels.current = paintArena(ctx, arena, courts, selectedId, hover, filter, !stadium.current, signals, now);
      // 环绕时镜头已经驱动绘制，停下时只在有新事件的几秒内更新叠加层。
      if ((!enabled || paused) && signals?.some(event => now - event.time < signalDuration)) {
        frame = requestAnimationFrame(draw);
      }
    };
    draw();
    return () => cancelAnimationFrame(frame);
  }, [width, height, courts, selectedId, hover, arena, filter, signals, enabled, paused]);

  function zoomBy(factor: number) {
    const pt = { x: width / 2, y: height / 2 };
    setView(moveView(view, arena, pt, pt, factor));
  }
  useEffect(() => {
    const el = canvas.current!;
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      pause(pointers.current.size > 0);
      const pt = { x: e.offsetX, y: e.offsetY };
      const factor = Math.exp(-Math.max(-0.4, Math.min(0.4, e.deltaY * (e.deltaMode ? 0.05 : 0.0018))));
      setView(prev => moveView(prev, arenaLayout(courts.length, width, height, prev, columns), pt, pt, factor));
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  }, [courts.length, width, height, columns, pause]);

  function locate(index: number) {
    const center = arena.positions[index];
    if (!center) return;
    pause();
    const zoom = Math.min(12, Math.max(1, Math.min(height / 23, width / 21) / arena.scale * view.zoom));
    setView({ ...view, zoom, targetX: center.x, targetZ: center.z });
  }
  function courtside() {
    // 比分栏收起后，场边镜头围绕当前画面中心，不指定比赛场次。
    const { x, z } = selectedId === null ? { x: view.targetX, z: view.targetZ }
      : arena.positions[courts.findIndex(c => c.venue.id === selectedId)];
    const yaw = Math.max(-0.73, Math.min(0.73, Math.atan2(x, arena.depth / 2 + arena.rim + z)));
    const next = { ...initialView, yaw, pitch: 0.34, targetX: x, targetZ: z };
    const fit = arenaLayout(courts.length, width, height, next, columns);
    const zoom = Math.min(12, Math.max(1, Math.min(height / 14, width / 19) / fit.scale));
    setView({ ...next, zoom });
  }
  useImperativeHandle(ref, () => ({ locate }));

  function hit(px: number, py: number) {
    const label = labels.current.find(l => px >= l.x && px <= l.x + l.w && py >= l.y && py <= l.y + l.h);
    if (label) return label.index;
    const { x, z } = arena.unproject(px, py);
    return arena.positions.findIndex(pt => Math.abs(pt.x - x) <= SPAN_X * 0.46 && Math.abs(pt.z - z) <= SPAN_Z * 0.46);
  }
  function start(e: PointerEvent<HTMLCanvasElement>) {
    const points = pointers.current;
    if (points.size >= 2) return;
    pause(true);
    e.currentTarget.setPointerCapture(e.pointerId);
    points.set(e.pointerId, { x: e.nativeEvent.offsetX, y: e.nativeEvent.offsetY });
    drag.current = { ...gesture(points), start: arena, moved: points.size > 1, canSelect: selectedId !== null,
      rotate: points.size === 1 && (rotate !== (e.button === 2 || e.shiftKey)) };
  }
  function move(e: PointerEvent<HTMLCanvasElement>) {
    const d = drag.current;
    if (!d) {
      setHover(selectedId === null ? -1 : hit(e.nativeEvent.offsetX, e.nativeEvent.offsetY));
      return;
    }
    const points = pointers.current;
    if (!points.has(e.pointerId)) return;
    points.set(e.pointerId, { x: e.nativeEvent.offsetX, y: e.nativeEvent.offsetY });
    const { origin, span } = gesture(points);
    const dx = origin.x - d.origin.x, dy = origin.y - d.origin.y;
    if (!d.moved && Math.hypot(dx, dy) < 4) return;
    d.moved = true;
    setHover(-1);
    const v = d.start.view;
    setView(d.rotate
      ? { ...v, yaw: v.yaw - dx * 0.009, pitch: Math.max(0.32, Math.min(Math.PI / 2, v.pitch + dy * 0.006)) }
      : moveView(v, d.start, d.origin, origin, d.span > 0 ? span / d.span : 1));
  }
  function end(e: PointerEvent<HTMLCanvasElement>) {
    const points = pointers.current;
    if (!points.delete(e.pointerId)) return;
    if (!points.size) pause();
    if (e.type === 'pointerup' && e.button === 0 && selectedId !== null && drag.current?.canSelect && !drag.current.moved) {
      const i = hit(e.nativeEvent.offsetX, e.nativeEvent.offsetY);
      if (i >= 0) onSelect(i);
    }
    drag.current = points.size ? { ...gesture(points), start: arena, moved: true, rotate: false, canSelect: false } : null;
  }

  const overhead = view.pitch === Math.PI / 2;
  return <div className={styles.scene}>
    <canvas ref={model} aria-hidden="true" />
    <canvas ref={canvas} aria-label="三维球馆，可用场地选择器定位各场地" style={{ cursor: hover >= 0 ? 'pointer' : 'grab' }}
      onPointerDown={start} onPointerMove={move} onPointerUp={end} onPointerCancel={end} onLostPointerCapture={end}
      onPointerLeave={() => setHover(-1)}
      onContextMenu={e => e.preventDefault()}
      onDoubleClick={e => locate(hit(e.nativeEvent.offsetX, e.nativeEvent.offsetY))}
    />
    <button className={styles.orbit} onClick={toggle} aria-pressed={enabled} aria-label="自动环绕"
      title={enabled ? paused ? '操作结束 10 秒后继续，点击关闭自动环绕' : '关闭自动环绕' : '开启自动环绕'}>
      自动环绕
      {paused && <span>已暂停</span>}
      <i aria-hidden="true" />
    </button>
    <div className={styles.toolbar} onClickCapture={() => pause(pointers.current.size > 0)}>
      <div className={styles.group}>
        <button onClick={() => setView(initialView)} title="重置视角"><AimOutlined /> 全馆</button>
        <button onClick={courtside}><VideoCameraOutlined /> 场边</button>
        <button aria-pressed={overhead} onClick={() => setView(overhead ? initialView : { ...initialView, yaw: 0, pitch: Math.PI / 2 })}><BorderOuterOutlined /> 俯视</button>
      </div>
      <div className={styles.group}>
        <button aria-label="旋转" aria-pressed={rotate} onClick={() => setRotate(true)}><SyncOutlined /> 旋转</button>
        <button aria-label="平移" aria-pressed={!rotate} onClick={() => setRotate(false)}><DragOutlined /> 平移</button>
      </div>
      <div className={styles.group}>
        <button title="向左旋转" onClick={() => setView({ ...view, yaw: view.yaw - Math.PI / 8 })}><RotateLeftOutlined /></button>
        <button title="向右旋转" onClick={() => setView({ ...view, yaw: view.yaw + Math.PI / 8 })}><RotateRightOutlined /></button>
      </div>
      <div className={styles.group}>
        <button title="缩小" onClick={() => zoomBy(0.8)}><MinusOutlined /></button>
        <span>{Math.round(view.zoom * 100)}%</span>
        <button title="放大" onClick={() => zoomBy(1.25)}><PlusOutlined /></button>
      </div>
    </div>
  </div>;
}
