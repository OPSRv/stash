/** Mute / solo policy shared by every mixer (Stems, the Recorder's take
 *  editor). Any number of lanes can be soloed; while at least one is, only
 *  soloed lanes play — even if their own mute is on (solo overrides mute:
 *  Logic / Ableton / Pro Tools semantics). The Recorder's render applies the
 *  same rule in Rust (`timeline::effective_gain`), so preview == render. */
export type MixLane = { muted: boolean; solo: boolean };

/** Whether `lane` is heard, given whether any lane is soloed. */
export const isAudible = (lane: MixLane, anySolo: boolean): boolean =>
  anySolo ? lane.solo : !lane.muted;

/** Linear gain `lane` plays at: its own `gain` × `master`, or 0 when the
 *  mute / solo policy silences it. */
export const effectiveGain = (lane: MixLane, anySolo: boolean, gain: number, master = 1): number =>
  isAudible(lane, anySolo) ? gain * master : 0;

/** Whether any lane is soloed. */
export const anySoloOf = (lanes: Iterable<{ solo: boolean }>): boolean => {
  for (const l of lanes) if (l.solo) return true;
  return false;
};
