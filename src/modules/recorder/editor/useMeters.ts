import { useCallback, useEffect, useRef, type RefObject } from 'react';
import type { LevelMeterHandle } from '../../../shared/ui/LevelMeter';
import {
  CLIP_SAMPLE,
  METER_FLOOR_DB,
  createMeterState,
  dbToFraction,
  silenceMeter,
  stepMeter,
  type MeterState,
} from '../meter/inputMeter';
import type { PreviewEngine } from './previewEngine';

export type MeterBank = {
  /** Stable ref callback for the meter of `id` (track id / master side). */
  register: (id: string) => (h: LevelMeterHandle | null) => void;
};

const reducedMotion = () =>
  typeof window !== 'undefined' && (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false);

const paint = (h: LevelMeterHandle, s: MeterState) =>
  h.set(dbToFraction(s.levelDb), s.holdDb > METER_FLOOR_DB ? dbToFraction(s.holdDb) : -1, s.clipped);

/** Every meter of the editor in ONE animation-frame loop that writes straight
 *  to the DOM (no React renders). Runs only while `active` (playing) and the
 *  page is visible; reduced motion drops the smooth fall. Meters drop to
 *  silence when it stops. */
export const useMeters = (engineRef: RefObject<PreviewEngine | null>, active: boolean): MeterBank => {
  const handles = useRef(new Map<string, LevelMeterHandle>());
  const states = useRef(new Map<string, MeterState>());
  const callbacks = useRef(new Map<string, (h: LevelMeterHandle | null) => void>());

  const register = useCallback((id: string) => {
    let cb = callbacks.current.get(id);
    if (!cb) {
      cb = (h) => {
        if (h) handles.current.set(id, h);
        else handles.current.delete(id);
      };
      callbacks.current.set(id, cb);
    }
    return cb;
  }, []);

  useEffect(() => {
    if (!active) {
      for (const [id, h] of handles.current) {
        const s = states.current.get(id);
        if (s) paint(h, silenceMeter(s));
      }
      return;
    }
    // A new run starts without the last one's clip latches.
    for (const s of states.current.values()) s.clipped = false;
    const peaks = new Map<string, number>();
    const instant = reducedMotion();
    let raf = 0;
    let last = performance.now();
    const tick = (now: number) => {
      raf = requestAnimationFrame(tick);
      const dt = now - last;
      last = now;
      if (document.hidden) return;
      engineRef.current?.readMeters(peaks);
      for (const [id, h] of handles.current) {
        let s = states.current.get(id);
        if (!s) {
          s = createMeterState();
          states.current.set(id, s);
        }
        const p = peaks.get(id) ?? 0;
        stepMeter(s, p, p >= CLIP_SAMPLE, dt, { instant });
        paint(h, s);
      }
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [active, engineRef]);

  return { register };
};
