import { useEffect, useRef } from 'react';
import { analyse, type TunerReading } from '../hooks/useTunerReading';
import type { TunerFrameListener } from '../hooks/useTuner';
import { IN_TUNE_CENTS, type Tuning } from '../tuner.constants';

/* Wide horizontal cents meter (−50…+50) with a centre in-tune band. The needle
 * and the cents / Hz digits are written imperatively from the frame stream —
 * a CSS var for the needle, `textContent` for the digits — so the audio loop
 * never re-renders React. The needle eases toward its target every frame (a
 * critically-damped feel); with reduced motion it jumps straight there. */

const RANGE = 50;
/** Per-frame easing factor toward the target (≈ 120 ms settle at 60 fps). */
const EASE = 0.22;

type Props = {
  subscribe: (fn: TunerFrameListener) => () => void;
  reading: TunerReading;
  tuning: Tuning;
  a4: number;
  lockedIdx: number | null;
  /** Element that receives the "±12" cents text. */
  centsRef: React.RefObject<HTMLSpanElement | null>;
  /** Element that receives the "108.0" Hz text. */
  hzRef: React.RefObject<HTMLSpanElement | null>;
};

const reducedMotion = () =>
  typeof window !== 'undefined' &&
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

export const CentsMeter = ({ subscribe, reading, tuning, a4, lockedIdx, centsRef, hzRef }: Props) => {
  const meterRef = useRef<HTMLDivElement>(null);
  const live = reading.phase === 'live' || reading.phase === 'stale';

  useEffect(() => {
    const el = meterRef.current;
    if (!el) return;
    let pos = 0;
    let lastCents = '';
    let lastHz = '';
    const still = reducedMotion();
    const write = (node: HTMLElement | null, text: string, prev: string) => {
      if (node && text !== prev) node.textContent = text;
      return text;
    };
    return subscribe(({ freq }) => {
      const a = freq > 0 ? analyse(freq, tuning, a4, lockedIdx) : null;
      if (!a) return; // hold the last position while the note decays
      const target = Math.max(-1, Math.min(1, a.cents / RANGE));
      pos = still ? target : pos + (target - pos) * EASE;
      el.style.setProperty('--tuner-pos', pos.toFixed(4));
      const c = Math.round(a.cents);
      lastCents = write(centsRef.current, c > 0 ? `+${c}` : c < 0 ? `−${-c}` : '0', lastCents);
      lastHz = write(hzRef.current, freq.toFixed(1), lastHz);
    });
  }, [subscribe, tuning, a4, lockedIdx, centsRef, hzRef]);

  // Reset digits when the reading goes idle / waiting.
  useEffect(() => {
    if (live) return;
    if (centsRef.current) centsRef.current.textContent = '––';
    if (hzRef.current) hzRef.current.textContent = '–––';
    meterRef.current?.style.setProperty('--tuner-pos', '0');
  }, [live, centsRef, hzRef]);

  const band = (IN_TUNE_CENTS / RANGE) * 50; // half-width of the band, %
  return (
    <div
      ref={meterRef}
      className="tuner-meter"
      data-live={live || undefined}
      data-stale={reading.phase === 'stale' || undefined}
      data-zone={reading.zone ?? undefined}
      data-locked={reading.locked || undefined}
      role="meter"
      aria-label="Pitch deviation in cents"
      aria-valuemin={-RANGE}
      aria-valuemax={RANGE}
      aria-valuetext={
        live && reading.note
          ? reading.zone === 'in'
            ? `${reading.note} in tune`
            : `${reading.note} ${reading.dir < 0 ? 'flat' : 'sharp'}`
          : 'No pitch'
      }
    >
      <div className="tuner-meter__track">
        <span className="tuner-meter__band" style={{ left: `${50 - band}%`, width: `${band * 2}%` }} />
        {[-40, -30, -20, -10, 10, 20, 30, 40].map((c) => (
          <span key={c} className="tuner-meter__tick" style={{ left: `${50 + c}%` }} />
        ))}
        <span className="tuner-meter__centre" />
        {/* The clip box keeps the translated rail from widening the
            scroller (transforms still count as scrollable overflow). */}
        <span className="tuner-meter__clip" aria-hidden="true">
          <span className="tuner-meter__rail">
            <span className="tuner-meter__needle" />
          </span>
        </span>
      </div>
      <div className="tuner-meter__scale text-meta tabular-nums" aria-hidden="true">
        <span>♭ −50</span>
        <span>−25</span>
        <span>0</span>
        <span>+25</span>
        <span>+50 ♯</span>
      </div>
    </div>
  );
};
