import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { listen } from '@tauri-apps/api/event';
import {
  recorderStreamUrl,
  recorderTrackFxAuditionStart,
  recorderTrackFxAuditionStop,
  recorderTrackFxCloseEditors,
  recorderTrackFxFreeze,
  recorderTrackFxOpenEditor,
  recorderTrackFxStatus,
} from '../api';
import type { FxHostState, TakeFxStatus, TrackFxAudition, TrackFxStatus } from './timeline.types';

/** A track's wet render as the preview plays it. */
export type FrozenSource = { url: string; lenMs: number };

/** The live audition: which track, where (ms on the timeline), playing or
 *  starting. */
export type AuditionState = { track: string; posMs: number; playing: boolean; starting: boolean };

type Snapshot = {
  host: FxHostState | null;
  tracks: Record<string, TrackFxStatus>;
  open: ReadonlySet<string>;
  /** The host can audition (false = an older host). */
  auditionOk: boolean;
  audition: AuditionState | null;
};

/** Freeze status outside React state: progress ticks (~10 / s while a
 *  track renders) re-render only the FX buttons / drawer subscribed to it,
 *  never the whole editor. */
class FxStatusStore {
  private snap: Snapshot = { host: null, tracks: {}, open: new Set(), auditionOk: true, audition: null };
  private readonly subs = new Set<() => void>();
  get = () => this.snap;
  subscribe = (fn: () => void) => {
    this.subs.add(fn);
    return () => void this.subs.delete(fn);
  };
  set(next: Partial<Snapshot>) {
    this.snap = { ...this.snap, ...next };
    for (const fn of this.subs) fn();
  }
}

export type TrackFxApi = {
  store: FxStatusStore;
  /** Wet files the preview plays, by track id (changes only when a render
   *  lands or goes stale). */
  frozen: Record<string, FrozenSource>;
  /** Render `track` (every stale one when omitted); `force` re-renders. */
  freeze: (track?: string, force?: boolean) => void;
  openEditor: (track: string, slot: string) => void;
  /** Play `track` through its plugins live from `fromMs`, looping `loop`
   *  (else the whole track). */
  audition: (track: string, fromMs: number, loop?: { fromMs: number; toMs: number }) => void;
  stopAudition: () => void;
  error: string | null;
  clearError: () => void;
};

/** One track's freeze status (re-renders only on its changes). */
export const useTrackFxStatus = (store: FxStatusStore, trackId: string): TrackFxStatus | undefined =>
  useSyncExternalStore(store.subscribe, () => store.get().tracks[trackId]);

export const useFxHost = (store: FxStatusStore): FxHostState | null =>
  useSyncExternalStore(store.subscribe, () => store.get().host);

/** The live audition (re-renders ~10 / s while it plays — subscribe only
 *  where its position shows). */
export const useAudition = (store: FxStatusStore): AuditionState | null =>
  useSyncExternalStore(store.subscribe, () => store.get().audition);

export const useAuditionOk = (store: FxStatusStore): boolean =>
  useSyncExternalStore(store.subscribe, () => store.get().auditionOk);

/** Whether the plugin window of `slot` on `track` is open. */
export const useFxWindowOpen = (store: FxStatusStore, track: string, slot: string): boolean =>
  useSyncExternalStore(store.subscribe, () => store.get().open.has(`${track}|${slot}`));

const frozenKey = (tracks: Record<string, TrackFxStatus>) =>
  Object.values(tracks)
    .filter((t) => t.file_path && t.state !== 'none')
    .map((t) => `${t.track_id}=${t.file_path}`)
    .sort()
    .join('|');

/**
 * Track insert chains of the open take: freeze status (`recorder:trackfx`),
 * the wet files the preview swaps in, open plugin windows and the actions.
 * Renders after edits are started by the backend (debounced); a take opened
 * with stale tracks gets them rendered once here. Closing the editor saves
 * and closes its plugin windows.
 */
