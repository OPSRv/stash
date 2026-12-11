/**
 * The tempo the user is currently playing to — a tiny shared store so a
 * capture module (the Recorder's count-in) can follow the Metronome / Drums
 * without importing either. Tempo sources `publishSessionTempo` whenever their
 * bpm or bar shape changes (and when they start playing, so the one actually
 * running wins); readers call `getSessionTempo` or subscribe.
 */
export type SessionTempo = {
  bpm: number;
  /** Counted beats per bar (the unit `bpm` refers to). */
  beatsPerBar: number;
  /** Optional pulse grouping in those units (sums to `beatsPerBar`), e.g.
   *  [2,2,3] for 7/8 — a count-in clicks on each group start. Absent = every
   *  unit is a pulse. */
  grouping?: number[];
};

export const DEFAULT_SESSION_TEMPO: SessionTempo = { bpm: 120, beatsPerBar: 4 };

const BPM_MIN = 20;
const BPM_MAX = 400;
const BEATS_MAX = 16;

let current: SessionTempo = DEFAULT_SESSION_TEMPO;
const listeners = new Set<(t: SessionTempo) => void>();

export const getSessionTempo = (): SessionTempo => current;

/** Pulse starts of a bar, in units from the downbeat ([0, 2, 4] for 2+2+3). */
export const pulseOffsets = (t: SessionTempo): number[] => {
  const g = t.grouping ?? Array<number>(t.beatsPerBar).fill(1);
  const out: number[] = [];
  let at = 0;
  for (const size of g) {
    out.push(at);
    at += size;
  }
  return out;
};

/** A grouping that is all 1s says nothing beyond `beatsPerBar` — drop it. */
const meaningfulGrouping = (g: number[] | undefined, beatsPerBar: number): number[] | undefined => {
  if (!g || g.every((v) => v === 1)) return undefined;
  const valid = g.every((v) => Number.isInteger(v) && v >= 1) && g.reduce((a, b) => a + b, 0) === beatsPerBar;
  return valid ? [...g] : undefined;
};

/** Ignored when either value is out of range (NaN, 0 bpm, …). */
export const publishSessionTempo = (next: SessionTempo): void => {
  const { bpm, beatsPerBar } = next;
  if (!Number.isFinite(bpm) || bpm < BPM_MIN || bpm > BPM_MAX) return;
  if (!Number.isInteger(beatsPerBar) || beatsPerBar < 1 || beatsPerBar > BEATS_MAX) return;
  const grouping = meaningfulGrouping(next.grouping, beatsPerBar);
  if (
    bpm === current.bpm &&
    beatsPerBar === current.beatsPerBar &&
    (grouping ?? []).join('+') === (current.grouping ?? []).join('+')
  ) {
    return;
  }
  current = grouping ? { bpm, beatsPerBar, grouping } : { bpm, beatsPerBar };
  listeners.forEach((cb) => cb(current));
};

/** Returns the unsubscribe fn. */
export const subscribeSessionTempo = (cb: (t: SessionTempo) => void): (() => void) => {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
};
