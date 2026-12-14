'use client';

import { useEffect, useRef } from 'react';
import Image from 'next/image';
import styles from './TournamentScreen.module.css';

export function TournamentScreenTitle({ name, fontSize }: { name: string; fontSize?: number }) {
  const titleViewportRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    const viewport = titleViewportRef.current;
    const title = titleRef.current;
    if (!viewport || !title) return;
    let frame = 0;
    const fit = () => {
      const scale = Math.min(1, viewport.clientWidth / Math.max(1, title.scrollWidth), viewport.clientHeight / Math.max(1, title.offsetHeight));
      title.style.transform = `scale(${scale})`;
    };
    const schedule = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(fit); };
    const observer = new ResizeObserver(schedule);
    observer.observe(viewport);
    observer.observe(title);
    schedule();
    return () => { cancelAnimationFrame(frame); observer.disconnect(); };
  }, []);

  return (
    <div className={styles.titleRow}>
      <Image
        src="/tournament-screen-logo-v3.png"
        width={1536}
        height={1024}
        sizes="clamp(116px, min(21vw, 21dvh), 264px)"
        loading="eager"
        alt="羽动云赛比赛系统"
        className={styles.logo}
      />
      <div ref={titleViewportRef} className={styles.titleViewport}>
        <h1 ref={titleRef} style={{ fontSize }}>{name}</h1>
      </div>
    </div>
  );
}
