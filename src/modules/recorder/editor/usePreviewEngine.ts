import { useEffect, useRef, useState } from 'react';
import {
  getSharedAudioContext,
  onSharedAudioContextReplaced,
  resumeSharedAudioContext,
} from '../../../shared/audio/sharedAudioContext';
import { useSharedAudioHold } from '../../../shared/audio/useSharedAudioHold';
import { recorderStreamUrl } from '../api';
import { PreviewEngine, type FrozenTrack, type SourceUrls } from './previewEngine';
import type { Transport } from './transport';
import { sourceKey, type MediaItem, type Timeline } from './timeline.types';

/** Set once a stream refused to load with CORS (`crossOrigin`) in this web
 *  view: every later editor goes straight to the direct fallback. */
let corsRefused = false;
export const markCorsRefused = () => {
  corsRefused = true;
};
export const corsUsable = () => !corsRefused;

type Args = {
  /** The take's <video> once mounted. */
  video: HTMLVideoElement | null;
  /** Route through Web Audio (the element was loaded with `crossOrigin`). */
  graph: boolean;
  doc: Timeline | null;
  media: MediaItem[];
  /** The take's stream URL (A1 plays it a second time when it doesn't ride
   *  the <video>: unlinked edits, the A/V-offset preview). */
  takeUrl: string | null;
  /** The timeline clock the engine follows. */
  transport: Transport;
  /** The picture entered / left a gap (show black). */
  onPictureGap: (gap: boolean) => void;
  /** The take picture's brightness (fades from / to black). */
  onPictureFade: (brightness: number) => void;
  /** Where extra picture layers (other video tracks, imported video) go. */
  pictureHost: HTMLElement | null;
  deltaSec: number;
  /** Tracks whose insert chain is frozen (their render replaces the clips). */
  frozen: Record<string, FrozenTrack>;
  monitorLevel: number;
  monitorMuted: boolean;
  playing: boolean;
  /** The shared AudioContext was rebuilt: the <video> must be remounted (its
   *  element source belongs to the dead context). */
  onContextLost: () => void;
};

const keyOf = (m: MediaItem): string | null => (m.kind === 'take' ? null : sourceKey({ kind: m.kind, id: m.id }));

/** Owns the editor's `PreviewEngine` for the life of one <video> element and
 *  keeps it in step with the document, the A/V preview and the monitor; the
 *  engine follows `transport`. */
export const usePreviewEngine = ({
  video,
  graph,
  doc,
  media,
  takeUrl,
  deltaSec,
  frozen,
  monitorLevel,
  monitorMuted,
  playing,
  onContextLost,
  transport,
  onPictureGap,
  onPictureFade,
  pictureHost,
}: Args) => {
  const engineRef = useRef<PreviewEngine | null>(null);
  const [engine, setEngine] = useState<PreviewEngine | null>(null);
  const [urls, setUrls] = useState<SourceUrls>({});
  const lostRef = useRef(onContextLost);
  lostRef.current = onContextLost;
  const gapRef = useRef(onPictureGap);
  gapRef.current = onPictureGap;
  const fadeRef = useRef(onPictureFade);
  fadeRef.current = onPictureFade;

  // Stream URLs of the reference / backing files, keyed by source.
  const mediaKey = media.map((m) => `${m.kind}:${m.id ?? ''}:${m.file_path}`).join('|');
  useEffect(() => {
    let alive = true;
    const wanted = media.filter((m) => keyOf(m) !== null);
    void Promise.all(
      wanted.map((m) =>
        recorderStreamUrl(m.file_path)
          .then((u) => [keyOf(m) as string, u] as const)
          .catch(() => [keyOf(m) as string, null] as const),
      ),
    ).then((pairs) => {
      if (alive) setUrls(Object.fromEntries(pairs));
    });
    return () => {
      alive = false;
    };
    // `media` is captured through `mediaKey`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mediaKey]);

  useEffect(() => {
    if (!video) return;
    let e: PreviewEngine;
    const hooks = { onGap: (g: boolean) => gapRef.current(g), onFade: (b: number) => fadeRef.current(b) };
    try {
      e = new PreviewEngine(video, graph ? getSharedAudioContext() : null, transport, hooks);
    } catch {
      e = new PreviewEngine(video, null, transport, hooks);
    }
    engineRef.current = e;
    setEngine(e);
    const off = e.mode === 'graph' ? onSharedAudioContextReplaced(() => lostRef.current()) : () => {};
    return () => {
      off();
      e.dispose();
      if (engineRef.current === e) engineRef.current = null;
      setEngine(null);
    };
  }, [video, graph, transport]);

  useEffect(() => {
    if (engine && doc) engine.setDoc(doc, { ...urls, take: takeUrl });
  }, [engine, doc, urls, takeUrl]);

  useEffect(() => {
    engine?.setFrozen(frozen);
  }, [engine, frozen]);

  useEffect(() => {
    engine?.setPictureHost(pictureHost);
  }, [engine, pictureHost]);

  useEffect(() => {
    engine?.setDelta(deltaSec);
  }, [engine, deltaSec]);

  useEffect(() => {
    engine?.setMonitor(monitorLevel, monitorMuted);
  }, [engine, monitorLevel, monitorMuted]);

  // The routed element is silent while the context sleeps: hold it awake
  // while playing (and wake it on play).
  const routed = engine?.mode === 'graph';
  useSharedAudioHold('take-editor', playing && routed);
  useEffect(() => {
    if (playing && routed) resumeSharedAudioContext();
  }, [playing, routed]);

  return { engineRef, mode: engine?.mode ?? null };
};
