import { useEffect, useRef, useState } from 'react';
import {
  recorderFilmstrip,
  recorderMediaFilmstrip,
  recorderMediaWaveform,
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

/** `undefined` = loading, `null` = unavailable. `family`: while a new key
 *  of the same family loads (a denser filmstrip after a zoom), the last
 *  value stays up instead of a skeleton. */
const useTrack = <T,>(key: string | null, fetch: () => Promise<T>, family?: string): T | null | undefined => {
  const [value, setValue] = useState<T | null | undefined>(() =>
    key && cache.has(key) ? (cache.get(key) as T | null) : undefined,
  );
  const shownFamily = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!key) {
      setValue(undefined);
      return;
    }
    const keep = family !== undefined && family === shownFamily.current;
    shownFamily.current = family;
    if (cache.has(key)) {
      setValue(cache.get(key) as T | null);
      return;
    }
    if (!keep) setValue(undefined);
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

/** Frames per filmstrip for `density` frames per second of source (what
 *  the lanes' zoom shows), stepped 12 / 24 / 48 / 96 so zooming reuses the
 *  cache, never more than the backend's 96. */
export const filmstripCount = (durationMs: number, density = 0.5): number => {
  const want = (durationMs / 1000) * density;
  let n = 12;
  while (n < 96 && n < want) n *= 2;
  return n;
};

type Args = {
  id: string;
  revision: number;
  durationMs: number;
  hasVideo: boolean;
  /** Fetch the reference-mic lane (only while it's shown). */
  withReference: boolean;
  /** Hold every request until the player is up. */
  ready: boolean;
  /** Filmstrip frames wanted per second of source (the lanes' zoom). */
  filmDensity?: number;
};

/** Lazily loads the timeline lanes of a take: audio peaks, filmstrip frames
 *  and — only when its lane is visible — the reference-mic peaks. */
export const useTakeTracks = ({ id, revision, durationMs, hasVideo, withReference, ready, filmDensity }: Args) => {
  const base = ready ? `${id}:${revision}` : null;
  const count = filmstripCount(durationMs, filmDensity);
  const audio = useTrack<TrackWaveform>(base && `${base}:audio`, () => recorderWaveform(id, 'audio'));
  const filmstrip = useTrack<TakeFilmstrip>(
    hasVideo && base ? `${base}:fs${count}` : null,
    () => recorderFilmstrip(id, count),
    base ?? undefined,
  );
  const reference = useTrack<TrackWaveform>(withReference && base ? `${base}:ref` : null, () =>
    recorderWaveform(id, 'reference'),
  );
  return { audio, filmstrip, reference };
};

type Keyed<T> = Record<string, T | null | undefined>;

/** One cached load per item: `items` = [result key, cache key, fetch]. */
const useKeyedLoads = <T,>(items: [string, string, () => Promise<T>][], ready: boolean): Keyed<T> => {
  const key = items.map(([k, c]) => `${k}=${c}`).join('|');
  const [values, setValues] = useState<Keyed<T>>({});
  const shown = useRef<Keyed<T>>({});
  useEffect(() => {
    // A result key keeps its last value while a new cache key of it loads
    // (a denser filmstrip after a zoom) — files are immutable per id.
    const fromCache = () => {
      const next: Keyed<T> = {};
      for (const [k, c] of items) next[k] = cache.has(c) ? (cache.get(c) as T | null) : shown.current[k];
      shown.current = next;
      return next;
    };
    setValues(fromCache());
    if (!ready) return;
    const missing = items.filter(([, c]) => !cache.has(c));
    if (missing.length === 0) return;
    let alive = true;
    const timer = window.setTimeout(() => {
      for (const [, c, fetch] of missing) {
        void load(c, fetch).then(() => {
          if (alive) setValues(fromCache());
        });
      }
    }, SETTLE_MS);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
    // `items` is captured through `key`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, ready]);
  return values;
};

/** Peaks of each backing lane, by track id (`undefined` = loading, `null` =
 *  unavailable). Cached per FILE — backing files are immutable and shared
 *  between takes, so a lane copied to another take never decodes twice. */
export const useBackingWaves = (tracks: BackingTrack[], ready: boolean): Keyed<TrackWaveform> =>
  useKeyedLoads<TrackWaveform>(
    tracks.map((t) => [t.id, `bk:${t.file_path}`, () => recorderTrackWaveform(t.id)]),
    ready,
  );

type MediaFile = { id?: string; file_path: string; has_video: boolean; has_audio: boolean; duration_ms: number | null };

/** Peaks and filmstrips of a take's imported media, by media id. Imported
 *  files are immutable, so they are cached per file. */
export const useMediaLanes = (media: MediaFile[], ready: boolean, filmDensity?: number) => {
  const files = media.filter((m): m is MediaFile & { id: string } => Boolean(m.id));
  const waves = useKeyedLoads<TrackWaveform>(
    files.filter((m) => m.has_audio).map((m) => [m.id, `md:${m.file_path}`, () => recorderMediaWaveform(m.id)]),
    ready,
  );
  const strips = useKeyedLoads<TakeFilmstrip>(
    files
      .filter((m) => m.has_video)
      .map((m) => {
        const count = filmstripCount(m.duration_ms ?? 0, filmDensity);
        return [m.id, `mdfs${count}:${m.file_path}`, () => recorderMediaFilmstrip(m.id, count)];
      }),
    ready,
  );
  return { waves, strips };
};
