import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import type { View } from '@/lib/court-director';

const storageKey = 'court-director:auto-orbit';
const resumeDelay = 10_000;
const turnDuration = 180_000;

export function useOrbit(setView: Dispatch<SetStateAction<View>>) {
  const [enabled, setEnabled] = useState(() => {
    try { return localStorage.getItem(storageKey) !== 'off'; } catch { return true; }
  });
  const [paused, setPaused] = useState(false);
  const deadline = useRef(0);
  const timer = useRef<number | undefined>(undefined);

  // 触点全部离开才开始计时。滚轮、连续拖动或再次使用控件都会延后恢复。
  const pause = useCallback((holding = false) => {
    if (!enabled) return;
    window.clearTimeout(timer.current);
    setPaused(true);
    deadline.current = holding ? Infinity : performance.now() + resumeDelay;
    if (!holding) timer.current = window.setTimeout(() => setPaused(false), resumeDelay);
  }, [enabled]);

  useEffect(() => () => window.clearTimeout(timer.current), []);
  useEffect(() => {
    if (!enabled || paused) return;
    let frame: number;
    let past = performance.now();
    const advance = (now: number) => {
      frame = requestAnimationFrame(advance);
      if (now - past < 1000 / 30 || now < deadline.current) return;
      // 切换标签页回来时不补转离开期间的角度。
      const angle = Math.min(100, now - past) * 2 * Math.PI / turnDuration;
      past = now;
      setView(view => ({ ...view, yaw: (view.yaw - angle) % (2 * Math.PI) }));
    };
    frame = requestAnimationFrame(advance);
    return () => cancelAnimationFrame(frame);
  }, [enabled, paused, setView]);

  function toggle() {
    window.clearTimeout(timer.current);
    deadline.current = 0;
    setPaused(false);
    setEnabled(!enabled);
    try { localStorage.setItem(storageKey, enabled ? 'off' : 'on'); } catch { /* 隐私模式下仅在本页生效 */ }
  }
  return { enabled, paused, pause, toggle };
}
