/**
 * Pure input-meter math: sample block → peak / RMS, dB scale, meter
 * ballistics (instant attack, slow release, peak-hold) and the clip latch.
 * No DOM, no WebAudio — the rAF loop in `useInputMeter` feeds it.
 */

/** Bottom of the meter scale (dBFS). Anything quieter reads as empty. */
export const METER_FLOOR_DB = -60;

/** Zone boundaries (dBFS): green below `WARN`, amber up to `HOT`, red above. */
export const METER_WARN_DB = -12;
export const METER_HOT_DB = -3;

/** A sample at or above this magnitude counts toward a clip run. */
export const CLIP_SAMPLE = 0.99;
/** Consecutive near-full-scale samples that latch the clip indicator. A single
 *  0.99 sample is a hot peak, a flat run of them is a clipped waveform. */
export const CLIP_RUN = 3;

/** Level release speed (dB per second) — fast attack, slow fall. */
export const RELEASE_DB_PER_SEC = 24;
/** How long the peak-hold tick stays put before it starts to fall. */
export const PEAK_HOLD_MS = 1500;
/** Fall speed of the peak-hold tick once its hold time is up. */
export const HOLD_RELEASE_DB_PER_SEC = 30;

export type BlockStats = {
  /** Largest |sample| (linear, after gain). */
  peak: number;
  /** RMS of the block (linear, after gain). */
  rms: number;
  /** The block contains a clipped run (or an over: |sample| > 1). */
  clipped: boolean;
};

/** Peak, RMS and clip detection for one block of float samples, with `gain`
 *  applied (the monitor taps the raw input; the take is captured post-gain). */
export const analyseBlock = (samples: ArrayLike<number>, gain = 1): BlockStats => {
  const g = Math.abs(gain);
  let peak = 0;
  let sumSq = 0;
  let run = 0;
  let clipped = false;
  for (let i = 0; i < samples.length; i++) {
    const v = Math.abs(samples[i] * g);
    if (v > peak) peak = v;
    sumSq += v * v;
    if (v >= CLIP_SAMPLE) {
      run++;
      // > 1 can only come from gain pushing a float past full scale — the
      // encoder hard-clips it, so a single one is already a clip.
      if (run >= CLIP_RUN || v > 1) clipped = true;
    } else {
      run = 0;
    }
  }
  const rms = samples.length > 0 ? Math.sqrt(sumSq / samples.length) : 0;
  return { peak, rms, clipped };
};

/** Linear amplitude → dBFS, floored at `METER_FLOOR_DB`. */
export const toDb = (linear: number): number => {
  if (!(linear > 0)) return METER_FLOOR_DB;
  return Math.max(METER_FLOOR_DB, 20 * Math.log10(linear));
};

/** dBFS → 0..1 position on the meter (linear in dB). */
export const dbToFraction = (db: number): number =>
  Math.min(1, Math.max(0, (db - METER_FLOOR_DB) / -METER_FLOOR_DB));

/** Readout text: "−12 dB" (true minus sign), "−∞ dB" at the floor, and a
 *  plain "0 dB" when the held peak sits at / over full scale. */
export const formatDb = (db: number): string => {
  if (db <= METER_FLOOR_DB) return '−∞ dB';
  const r = Math.round(db);
  if (r >= 0) return '0 dB';
  return `−${Math.abs(r)} dB`;
};

export type MeterState = {
  /** Displayed level (dBFS), with ballistics. */
  levelDb: number;
  /** Peak-hold tick (dBFS). */
  holdDb: number;
  /** Time left before the hold tick starts falling (ms). */
  holdLeftMs: number;
  /** Latched until `resetClip`. */
  clipped: boolean;
};

export const createMeterState = (): MeterState => ({
  levelDb: METER_FLOOR_DB,
  holdDb: METER_FLOOR_DB,
  holdLeftMs: 0,
  clipped: false,
});

export type StepOptions = {
  /** Reduced motion: no smooth fall — level follows the block, the hold
   *  tick drops straight to the level once its hold time is up. */
  instant?: boolean;
};

/**
 * Advance the meter by `dtMs` with the newest block's peak (linear) and clip
 * flag. Mutates and returns `state` (it runs every animation frame — no
 * allocation). Attack is instant; release falls at `RELEASE_DB_PER_SEC`.
 */
export const stepMeter = (
  state: MeterState,
  peak: number,
  clipped: boolean,
  dtMs: number,
  opts: StepOptions = {},
): MeterState => {
  const dt = Math.max(0, dtMs);
  const inDb = toDb(peak);
  if (opts.instant || inDb >= state.levelDb) state.levelDb = inDb;
  else state.levelDb = Math.max(inDb, state.levelDb - (RELEASE_DB_PER_SEC * dt) / 1000);

  if (inDb >= state.holdDb) {
    state.holdDb = inDb;
    state.holdLeftMs = PEAK_HOLD_MS;
  } else if (state.holdLeftMs > 0) {
    state.holdLeftMs = Math.max(0, state.holdLeftMs - dt);
  } else if (opts.instant) {
    state.holdDb = state.levelDb;
  } else {
    state.holdDb = Math.max(state.levelDb, state.holdDb - (HOLD_RELEASE_DB_PER_SEC * dt) / 1000);
  }

  if (clipped) state.clipped = true;
  return state;
};

/** Drop the meter to silence (input closed). The clip latch survives — it
 *  only clears on an explicit reset. */
export const silenceMeter = (state: MeterState): MeterState => {
  state.levelDb = METER_FLOOR_DB;
  state.holdDb = METER_FLOOR_DB;
  state.holdLeftMs = 0;
  return state;
};

/** Clear the clip latch and the peak hold (user click / new take). */
export const resetClip = (state: MeterState): MeterState => {
  state.clipped = false;
  state.holdDb = state.levelDb;
  state.holdLeftMs = 0;
  return state;
};
