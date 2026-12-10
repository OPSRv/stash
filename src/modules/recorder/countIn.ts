/** Recorder count-in: a short click pattern played on the shared AudioContext
 *  straight into `ctx.destination` — deliberately NOT through the backing bus,
 *  so the clicks are heard but never end up in the take. */

export type CountInPlan = {
  /** Context time of the first click. */
  startAt: number;
  /** Seconds per beat. */
  beatSec: number;
  /** Total clicks (bars × beatsPerBar). */
  beats: number;
  beatsPerBar: number;
};

/** Context time of beat `i` (i = beats → the downbeat after the count-in). */
export const beatTime = (plan: CountInPlan, i: number): number => plan.startAt + i * plan.beatSec;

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
