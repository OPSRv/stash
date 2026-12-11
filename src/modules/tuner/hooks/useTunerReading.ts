import { useEffect, useRef, useState } from 'react';
import { centsBetween, matchChromatic, midiToFreqAt, nearestStringIndex } from '../lib/tunerMath';
import { IN_TUNE_CENTS, LOCK_MS, NEAR_CENTS, type Tuning } from '../tuner.constants';
import type { TunerFrameListener } from './useTuner';

/** How far the reading is from its target. */
export type Zone = 'in' | 'near' | 'far';

/**
 * Coarse reading — only what React needs to re-render on. Everything that
 * moves per frame (needle, cents/Hz digits, level, trace) is written
 * imperatively by the frame subscribers instead.
 *
 * `phase`:
 * - `idle`    not listening
 * - `waiting` listening, nothing heard (yet / for a while)
 * - `live`    a pitch is present
 * - `stale`   the pitch just dropped out; the last note is held (dimmed) so
 *             the readout doesn't flicker between plucks
 */
export type TunerReading = {
  phase: 'idle' | 'waiting' | 'live' | 'stale';
  /** Pitch class, e.g. "A#", or null when nothing has been heard. */
  note: string | null;
  octave: string;
  /** Index (lowest string first) of the string being tuned — the manual lock,
   *  else the nearest open string — or -1. */
  stringIdx: number;
  zone: Zone | null;
  /** −1 flat (tune up), +1 sharp (tune down), 0 in tune / unknown. */
  dir: -1 | 0 | 1;
  /** In tune and held there for `LOCK_MS`. */
  locked: boolean;
};

const IDLE: TunerReading = {
  phase: 'idle',
  note: null,
  octave: '',
  stringIdx: -1,
  zone: null,
  dir: 0,
  locked: false,
};

/** After the pitch drops out, keep the last note on screen this long. */
const HOLD_MS = 1500;
/** Leave the in-tune zone only past this (hysteresis against a 5 ¢ flicker). */
const IN_TUNE_EXIT_CENTS = IN_TUNE_CENTS + 2;

/** What a single frequency means for the current tuning/target. Shared by the
 *  coarse reading and the per-frame needle so both always agree. */
export type Analysis = {
  midi: number;
  name: string;
  /** Cents the meter shows: from the locked string when one is locked, else
   *  from the nearest chromatic note. Not clamped. */
  cents: number;
  stringIdx: number;
};

export const analyse = (
  freq: number,
  tuning: Tuning,
  a4: number,
  lockedIdx: number | null,
): Analysis | null => {
  const m = matchChromatic(freq, a4);
  if (!m) return null;
  if (lockedIdx !== null && tuning.strings[lockedIdx]) {
    const target = midiToFreqAt(tuning.strings[lockedIdx].midi, a4);
    return { midi: m.midi, name: m.name, cents: centsBetween(freq, target), stringIdx: lockedIdx };
  }
  return { midi: m.midi, name: m.name, cents: m.cents, stringIdx: nearestStringIndex(freq, tuning, a4) };
};

const same = (a: TunerReading, b: TunerReading) =>
  a.phase === b.phase &&
  a.note === b.note &&
  a.octave === b.octave &&
  a.stringIdx === b.stringIdx &&
  a.zone === b.zone &&
  a.dir === b.dir &&
  a.locked === b.locked;

type Opts = {
  subscribe: (fn: TunerFrameListener) => () => void;
  listening: boolean;
  tuning: Tuning;
  a4: number;
  lockedIdx: number | null;
};

/** Derive the coarse reading from the frame stream; commits only on change. */
export const useTunerReading = ({ subscribe, listening, tuning, a4, lockedIdx }: Opts): TunerReading => {
  const [reading, setReading] = useState<TunerReading>(IDLE);
  const curRef = useRef<TunerReading>(IDLE);
  const inTuneSinceRef = useRef<number | null>(null);
  const lastPitchRef = useRef<number>(0);

  useEffect(() => {
    if (!listening) {
      curRef.current = IDLE;
      setReading(IDLE);
      return;
    }
    const startWaiting: TunerReading = { ...IDLE, phase: 'waiting' };
    curRef.current = startWaiting;
    setReading(startWaiting);
    inTuneSinceRef.current = null;

    const commit = (next: TunerReading) => {
      if (same(curRef.current, next)) return;
      curRef.current = next;
      setReading(next);
    };

    return subscribe(({ freq, t }) => {
      const prev = curRef.current;
      const a = freq > 0 ? analyse(freq, tuning, a4, lockedIdx) : null;
      if (!a) {
        inTuneSinceRef.current = null;
        if (prev.phase === 'live') commit({ ...prev, phase: 'stale' });
        else if (prev.phase === 'stale' && t - lastPitchRef.current > HOLD_MS)
          commit({ ...IDLE, phase: 'waiting' });
        return;
      }
      lastPitchRef.current = t;
      const abs = Math.abs(a.cents);
      const wasIn = prev.phase === 'live' && prev.zone === 'in' && prev.note === a.name.replace(/-?\d+$/, '');
      const inTune = abs <= (wasIn ? IN_TUNE_EXIT_CENTS : IN_TUNE_CENTS);
      const zone: Zone = inTune ? 'in' : abs <= NEAR_CENTS ? 'near' : 'far';
      if (inTune) inTuneSinceRef.current ??= t;
      else inTuneSinceRef.current = null;
      const locked = inTune && inTuneSinceRef.current !== null && t - inTuneSinceRef.current >= LOCK_MS;
      commit({
        phase: 'live',
        note: a.name.replace(/-?\d+$/, ''),
        octave: a.name.match(/-?\d+$/)?.[0] ?? '',
        stringIdx: a.stringIdx,
        zone,
        dir: inTune ? 0 : a.cents < 0 ? -1 : 1,
        locked,
      });
    });
  }, [subscribe, listening, tuning, a4, lockedIdx]);

  return reading;
};