export const useTrackFx = (takeId: string): TrackFxApi => {
  const store = useMemo(() => new FxStatusStore(), []);
  const [frozen, setFrozen] = useState<Record<string, FrozenSource>>({});
  const [error, setError] = useState<string | null>(null);
  const takeRef = useRef(takeId);
  takeRef.current = takeId;
  const urls = useRef(new Map<string, string>());
  const lastFrozen = useRef('');

  const adopt = useCallback(
    (s: TakeFxStatus) => {
      if (s.recording_id !== takeRef.current) return;
      const tracks = s.partial
        ? { ...store.get().tracks, ...Object.fromEntries(s.tracks.map((t) => [t.track_id, { ...store.get().tracks[t.track_id], ...t }])) }
        : Object.fromEntries(s.tracks.map((t) => [t.track_id, t]));
      store.set(s.partial ? { tracks } : { tracks, host: s.host, auditionOk: s.audition !== false });
      if (s.partial) return;
      const key = frozenKey(tracks);
      if (key === lastFrozen.current) return;
      lastFrozen.current = key;
      const want = Object.values(tracks).filter((t) => t.file_path && t.state !== 'none');
      void Promise.all(
        want.map(async (t) => {
          const path = t.file_path as string;
          let url = urls.current.get(path);
          if (!url) {
            url = await recorderStreamUrl(path);
            urls.current.set(path, url);
          }
          return [t.track_id, { url, lenMs: t.wet_len_ms ?? 0 }] as const;
        }),
      )
        .then((pairs) => {
          if (takeRef.current === s.recording_id && lastFrozen.current === key) setFrozen(Object.fromEntries(pairs));
        })
        .catch(() => {});
    },
    [store],
  );

  // Load on open; render what is stale once (later edits re-render on the
  // backend's own schedule). Save + close plugin windows when leaving.
  useEffect(() => {
    let alive = true;
    store.set({ host: null, tracks: {}, open: new Set(), audition: null });
    lastFrozen.current = '';
    setFrozen({});
    recorderTrackFxStatus(takeId)
      .then((s) => {
        if (!alive) return;
        adopt(s);
        if (s.host === 'ready' && s.tracks.some((t) => t.state === 'stale')) {
          void recorderTrackFxFreeze(takeId).then(adopt).catch(() => {});
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
      void recorderTrackFxCloseEditors(takeId).catch(() => {});
    };
  }, [takeId, adopt, store]);

  useEffect(() => {
    let alive = true;
    const offs: (() => void)[] = [];
    const sub = <T,>(name: string, fn: (p: T) => void) =>
      listen<T>(name, (e) => fn(e.payload))
        .then((off) => (alive ? offs.push(off) : off()))
        .catch(() => {});
    void sub<TakeFxStatus>('recorder:trackfx', adopt);
    void sub<TrackFxAudition>('recorder:trackfx:audition', (p) => {
      if (p.recording_id !== takeRef.current) return;
      const cur = store.get().audition;
      // A late tick of a stopped / replaced audition is ignored.
      if (p.playing && cur?.track !== p.track) return;
      store.set({ audition: p.playing ? { track: p.track, posMs: p.pos_ms, playing: true, starting: false } : null });
    });
    void sub<{ recording_id: string; track: string; slot: string; open: boolean }>('recorder:trackfx:editor', (p) => {
      if (p.recording_id !== takeRef.current) return;
      const open = new Set(store.get().open);
      const k = `${p.track}|${p.slot}`;
      if (p.open) open.add(k);
      else open.delete(k);
      store.set({ open });
    });
    return () => {
      alive = false;
      for (const off of offs) off();
    };
  }, [adopt, store]);

  const freeze = useCallback(
    (track?: string, force?: boolean) => {
      recorderTrackFxFreeze(takeRef.current, track, force)
        .then(adopt)
        .catch((e) => setError(String(e)));
    },
    [adopt],
  );

  const openEditor = useCallback((track: string, slot: string) => {
    recorderTrackFxOpenEditor(takeRef.current, track, slot).catch((e) => setError(String(e)));
  }, []);

  const audition = useCallback((track: string, fromMs: number, loop?: { fromMs: number; toMs: number }) => {
    store.set({ audition: { track, posMs: fromMs, playing: false, starting: true } });
    recorderTrackFxAuditionStart(takeRef.current, track, fromMs, loop).catch((e) => {
      if (store.get().audition?.track === track) store.set({ audition: null });
      const msg = String(e);
      // An older host: the drawer offers the update.
      if (msg.includes('too old for live audition')) store.set({ auditionOk: false });
      else setError(msg);
    });
  }, [store]);

  const stopAudition = useCallback(() => {
    if (!store.get().audition) return;
    store.set({ audition: null });
    recorderTrackFxAuditionStop(takeRef.current).catch(() => {});
  }, [store]);

  return { store, frozen, freeze, openEditor, audition, stopAudition, error, clearError: () => setError(null) };
};
