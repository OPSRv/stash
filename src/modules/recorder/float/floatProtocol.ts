/** Popup ↔ floating camera preview (`camera-float` window) contract.
 *  Dependency-free on purpose: the camera entry imports it without pulling
 *  any of the Recorder module into its bundle. */
import type { CountInBeat } from '../hooks/useRecorderEngine';

/** Popup → float: live take state, broadcast at most ~10 Hz while the
 *  preview floats. */
export const RECORDER_STATE_EVENT = 'recorder:state';

/** Rust → float: camera to show (`null` = release it). */
export const FLOAT_CONFIG_EVENT = 'camera-float:config';

/** Float → popup: the same remote channel the assistant uses. */
export const RECORDER_REMOTE_EVENT = 'recorder:remote';

/** `label` names the same camera: a device id from the popup's page is not
 *  guaranteed to be valid in this window's page, the label is. */
export type FloatConfig = { deviceId: string | null; label?: string | null };

export type RecorderLiveState = {
  /** Count-in / recording / saving / idle. */
  phase: 'idle' | 'countin' | 'recording' | 'saving';
  /** Take clock, ms. */
  elapsedMs: number;
  /** Epoch ms the take clock counts from while recording (`null` otherwise).
   *  The window runs its own clock from it, so the runtime keeps ticking
   *  even if the popup's frame loop is throttled while it is hidden. */
  startedAt: number | null;
  /** Input level 0..1 (only meaningful while recording). */
  level: number;
  /** Current count-in click (`null` while arming); only during `countin`. */
  countInBeat: CountInBeat | null;
};

/** Broadcast interval (ms) — fast enough for the clock and count-in, light on
 *  IPC. */
export const STATE_BROADCAST_MS = 100;

/** Compact ↔ large widths (logical px) toggled by double-click. */
export const FLOAT_COMPACT_WIDTH = 320;
export const FLOAT_LARGE_WIDTH = 640;
