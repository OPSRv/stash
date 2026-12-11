import { resumeSharedAudioContext } from '../../../shared/audio/sharedAudioContext';

/** Length of the reference pluck, seconds. */
const TONE_S = 1.8;

let current: { osc: OscillatorNode; gain: GainNode } | null = null;

/** Play a short plucked reference tone at `freq` on the shared AudioContext.
 *  A new tone cuts the previous one, so tapping strings in a row never stacks.
 *  Triangle through a gentle low-pass reads as a soft string, not a test beep. */
export const playReferenceTone = (freq: number): void => {
  if (!Number.isFinite(freq) || freq <= 0) return;
  let ctx: AudioContext;
  try {
    ctx = resumeSharedAudioContext();
  } catch {
    return; // No Web Audio (tests) — silently skip.
  }
  stopReferenceTone();
  const now = ctx.currentTime;
  const osc = ctx.createOscillator();
  osc.type = 'triangle';
  osc.frequency.setValueAtTime(freq, now);
  const filter = ctx.createBiquadFilter();
  filter.type = 'lowpass';
  filter.frequency.setValueAtTime(Math.min(8000, freq * 6), now);
  const gain = ctx.createGain();
  gain.gain.setValueAtTime(0.0001, now);
  gain.gain.exponentialRampToValueAtTime(0.32, now + 0.012);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + TONE_S);
  osc.connect(filter).connect(gain).connect(ctx.destination);
  osc.start(now);
  osc.stop(now + TONE_S + 0.05);
  const node = { osc, gain };
  current = node;
  osc.onended = () => {
    gain.disconnect();
    if (current === node) current = null;
  };
};

export const stopReferenceTone = (): void => {
  if (!current) return;
  try {
    current.osc.stop();
  } catch {
    // Already stopped.
  }
  current.gain.disconnect();
  current = null;
};
