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
};

export const DEFAULT_SESSION_TEMPO: SessionTempo = { bpm: 120, beatsPerBar: 4 };

const BPM_MIN = 20;
const BPM_MAX = 400;
const BEATS_MAX = 16;

let current: SessionTempo = DEFAULT_SESSION_TEMPO;
const listeners = new Set<(t: SessionTempo) => void>();

export const getSessionTempo = (): SessionTempo => current;

/** Ignored when either value is out of range (NaN, 0 bpm, …). */
export const publishSessionTempo = (next: SessionTempo): void => {
  const { bpm, beatsPerBar } = next;
  if (!Number.isFinite(bpm) || bpm < BPM_MIN || bpm > BPM_MAX) return;
  if (!Number.isInteger(beatsPerBar) || beatsPerBar < 1 || beatsPerBar > BEATS_MAX) return;
  if (bpm === current.bpm && beatsPerBar === current.beatsPerBar) return;
  current = { bpm, beatsPerBar };
  listeners.forEach((cb) => cb(current));
};

/** Returns the unsubscribe fn. */
export const subscribeSessionTempo = (cb: (t: SessionTempo) => void): (() => void) => {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
};
