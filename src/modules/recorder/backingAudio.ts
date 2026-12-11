/** Backing tracks under a take: decoding (cached) and sample-accurate
 *  playback on the shared AudioContext. Played straight into
 *  `ctx.destination` — deliberately NOT through the backing bus, which the
 *  "Mix metronome & drums" option taps into the take: session backing is
 *  heard in the headphones but never baked into the recording. */

import { recorderStreamUrl } from './api';
import type { BackingTrack } from './recorder.constants';

/** Decoded buffers by file path — backing files are immutable (a new import
 *  is a new file), so an entry never goes stale. Bounded so a long session of
 *  swapping tracks doesn't pin every buffer. */
const MAX_CACHED = 8;
const buffers = new Map<string, Promise<AudioBuffer>>();

export const loadBackingBuffer = (ctx: BaseAudioContext, filePath: string): Promise<AudioBuffer> => {
  const hit = buffers.get(filePath);
  if (hit) {
    // Refresh recency.
    buffers.delete(filePath);
    buffers.set(filePath, hit);
    return hit;
  }
  const p = recorderStreamUrl(filePath)
    .then((url) => fetch(url))
    .then((res) => {
      if (!res.ok) throw new Error(`couldn't load the backing track (${res.status})`);
      return res.arrayBuffer();
    })
    .then((bytes) => ctx.decodeAudioData(bytes));
  // A failed decode must not poison the cache.
  p.catch(() => buffers.delete(filePath));
  buffers.set(filePath, p);
  while (buffers.size > MAX_CACHED) {
    const oldest = buffers.keys().next().value;
    if (oldest === undefined) break;
    buffers.delete(oldest);
  }
  return p;
};

/** One audible lane, ready to schedule. */
export type BackingVoice = {
  buffer: AudioBuffer;
  gain: number;
  /** Delay after the start time (s); negative = start part-way into the file. */
  offsetSec: number;
};

/** Decode every unmuted, audible track. */
export const prepareBacking = async (
  ctx: BaseAudioContext,
  tracks: BackingTrack[],
): Promise<BackingVoice[]> => {
  const live = tracks.filter((t) => !t.muted && t.gain > 0);
  const decoded = await Promise.all(live.map((t) => loadBackingBuffer(ctx, t.file_path)));
  return live.map((t, i) => ({ buffer: decoded[i], gain: t.gain, offsetSec: t.offset_ms / 1000 }));
};

/** Start every voice at context time `at` (+ its own offset). Returns a
 *  stopper that silences them at once (idempotent). */
export const scheduleBacking = (ctx: AudioContext, voices: BackingVoice[], at: number): (() => void) => {
  const nodes: Array<{ src: AudioBufferSourceNode; gain: GainNode }> = [];
  for (const v of voices) {
    const skip = Math.max(0, -v.offsetSec);
    if (skip >= v.buffer.duration) continue;
    const src = ctx.createBufferSource();
    src.buffer = v.buffer;
    const gain = ctx.createGain();
    gain.gain.value = v.gain;
    src.connect(gain);
    gain.connect(ctx.destination);
    src.start(at + Math.max(0, v.offsetSec), skip);
    src.onended = () => {
      src.disconnect();
      gain.disconnect();
    };
    nodes.push({ src, gain });
  }
  let done = false;
  return () => {
    if (done) return;
    done = true;
    for (const { src, gain } of nodes) {
      src.onended = null;
      try {
        src.stop();
      } catch {
        /* never started */
      }
      src.disconnect();
      gain.disconnect();
    }
  };
};
