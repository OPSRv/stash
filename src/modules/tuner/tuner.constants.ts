/* Tuner model — tuner-specific thresholds and persisted state. The tunings
 * themselves (notes, the generated standard/drop list) live in
 * `src/shared/music/tunings.ts` so other modules can reuse them; the A4-aware
 * pitch math lives in `lib/tunerMath.ts`. */

import { DEFAULT_TUNING_ID } from '../../shared/music/tunings';
import { A4_DEFAULT } from './lib/tunerMath';

export { TUNINGS, DEFAULT_TUNING_ID, tuningById } from '../../shared/music/tunings';
export type { Tuning, GuitarString, TuningCategory } from '../../shared/music/tunings';

/** Within this many cents the note reads "in tune". */
export const IN_TUNE_CENTS = 5;
/** Within this many cents the reading is "close" (neutral tone); beyond it the
 *  meter switches to the warning tone. */
export const NEAR_CENTS = 15;
/** How long the pitch must stay in tune before the reading "locks". */
export const LOCK_MS = 500;

export type TunerState = {
  tuning_id: string;
  /** Preferred audio-input device id, or null/undefined for the system default. */
  device_id?: string | null;
  /** A4 calibration in Hz (432–446). Missing in files saved before it existed. */
  a4_hz?: number;
};

export const DEFAULT_STATE: TunerState = {
  tuning_id: DEFAULT_TUNING_ID,
  device_id: null,
  a4_hz: A4_DEFAULT,
};
