/** Recorder count-in: a short click pattern played on the shared AudioContext
 *  straight into `ctx.destination` — deliberately NOT through the backing bus,
 *  so the clicks are heard but never end up in the take. */

import { pulseOffsets, type SessionTempo } from '../../shared/audio/sessionTempo';

export type CountInPlan = {
  /** Context time of the first click. */
  startAt: number;
  /** Seconds per counted unit (the note `bpm` counts). */
  beatSec: number;
  /** Total clicks (bars × pulses per bar). */
  beats: number;
  /** Clicks per bar — one per pulse group (2 in 6/8, 3 in 7/8 = 2+2+3). */
  beatsPerBar: number;
  /** Unit offset of each click inside a bar (`[0, 2, 4]` for 2+2+3). */
  pulses: number[];
  /** Units per bar (the numerator). */
  barUnits: number;
};

/** Count-in plan following the session tempo's bar (and pulse grouping). */
export const planCountIn = (startAt: number, tempo: SessionTempo, bars: number): CountInPlan => {
  const pulses = pulseOffsets(tempo);
  return {
    startAt,
    beatSec: 60 / tempo.bpm,
    beats: bars * pulses.length,
    beatsPerBar: pulses.length,
    pulses,
    barUnits: tempo.beatsPerBar,
  };
};

/** Context time of click `i` (i = beats → the downbeat after the count-in). */
export const beatTime = (plan: CountInPlan, i: number): number => {
  const bar = Math.floor(i / plan.beatsPerBar);
  const inBar = i % plan.beatsPerBar;
  return plan.startAt + (bar * plan.barUnits + plan.pulses[inBar]) * plan.beatSec;
};

const CLICK_SEC = 0.05;

/** Schedule every click sample-accurately up front. Returns a canceller that
 *  silences clicks still pending (and any one ringing). */
export const scheduleCountIn = (ctx: AudioContext, plan: CountInPlan): (() => void) => {
  const out = ctx.createGain();
  out.gain.value = 0.9;
  out.connect(ctx.destination);
  const oscs: OscillatorNode[] = [];
  for (let i = 0; i < plan.beats; i++) {
    const t = beatTime(plan, i);
    const downbeat = i % plan.beatsPerBar === 0;
    const osc = ctx.createOscillator();
    const env = ctx.createGain();
    osc.type = 'square';
    osc.frequency.value = downbeat ? 1760 : 1175;
    // Fast attack, exponential decay — a crisp tick that cuts through a mix.
    env.gain.setValueAtTime(0.0001, t);
    env.gain.exponentialRampToValueAtTime(downbeat ? 0.5 : 0.28, t + 0.002);
    env.gain.exponentialRampToValueAtTime(0.0001, t + CLICK_SEC);
    osc.connect(env);
    env.connect(out);
    osc.start(t);
    osc.stop(t + CLICK_SEC + 0.01);
    osc.onended = () => env.disconnect();
    oscs.push(osc);
  }
  let done = false;
  return () => {
    if (done) return;
    done = true;
    oscs.forEach((o) => {
      o.onended = null;
      try {
        o.stop();
      } catch {
        /* never started / already stopped */
      }
      o.disconnect();
    });
    out.disconnect();
  };
};
