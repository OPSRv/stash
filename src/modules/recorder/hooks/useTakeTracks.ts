import { useEffect, useState } from 'react';
import {
  recorderFilmstrip,
  recorderTrackWaveform,
  recorderWaveform,
  type TakeFilmstrip,
  type TrackWaveform,
} from '../api';
import type { BackingTrack } from '../recorder.constants';

/** Results keyed by `id:revision:kind` — module-level so reopening the player
 *  or flipping between takes never re-asks the backend. A revision bump (trim
 *  / A/V sync rewrote the file) naturally misses and fetches fresh data. */
const cache = new Map<string, unknown>();
const inflight = new Map<string, Promise<unknown>>();

const load = <T,>(key: string, fetch: () => Promise<T>): Promise<T | null> => {
  const pending = inflight.get(key) as Promise<T | null> | undefined;
  if (pending) return pending;
  const p = fetch()
    .catch(() => null)
    .then((v) => {
      cache.set(key, v);
      inflight.delete(key);
      return v;
    });
  inflight.set(key, p);
  return p;
};

/** Let the player paint and the video start buffering before the (ffmpeg-
 *  backed) track requests go out. */
const SETTLE_MS = 150;

/** `undefined` = loading, `null` = unavailable. */
const useTrack = <T,>(key: string | null, fetch: () => Promise<T>): T | null | undefined => {
  const [value, setValue] = useState<T | null | undefined>(() =>
    key && cache.has(key) ? (cache.get(key) as T | null) : undefined,
  );
  useEffect(() => {
    if (!key) {
      setValue(undefined);
      return;
    }
    if (cache.has(key)) {
      setValue(cache.get(key) as T | null);
      return;
    }
    setValue(undefined);
    let alive = true;
    const timer = window.setTimeout(() => {
      void load(key, fetch).then((v) => {
        if (alive) setValue(v);
      });
    }, SETTLE_MS);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
    // `fetch` is derived from `key`'s inputs — the key is the identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return value;
};

/** Frames per filmstrip: about one per two seconds, within sane bounds. */
const filmstripCount = (durationMs: number): number =>
  Math.min(48, Math.max(12, Math.round(durationMs / 2000)));

type Args = {
  id: string;
  revision: number;
  durationMs: number;
  hasVideo: boolean;
  /** Fetch the camera-mic reference lane (only while it's shown). */
  withReference: boolean;
  /** Hold every request until the player is up. */
  ready: boolean;
};

/** Lazily loads the timeline lanes of a take: audio peaks, filmstrip frames
 *  and — only when its lane is visible — the camera-mic reference peaks. */
export const useTakeTracks = ({ id, revision, durationMs, hasVideo, withReference, ready }: Args) => {
  const base = ready ? `${id}:${revision}` : null;
  const count = filmstripCount(durationMs);
  const audio = useTrack<TrackWaveform>(base && `${base}:audio`, () => recorderWaveform(id, 'audio'));
  const filmstrip = useTrack<TakeFilmstrip>(hasVideo && base ? `${base}:fs${count}` : null, () =>
    recorderFilmstrip(id, count),
  );
  const reference = useTrack<TrackWaveform>(withReference && base ? `${base}:ref` : null, () =>
    recorderWaveform(id, 'reference'),
  );
  return { audio, filmstrip, reference };
};

/** Peaks of each backing lane, by track id (`undefined` = loading, `null` =
 *  unavailable). Cached per FILE — backing files are immutable and shared
 *  between takes, so a lane copied to another take never decodes twice. */
export const useBackingWaves = (
  tracks: BackingTrack[],
  ready: boolean,
): Record<string, TrackWaveform | null | undefined> => {
  const key = tracks.map((t) => `${t.id}=${t.file_path}`).join('|');
  const [waves, setWaves] = useState<Record<string, TrackWaveform | null | undefined>>({});
  useEffect(() => {
    const cacheKey = (t: BackingTrack) => `bk:${t.file_path}`;
    const fromCache = () => {
      const next: Record<string, TrackWaveform | null | undefined> = {};
      for (const t of tracks) next[t.id] = cache.get(cacheKey(t)) as TrackWaveform | null | undefined;
      return next;
    };
    setWaves(fromCache());
    if (!ready) return;
    const missing = tracks.filter((t) => !cache.has(cacheKey(t)));
    if (missing.length === 0) return;
    let alive = true;
    const timer = window.setTimeout(() => {
      for (const t of missing) {
        void load(cacheKey(t), () => recorderTrackWaveform(t.id)).then(() => {
          if (alive) setWaves(fromCache());
        });
      }
    }, SETTLE_MS);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
    // `tracks` is captured through `key`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, ready]);
  return waves;
};
