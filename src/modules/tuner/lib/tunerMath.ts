/* Pure tuner math — everything here takes the A4 reference explicitly so the
 * calibration (432–446 Hz) flows through one place and is unit-testable. */

import { midiToName, type Tuning } from '../../../shared/music/tunings';

/** Default concert pitch and the calibration range the tuner offers. */
export const A4_DEFAULT = 440;
export const A4_MIN = 432;
export const A4_MAX = 446;

/** Clamp/round a user- or assistant-supplied A4 into the supported range;
 *  anything non-numeric falls back to concert pitch. */
export const normalizeA4 = (hz: unknown): number => {
  const n = typeof hz === 'number' ? hz : Number(hz);
  if (!Number.isFinite(n)) return A4_DEFAULT;
  return Math.min(A4_MAX, Math.max(A4_MIN, Math.round(n)));
};

/** MIDI note → frequency in Hz against the given A4 reference. */
export const midiToFreqAt = (midi: number, a4: number): number => a4 * 2 ** ((midi - 69) / 12);

/** Signed distance in cents from `target` to `freq` (+ sharp, − flat). */
export const centsBetween = (freq: number, target: number): number => 1200 * Math.log2(freq / target);

/** Nearest equal-tempered semitone to `freq`. This is what makes the tuner
 *  genuinely *chromatic*: it names whatever note it hears — every pitch class,
 *  every octave — rather than snapping to the selected tuning's strings. */
export type ChromaticMatch = {
  /** Nearest MIDI note (A4 = 69). */
  midi: number;
  /** Scientific pitch name, e.g. "E2". */
  name: string;
  /** Signed cents from that note (+ sharp, − flat), within [-50, 50]. */
  cents: number;
  /** Target frequency of that note in Hz (at the given A4). */
  freq: number;
};

export const matchChromatic = (freq: number, a4: number = A4_DEFAULT): ChromaticMatch | null => {
  if (!Number.isFinite(freq) || freq <= 0) return null;
  const exact = 69 + 12 * Math.log2(freq / a4);
  const midi = Math.round(exact);
  return { midi, name: midiToName(midi), cents: (exact - midi) * 100, freq: midiToFreqAt(midi, a4) };
};

/** Beyond this many cents from every string the strip highlights nothing —
 *  the player is clearly not tuning an open string. */
export const NEAREST_STRING_MAX_CENTS = 250;

/** Index (into `tuning.strings`, lowest first) of the open string closest to
 *  `freq`, or -1 when nothing is within `NEAREST_STRING_MAX_CENTS`. */
export const nearestStringIndex = (freq: number, tuning: Tuning, a4: number): number => {
  if (!Number.isFinite(freq) || freq <= 0) return -1;
  let best = -1;
  let bestAbs = Infinity;
  tuning.strings.forEach((s, i) => {
    const d = Math.abs(centsBetween(freq, midiToFreqAt(s.midi, a4)));
    if (d < bestAbs) {
      bestAbs = d;
      best = i;
    }
  });
  return bestAbs <= NEAREST_STRING_MAX_CENTS ? best : -1;
};
