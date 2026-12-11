import { useCallback, useEffect, useRef, useState } from 'react';
import { emit, listen } from '@tauri-apps/api/event';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { getSessionTempo } from '../../../shared/audio/sessionTempo';
import { withPopupPinned } from '../../../shared/util/withPopupPinned';
import {
  recorderTrackAddWav,
  recorderTrackImport,
  recorderTrackRemove,
  recorderTracks,
  recorderTrackUpdate,
  type BackingPatch,
} from '../api';
import { loadBackingBuffer, prepareBacking, type BackingVoice } from '../backingAudio';
import {
  BACKING_FILE_EXTS,
  DRUMS_BARS_DEFAULT,
  type BackingTrack,
  type DrumsRenderer,
} from '../recorder.constants';

/** `recorder:tracks:remote` — work only the open Recorder can do for the
 *  assistant (rendering a Drums groove). Acked on `…:ack` once done. */
const RELOAD_DEBOUNCE_MS = 200;

type TracksRemote = { action?: 'add_drums'; bars?: number; ack_id?: number | null };

/** What the capture engine needs from the session at REC time. */
export type SessionBacking = {
  /** Any lane at all (muted ones still get snapshotted onto the take). */
  hasTracks: () => boolean;
  /** Decode the audible lanes (cached after the first time). */
  prepare: (ctx: BaseAudioContext) => Promise<BackingVoice[]>;
};

/**
 * The pending session's backing lanes — what plays under the next take.
 * Stored by the backend (so the assistant can edit them with the window
 * closed); this hook mirrors them, refreshing on `recorder:tracks`.
 */
export const useSessionTracks = (renderDrums: DrumsRenderer | undefined) => {
  const [tracks, setTracks] = useState<BackingTrack[]>([]);
  const [busy, setBusy] = useState<'file' | 'drums' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const tracksRef = useRef(tracks);
  tracksRef.current = tracks;

  const reload = useCallback(() => {
    recorderTracks(null)
      .then(setTracks)
      .catch(() => {});
  }, []);

  useEffect(() => {
    reload();
    // Debounced: a dragged gain slider emits a change per step.
    let timer: number | null = null;
    const un = listen<{ recording_id?: string | null }>('recorder:tracks', (e) => {
      if (e.payload?.recording_id) return;
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(reload, RELOAD_DEBOUNCE_MS);
    });
    return () => {
      if (timer !== null) window.clearTimeout(timer);
      void un.then((f) => f()).catch(() => {});
    };
  }, [reload]);

  const addFile = useCallback(async () => {
    setError(null);
    const picked = await withPopupPinned(() =>
      openDialog({
        multiple: false,
        directory: false,
        title: 'Add a backing track',
        filters: [{ name: 'Audio', extensions: BACKING_FILE_EXTS }],
      }),
    ).catch(() => null);
    const path = typeof picked === 'string' ? picked : null;
    if (!path) return;
    setBusy('file');
    try {
      const t = await recorderTrackImport(path);
      setTracks((prev) => [...prev.filter((x) => x.id !== t.id), t]);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(null);
    }
  }, []);

  const renderRef = useRef(renderDrums);
  renderRef.current = renderDrums;

  /** Render the Drums groove at the session tempo (the count-in's) and add
   *  it. Resolves the new lane, throws with a readable message. */
  const addDrums = useCallback(async (bars: number = DRUMS_BARS_DEFAULT): Promise<BackingTrack> => {
    const render = renderRef.current;
    if (!render) throw new Error('The drum machine is not available here.');
    setError(null);
    setBusy('drums');
    try {
      const { wav, durationMs, bpm } = await render({ bars, bpm: getSessionTempo().bpm });
      const t = await recorderTrackAddWav(wav, { kind: 'drums', durationMs, bars, bpm });
      setTracks((prev) => [...prev.filter((x) => x.id !== t.id), t]);
      return t;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setError(msg);
      throw new Error(msg);
    } finally {
      setBusy(null);
    }
  }, []);

  // Assistant: "add a drums groove under the next take". Re-emits share an
  // ack id — only the first runs the render; the ack goes out once it's done.
  const handledRef = useRef(new Map<number, Promise<Record<string, unknown>>>());
  useEffect(() => {
    const un = listen<TracksRemote>('recorder:tracks:remote', (e) => {
      const p = e.payload ?? {};
      if (p.action !== 'add_drums' || typeof p.ack_id !== 'number') return;
      const ackId = p.ack_id;
      if (handledRef.current.has(ackId)) return;
      const job = addDrums(p.bars ?? DRUMS_BARS_DEFAULT)
        .then((t) => ({ name: t.name, id: t.id }))
        .catch((err: unknown) => ({ error: err instanceof Error ? err.message : String(err) }));
      handledRef.current.set(ackId, job);
      void job.then((res) => {
        try {
          void emit('recorder:tracks:remote:ack', { ack_id: ackId, ...res }).catch(() => {});
        } catch {
          // Event bridge unavailable (tests / plain Vite).
        }
        window.setTimeout(() => handledRef.current.delete(ackId), 30_000);
      });
    });
    return () => {
      void un.then((f) => f()).catch(() => {});
    };
  }, [addDrums]);

  /** Optimistic edit; rolls back to the backend's truth on failure. */
  const update = useCallback(
    (id: string, patch: BackingPatch) => {
      setTracks((prev) => prev.map((t) => (t.id === id ? { ...t, ...patch } : t)));
      // The backend's echo arrives via `recorder:tracks` (debounced reload).
      recorderTrackUpdate(id, patch).catch(reload);
    },
    [reload],
  );

  const remove = useCallback(
    (id: string) => {
      setTracks((prev) => prev.filter((t) => t.id !== id));
      recorderTrackRemove(id).catch(reload);
    },
    [reload],
  );

  /** Warm the decode cache (hover on Record) so REC never waits on it. */
  const prefetch = useCallback((ctx: BaseAudioContext) => {
    for (const t of tracksRef.current) {
      if (!t.muted) void loadBackingBuffer(ctx, t.file_path).catch(() => {});
    }
  }, []);

  const backing: SessionBacking = {
    hasTracks: () => tracksRef.current.length > 0,
    prepare: (ctx) => prepareBacking(ctx, tracksRef.current),
  };
  const backingRef = useRef(backing);
  backingRef.current = backing;

  return {
    tracks,
    busy,
    error,
    clearError: () => setError(null),
    addFile,
    addDrums,
    update,
    remove,
    prefetch,
    /** Stable handle for the capture engine. */
    backingRef,
    canRenderDrums: renderDrums !== undefined,
  };
};
