import { useEffect, useRef } from 'react';
import { analyse } from '../hooks/useTunerReading';
import type { TunerFrameListener } from '../hooks/useTuner';
import { IN_TUNE_CENTS, type Tuning } from '../tuner.constants';

/* Pitch history — the last few seconds of cents deviation as a thin line on a
 * small canvas (newest on the right). Drawn straight from the frame stream:
 * one short path per frame, no React work. Gaps where nothing was heard.
 * The line is lime inside the in-tune band and muted outside it. */

const WINDOW_MS = 4000;
const RANGE = 50;
const HEIGHT = 56;

type Props = {
  subscribe: (fn: TunerFrameListener) => () => void;
  tuning: Tuning;
  a4: number;
  lockedIdx: number | null;
};

const cssVar = (el: Element, name: string, fallback: string) =>
  getComputedStyle(el).getPropertyValue(name).trim() || fallback;

export const PitchTrace = ({ subscribe, tuning, a4, lockedIdx }: Props) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const pointsRef = useRef<{ t: number; c: number }[]>([]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const g = canvas?.getContext('2d');
    if (!canvas || !g) return;
    const colors = {
      line: cssVar(canvas, '--fg-mute', '#aaa'),
      tuned: cssVar(canvas, '--stash-accent', '#b6f24a'),
      grid: cssVar(canvas, '--bg-track', '#333'),
    };
    let w = 0;
    let h = 0;
    const resize = () => {
      const dpr = window.devicePixelRatio || 1;
      w = canvas.clientWidth;
      h = canvas.clientHeight;
      canvas.width = Math.max(1, Math.round(w * dpr));
      canvas.height = Math.max(1, Math.round(h * dpr));
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(canvas);

    const y = (c: number) => h / 2 - (Math.max(-RANGE, Math.min(RANGE, c)) / RANGE) * (h / 2 - 3);
    const unsub = subscribe(({ freq, t }) => {
      const a = freq > 0 ? analyse(freq, tuning, a4, lockedIdx) : null;
      const pts = pointsRef.current;
      pts.push({ t, c: a ? a.cents : NaN });
      while (pts.length && t - pts[0].t > WINDOW_MS) pts.shift();
      if (!w || !h) return;

      g.clearRect(0, 0, w, h);
      // In-tune band + centre line.
      g.fillStyle = colors.tuned;
      g.globalAlpha = 0.14;
      const bandTop = y(IN_TUNE_CENTS);
      g.fillRect(0, bandTop, w, y(-IN_TUNE_CENTS) - bandTop);
      g.globalAlpha = 1;
      g.fillStyle = colors.grid;
      g.fillRect(0, Math.round(h / 2), w, 1);

      g.lineWidth = 2;
      g.lineCap = 'round';
      g.lineJoin = 'round';
      let prev: { x: number; y: number; c: number } | null = null;
      for (const p of pts) {
        if (Number.isNaN(p.c)) {
          prev = null;
          continue;
        }
        const x = w - ((t - p.t) / WINDOW_MS) * w;
        const py = y(p.c);
        if (prev) {
          g.strokeStyle = Math.abs(p.c) <= IN_TUNE_CENTS ? colors.tuned : colors.line;
          g.beginPath();
          g.moveTo(prev.x, prev.y);
          g.lineTo(x, py);
          g.stroke();
        }
        prev = { x, y: py, c: p.c };
      }
    });
    return () => {
      unsub();
      ro.disconnect();
    };
  }, [subscribe, tuning, a4, lockedIdx]);

  return (
    <canvas
      ref={canvasRef}
      className="tuner-trace"
      style={{ height: HEIGHT }}
      role="img"
      aria-label="Pitch history over the last four seconds"
    />
  );
};
