/* Public render hook for hosts that compose the Drum machine with other
 * tools (Studio → Recorder backing tracks). Deliberately a tiny standalone
 * entry: importing it pulls the renderer + model, never `DrumsShell`, and the
 * Recorder never imports it itself — Studio injects it as a callback, so the
 * two modules stay independent. Renders the persisted pattern (the shell
 * saves every edit within 300 ms) offline with the same voices / samples /
 * mixer as live playback. */

import { drumsGetState } from './api';
import { normalizeState } from './lib/model';
import { DEFAULT_STATE } from './lib/presets';
import { renderLoopWav } from './lib/render';

/** WAV header bytes written by `encodeWavPcm16`; 16-bit stereo at 44.1 kHz. */
const WAV_HEADER = 44;
const BYTES_PER_SEC = 44_100 * 2 * 2;

export const renderDrumsGroove = async ({
  bars,
  bpm,
}: {
  bars: number;
  /** Tempo to render at (the session tempo the count-in uses). */
  bpm: number;
}): Promise<{ wav: Uint8Array; durationMs: number; bpm: number }> => {
  const saved = await drumsGetState().catch(() => DEFAULT_STATE);
  const s = normalizeState({ ...saved, bpm: Math.round(bpm) }, DEFAULT_STATE);
  const wav = await renderLoopWav(s, Math.max(1, Math.round(bars)), { seamless: false });
  return { wav, durationMs: ((wav.length - WAV_HEADER) / BYTES_PER_SEC) * 1000, bpm: s.bpm };
};
