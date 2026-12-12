import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button } from '../../../shared/ui/Button';
import { CenterSpinner } from '../../../shared/ui/CenterSpinner';
import { Cheatsheet } from '../../../shared/ui/Cheatsheet';
import { ConfirmDialog } from '../../../shared/ui/ConfirmDialog';
import { IconButton } from '../../../shared/ui/IconButton';
import { useFocusTrap } from '../../../shared/ui/useFocusTrap';
import { MicIcon, PlayIcon, RedoIcon, UndoIcon } from '../../../shared/ui/icons';
import { recorderStreamUrlAt, recorderTrim } from '../api';
import { FRAME_SEC, PLAYER_MIRROR_KEY, SHOW_REFERENCE_KEY, type Recording } from '../recorder.constants';
import { containedRect, formatPreciseTime } from '../recorder.utils';
import { useBackingWaves, useMediaLanes, useTakeTracks } from '../hooks/useTakeTracks';
import { AddTrackMenu, importMediaFiles } from './AddTrackMenu';
import { ClipInspector } from './ClipInspector';
import { clipMenuItems } from './clipMenu';
import { MediaBin } from './MediaBin';
import { readFlag, toggleFullscreenOf, writeFlag } from './prefs';
import type { TrackActions } from './TrackTitle';
import { CropFrame } from '../components/CropFrame';
import { CropCard, RenderCard, TrimCard } from './EditorPanels';
import { EditorHeader } from './EditorHeader';
import { EditorLanes, type LanesControl } from './EditorLanes';
import { editorShortcuts } from './editorShortcuts';
import { editorKeyHandlers } from './takeEditorKeys';
import { createPlayhead } from './playhead';
import { editPoints, stepEditPoint } from './snap';
import { Transport } from './transport';
import { TransportBar, type Speed } from './TransportBar';
import { useAvSync, type Resume } from './useAvSync';
import { useClipEditing } from './useClipEditing';
import { useCrop } from './useCrop';
import { useEditorKeys } from './useEditorKeys';
import { useMeters } from './useMeters';
import { corsUsable, markCorsRefused, usePreviewEngine } from './usePreviewEngine';
import { pictureFilter } from './previewEngine';
import { boundsOf, useTimeline } from './useTimeline';
import { useEditorHistory } from './useEditorHistory';
import { TrackFxButton, TrackFxDrawer } from './TrackFx';
import { useTrackFx } from './useTrackFx';
import type { CropSnapshot } from './useCrop';
import type { TrackPatch } from './MixerControls';
import {
  layoutEdited,
  programmeEndMs,
  REF_TRACK,
  sameTimeline,
  type Timeline,
  type TimelineOp,
} from './timeline.types';

/** Shuttle (L pressed again while playing): 1× (the speed control) → 2× → 4×. */
const SHUTTLE = [1, 2, 4];

/** Regions this close to the take's edges count as "the whole take". */
const EDGE_EPS_SEC = 0.01;
const MIN_REGION_SEC = 0.1;

type Region = { start: number; end: number };

/** What undo / redo restore: everything the editor changes without
 *  rewriting the file. */
type Snapshot = { doc: Timeline | null; pending: number; region: Region | null; crop: CropSnapshot };

const sameSnapshot = (a: Snapshot, b: Snapshot): boolean =>
  a.pending === b.pending &&
  a.region?.start === b.region?.start &&
  a.region?.end === b.region?.end &&
  a.crop.aspect === b.crop.aspect &&
  a.crop.zoom === b.crop.zoom &&
  a.crop.center.x === b.crop.center.x &&
  a.crop.center.y === b.crop.center.y &&
  (a.doc === b.doc || (a.doc !== null && b.doc !== null && sameTimeline(a.doc, b.doc)));

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export type TakeEditorProps = {
  rec: Recording;
  /** Bumped by the parent whenever the file was rewritten in place. */
  revision: number;
  onClose: () => void;
  /** Neighbouring takes; undefined at the ends of the list. */
  onPrev?: () => void;
  onNext?: () => void;
  onToggleFavorite: () => void;
  onRename: (name: string) => void;
  /** The file was rewritten (trim / A/V sync) — replace the take, bump revision. */
  onEdited: (updated: Recording) => void;
  /** A new take was derived from this one (crop / render) — add it to the list. */
  onCreated: (created: Recording) => void;
  /** Switch the editor to another take. */
  onOpenTake: (id: string) => void;
};

/** Full-popup editor for any take (video or audio): frame-accurate transport,
 *  loop / trim region, slowed practice playback, crop, the A/V sync
 *  calibrator — and a non-destructive clip editor + mixer over a persisted
 *  timeline (V1, A1, the reference mic, one track per backing lane, master)
 *  heard live through Web Audio and rendered to a new take. The transport
 *  clock is the EDIT's time (`Transport`); the preview follows it clip by
 *  clip. */
export const TakeEditor = ({
  rec,
  revision,
  onClose,
  onPrev,
  onNext,
  onToggleFavorite,
  onRename,
  onEdited,
  onCreated,
  onOpenTake,
}: TakeEditorProps) => {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  useFocusTrap(panelRef, true, { initialFocus: stageRef });

  const [videoEl, setVideoEl] = useState<HTMLVideoElement | null>(null);
  /** Extra picture layers (other video tracks, imported video) — filled by
   *  the preview engine, never by React. */
  const [pictureHost, setPictureHost] = useState<HTMLDivElement | null>(null);
  const bindVideo = useCallback((el: HTMLVideoElement | null) => {
    videoRef.current = el;
    setVideoEl(el);
  }, []);
  /** Load streams with CORS so Web Audio may read them (see `usePreviewEngine`). */
  const [graph, setGraph] = useState(corsUsable);
  const corsSuspectRef = useRef(false);
  /** Bumped to remount the <video> (CORS fallback, audio context rebuilt). */
  const [mount, setMount] = useState(0);

  const [url, setUrl] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
  const [shuttle, setShuttle] = useState(0);
  const [pictureGap, setPictureGap] = useState(false);
  const [mediaDuration, setMediaDuration] = useState<number | null>(null);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [speed, setSpeed] = useState<Speed>('1');
  const [mirror, setMirror] = useState(() => readFlag(PLAYER_MIRROR_KEY));
  const [region, setRegion] = useState<Region | null>(null);
  const [loop, setLoop] = useState(false);
  const [trimAsk, setTrimAsk] = useState(false);
  const [trimBusy, setTrimBusy] = useState(false);
  const [trimError, setTrimError] = useState<string | null>(null);
  const [videoDims, setVideoDims] = useState<{ w: number; h: number } | null>(null);
  const [showReference, setShowReference] = useState(() => readFlag(SHOW_REFERENCE_KEY));
  const [sheetOpen, setSheetOpen] = useState(false);
  /** Filmstrip frames per second of source the lanes' zoom wants. */
  const [filmDensity, setFilmDensity] = useState(0.5);
  const playhead = useMemo(createPlayhead, []);
  const transport = useMemo(() => new Transport(playhead), [playhead]);
  useEffect(() => transport.subscribe(setPlaying), [transport]);
  useEffect(() => () => transport.pause(), [transport]);
  const lanesControl = useRef<LanesControl | null>(null);

  // A different take was opened (prev / next): reset per-take state.
  const [shownId, setShownId] = useState(rec.id);
  if (shownId !== rec.id) {
    setShownId(rec.id);
    setRegion(null);
    setTrimError(null);
    setMediaDuration(null);
    setVideoDims(null);
  }

  /** Length of the take's file (s). */
  const takeSec =
    mediaDuration !== null && Number.isFinite(mediaDuration) && mediaDuration > 0
      ? mediaDuration
      : rec.duration_ms / 1000;
  const rate = SHUTTLE[shuttle] > 1 ? SHUTTLE[shuttle] : Number(speed);
  const isVideo = rec.has_video;
  const hasReference = rec.has_reference === true;

  // Where to land once the (re)loaded media is ready — start of a newly
  // opened take, or the old position after an in-place edit / remount.
  const resumeRef = useRef<Resume | null>({ t: 0, play: true });
  const recIdRef = useRef(rec.id);
  useEffect(() => {
    if (recIdRef.current !== rec.id) {
      transport.pause();
      transport.seek(0);
      resumeRef.current = { t: 0, play: true };
    }
    recIdRef.current = rec.id;
  }, [rec.id, transport]);
  /** Stop the clock and say where it was — resumed once the media reloads. */
  const hold = useCallback((): Resume => {
    const r = { t: transport.now(), play: transport.isPlaying() };
    transport.pause();
    return r;
  }, [transport]);
  const isCurrent = useCallback((id: string) => recIdRef.current === id, []);

  useEffect(() => {
    let alive = true;
    setLoadError(null);
    recorderStreamUrlAt(rec.file_path, revision)
      .then((u) => {
        if (alive) setUrl(u);
      })
      .catch((e) => {
        if (alive) setLoadError(String(e));
      });
    return () => {
      alive = false;
    };
  }, [rec.file_path, revision]);

  // ---- timeline + mixer ----

  // Undo / redo cover every edit that doesn't rewrite the file (see
  // `useEditorHistory` below); hooks declared before it reach it through
  // these refs.
  const recordRef = useRef<(coalesce?: string) => void>(() => {});
  const record = useCallback((coalesce?: string) => recordRef.current(coalesce), []);
  const externalRef = useRef<(prev: Timeline) => void>(() => {});
  const timeline = useTimeline(
    rec.id,
    useCallback((prev: Timeline) => externalRef.current(prev), []),
  );
  const doc = timeline.view?.doc ?? null;
  const media = timeline.view?.media;
  const bounds = useMemo(() => boundsOf(media ?? []), [media]);
  /** The programme: where the edit ends (s). */
  const duration = doc ? programmeEndMs(doc, takeSec * 1000) / 1000 : takeSec;
  // A trim / A/V shift moved the clock (the stored document was rebased), or
  // a backing lane was added / removed: refetch. Skips the first render —
  // `useTimeline` fetches on its own.
  const laneKey = (rec.tracks ?? []).map((t) => t.id).join(',');
  const seenRef = useRef({ id: rec.id, revision, laneKey });
  useEffect(() => {
    const seen = seenRef.current;
    seenRef.current = { id: rec.id, revision, laneKey };
    if (seen.id !== rec.id) return;
    if (seen.revision !== revision) {
      // The file was rewritten: every snapshot describes the old clock.
      clearHistoryRef.current();
      timeline.reload();
    } else if (seen.laneKey !== laneKey) timeline.reload();
    // Only on file rewrites / lane-set changes of the same take.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rec.id, revision, laneKey]);

  const clearHistoryRef = useRef<() => void>(() => {});
  const sync = useAvSync({ rec, hold, resumeRef, isCurrent, onEdited, blocked: trimBusy, record });

  const remount = useCallback(() => {
    resumeRef.current = hold();
    setMount((m) => m + 1);
  }, [hold]);

  const trackFx = useTrackFx(rec.id);
  const [fxTrack, setFxTrack] = useState<string | null>(null);
  const closeFx = useCallback(() => setFxTrack(null), []);
  // A live audition and the editor's own playback never run together.
  const { stopAudition } = trackFx;
  useEffect(() => {
    if (playing) stopAudition();
  }, [playing, stopAudition]);

  const { engineRef, mode } = usePreviewEngine({
    video: videoEl,
    graph,
    doc,
    media: timeline.view?.media ?? [],
    takeUrl: url,
    deltaSec: (sync.pending - sync.applied) / 1000,
    frozen: trackFx.frozen,
    monitorLevel: volume,
    monitorMuted: muted,
    playing,
    onContextLost: remount,
    transport,
    onPictureGap: setPictureGap,
    onPictureFade: (b) => {
      if (videoRef.current) videoRef.current.style.filter = pictureFilter(b);
    },
    pictureHost,
  });
  const meters = useMeters(engineRef, playing && mode === 'graph');

  const refTrack = doc?.tracks.find((t) => t.id === REF_TRACK);
  const refInMix = refTrack !== undefined && (!refTrack.muted || refTrack.solo);
  const tracks = useTakeTracks({
    id: rec.id,
    revision,
    durationMs: rec.duration_ms,
    hasVideo: rec.has_video,
    // The reference lane shows on audio takes, on demand on video takes, and
    // whenever it is part of the mix — its peaks load only then.
    withReference: hasReference && (showReference || !isVideo || refInMix),
    ready: url !== null,
    filmDensity,
  });
  const laneWaves = useBackingWaves(rec.tracks ?? [], url !== null);
  const mediaLanes = useMediaLanes(media ?? [], url !== null, filmDensity);
  const mediaSec = (id: string) => (media?.find((m) => m.id === id)?.duration_ms ?? 0) / 1000;
  const [importError, setImportError] = useState<string | null>(null);

  const edit = (ops: TimelineOp[], coalesce?: string) => {
    record(coalesce);
    timeline.apply(ops);
  };

  const onTrackChange = (track: string, patch: TrackPatch, coalesce?: string) =>
    edit([{ op: 'set_track', track, ...patch }], coalesce);
  const onMasterChange = (patch: { gain_db?: number; muted?: boolean }, coalesce?: string) =>
    edit([{ op: 'set_master', ...patch }], coalesce);
  const placeOf = (trackId: string) => {
    const kind = doc?.tracks.find((t) => t.id === trackId)?.kind;
    const same = doc?.tracks.filter((t) => t.kind === kind) ?? [];
    return { index: same.findIndex((t) => t.id === trackId), count: same.length };
  };

  /** One frame of THIS take (its own rate once the filmstrip reports it). */
  const frameSec = tracks.filmstrip?.fps ? 1 / tracks.filmstrip.fps : FRAME_SEC;
  const frameMs = frameSec * 1000;

  // ---- transport ----

  const seek = useCallback((t: number) => transport.seek(clamp(t, 0, duration)), [duration, transport]);
  const togglePlay = useCallback(() => transport.toggle(), [transport]);

  const stepFrame = useCallback(
    (dir: 1 | -1) => {
      transport.pause();
      seek(transport.now() + dir * frameSec);
    },
    [seek, frameSec, transport],
  );

  const skip = useCallback((sec: number) => seek(transport.now() + sec), [seek, transport]);

  const clips = useClipEditing({ doc, edit, now: () => transport.now(), seek });
  // Another take: nothing selected.
  const clearSelection = clips.clear;
  useEffect(() => clearSelection(), [rec.id, clearSelection]);

  useEffect(() => transport.setEnd(duration), [transport, duration]);
  useEffect(() => transport.setLoop(loop, region), [transport, loop, region]);
  useEffect(() => transport.setRate(rate), [transport, rate]);
  // Any stop ends the shuttle.
  useEffect(() => {
    if (!playing) setShuttle(0);
  }, [playing]);

  const readVideoDims = () => {
    const v = videoRef.current;
    if (v && v.videoWidth > 0 && v.videoHeight > 0) {
      setVideoDims((d) => (d && d.w === v.videoWidth && d.h === v.videoHeight ? d : { w: v.videoWidth, h: v.videoHeight }));
    }
  };

  const onLoadedMetadata = () => {
    const v = videoRef.current;
    if (!v) return;
    // It plays without CORS but failed with it: remember for the session
    // (a genuinely broken file fails both ways and changes nothing).
    if (corsSuspectRef.current && !graph) markCorsRefused();
    corsSuspectRef.current = false;
    readVideoDims();
    setMediaDuration(v.duration);
    const resume = resumeRef.current;
    resumeRef.current = null;
    if (!resume) return;
    transport.seek(resume.t);
    if (resume.play) transport.play();
  };

  const onVideoError = () => {
    // WKWebView may refuse a loopback stream requested with CORS: fall back
    // to plain playback (no Web Audio mixer) for the rest of the session.
    if (graph) {
      corsSuspectRef.current = true;
      remount();
      setGraph(false);
      return;
    }
    setLoadError('the file could not be decoded');
  };

  // ---- loop / trim region ----

  const setIn = useCallback(() => {
    const t = transport.now();
    record();
    setRegion((r) => {
      const end = r && t < r.end - MIN_REGION_SEC ? r.end : duration;
      return end - t >= MIN_REGION_SEC ? { start: t, end } : r;
    });
  }, [duration, transport, record]);

  const setOut = useCallback(() => {
    const t = transport.now();
    record();
    setRegion((r) => {
      const start = r && t > r.start + MIN_REGION_SEC ? r.start : 0;
      return t - start >= MIN_REGION_SEC ? { start, end: t } : r;
    });
  }, [transport, record]);

  const partial = region && (region.start > EDGE_EPS_SEC || region.end < duration - EDGE_EPS_SEC) ? region : null;
  const canTrim = partial !== null && !trimBusy && !sync.busy;
  // The file trim takes its region in edit time — the file's own time only
  // while the take's clips keep their default layout (`layout_edited`).
  const trimBlocked =
    doc && layoutEdited(doc, isVideo, rec.duration_ms)
      ? 'The timeline was edited — Trim cuts the file in its own time. Render the edit as a new take, or reset the timeline first.'
      : null;

  const doTrim = async () => {
    setTrimAsk(false);
    const r = region;
    if (!r) return;
    const { t, play: wasPlaying } = hold();
    const id = rec.id;
    setTrimBusy(true);
    setTrimError(null);
    try {
      const updated = await recorderTrim(id, Math.round(r.start * 1000), Math.round(r.end * 1000));
      if (isCurrent(id)) {
        resumeRef.current = { t: clamp(t - r.start, 0, r.end - r.start), play: wasPlaying };
        setRegion(null);
      }
      onEdited(updated);
    } catch (e) {
      if (isCurrent(id)) setTrimError(String(e));
    } finally {
      setTrimBusy(false);
    }
  };

  // ---- crop / view ----

  const crop = useCrop({ rec, stageRef, videoDims, mirror, window: partial, isCurrent, onCreated, record });

  // ---- undo / redo ----

  const snapRef = useRef<Snapshot>({ doc, pending: sync.pending, region, crop: crop.snapshot });
  snapRef.current = { doc, pending: sync.pending, region, crop: crop.snapshot };
  const history = useEditorHistory<Snapshot>(
    () => snapRef.current,
    (s) => {
      if (s.doc) timeline.put(s.doc);
      sync.restore(s.pending);
      setRegion(s.region);
      crop.restore(s.crop);
    },
    sameSnapshot,
  );
  recordRef.current = history.record;
  clearHistoryRef.current = history.clear;
  externalRef.current = (prev) => history.push({ ...snapRef.current, doc: prev });
  // Another take: a fresh history.
  const historyTake = useRef(rec.id);
  useEffect(() => {
    if (historyTake.current !== rec.id) history.clear();
    historyTake.current = rec.id;
  }, [rec.id, history.clear]);

  const toggleReference = useCallback(() => {
    setShowReference((on) => {
      writeFlag(SHOW_REFERENCE_KEY, !on);
      return !on;
    });
  }, []);

  const toggleMirror = useCallback(() => {
    setMirror((m) => {
      writeFlag(PLAYER_MIRROR_KEY, !m);
      return !m;
    });
  }, []);

  const toggleFullscreen = useCallback(() => toggleFullscreenOf(stageRef.current), []);

  // ---- keyboard ----

  const locked = trimBusy || sync.busy;
  const zoom = (factor: number) => lanesControl.current?.zoom(factor);
  const fit = () => lanesControl.current?.fit();
  const jumpEdit = (dir: 1 | -1) => {
    if (!doc) return;
    const t = stepEditPoint(editPoints(doc, duration), transport.now(), dir);
    if (t !== null) seek(t);
  };
  useEditorKeys({
    suspended: trimAsk || fxTrack !== null,
    root: panelRef,
    sheetOpen,
    closeSheet: () => setSheetOpen(false),
    onUndo: history.undo,
    onRedo: history.redo,
    ...editorKeyHandlers({
      sync,
      crop,
      clips,
      transport,
      region,
      setRegion,
      duration,
      locked,
      isVideo,
      frameMs,
      shuttleSteps: SHUTTLE.length,
      setShuttle,
      setLoop,
      setMuted,
      onClose,
      onPrev,
      onNext,
      openSheet: () => setSheetOpen(true),
      togglePlay,
      skip,
      stepFrame,
      jumpEdit,
      seek,
      setIn,
      setOut,
      zoom,
      fit,
      toggleFullscreen,
    }),
  });

  const editing = locked;
  const trackActions: TrackActions = {
    onRename: (track, name) => edit([{ op: 'set_track', track, name }]),
    onMove: (track, delta) => edit([{ op: 'move_track', track, to_index: Math.max(0, placeOf(track).index + delta) }]),
    onRemove: (track) => edit([{ op: 'remove_track', track }]),
    placeOf,
    locked: editing,
  };

  const mixerActions = (
    <>
      <IconButton onClick={history.undo} disabled={!history.canUndo} title="Undo (⌘Z / Ctrl+Z)" tooltipSide="top">
        <UndoIcon size={14} />
      </IconButton>
      <IconButton onClick={history.redo} disabled={!history.canRedo} title="Redo (⇧⌘Z / Ctrl+Shift+Z / Ctrl+Y)" tooltipSide="top">
        <RedoIcon size={14} />
      </IconButton>
      <Button
        size="sm"
        onClick={() => {
          record();
          void timeline.reset();
        }}
        disabled={!timeline.view?.stored}
        title="Back to the take as recorded: unity levels, centred, reference muted (undoable)"
      >
        Reset mix
      </Button>
      <AddTrackMenu
        takeId={rec.id}
        disabled={editing || doc === null}
        onEdit={(ops) => edit(ops)}
        at={() => transport.now() * 1000}
        onError={setImportError}
      />
    </>
  );

  return createPortal(
    <div
      ref={panelRef}
      role="dialog"
      aria-modal="true"
      aria-label={`${isVideo ? 'Video' : 'Audio'} take: ${rec.name}`}
      className="take-player stash-fade-in fixed inset-0 z-[60] flex flex-col gap-(--sp-gap) p-(--sp-canvas) max-md:overflow-y-auto"
    >
      <EditorHeader
        rec={rec}
        onClose={onClose}
        onPrev={onPrev}
        onNext={onNext}
        onToggleFavorite={onToggleFavorite}
        onRename={onRename}
      />

      {/* Stage + side panel. Phone (fixed overlay → viewport variants): the
          stage becomes a 16:9 block, the tools stack under it and the whole
          overlay scrolls. */}
      <div className="flex min-h-0 flex-1 gap-(--sp-gap) max-md:flex-none max-md:flex-col">
        <div
          ref={stageRef}
          tabIndex={-1}
          className={`take-stage relative min-w-0 flex-1 overflow-hidden rounded-(--r-card) outline-none max-md:flex-none ${
            isVideo ? 'max-md:aspect-video' : 'take-stage-audio max-md:h-24'
          }`}
        >
          {loadError ? (
            <div className="flex h-full items-center justify-center px-6 text-center text-meta text-[color:var(--color-danger-fg)]">
              Can&rsquo;t play this take: {loadError}
            </div>
          ) : !url ? (
            <CenterSpinner />
          ) : (
            <>
              {!isVideo && (
                // An audio file plays through the same element; nothing to
                // see until a picture is placed on a video track.
                <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 t-tertiary">
                  <MicIcon size={28} />
                  <span className="text-meta">Audio take{hasReference ? ' · reference mic below' : ''}</span>
                </div>
              )}
              {/* The picture stack (own stacking context): the take's <video>
                  at V1's place, imported / other video tracks as engine-made
                  layers. A gap in V1 hides it — black, or what's below. */}
              <div ref={setPictureHost} className="take-pictures absolute inset-0 isolate" onClick={togglePlay}>
                <video
                  key={`${url}#${mount}`}
                  ref={bindVideo}
                  src={url}
                  crossOrigin={graph ? 'anonymous' : undefined}
                  playsInline
                  preload="auto"
                  className={`relative block h-full w-full object-contain ${mirror ? '-scale-x-100' : ''}`}
                  style={isVideo && pictureGap ? { visibility: 'hidden' } : undefined}
                  onLoadedMetadata={onLoadedMetadata}
                  onLoadedData={readVideoDims}
                  onDurationChange={(e) => setMediaDuration(e.currentTarget.duration)}
                  onError={onVideoError}
                />
              </div>
            </>
          )}
          {crop.on && url && !loadError && crop.displayRect && videoDims && crop.stageSize && (
            <CropFrame
              box={containedRect(crop.stageSize.w, crop.stageSize.h, videoDims.w, videoDims.h)}
              rect={crop.displayRect}
              onMoveTo={crop.moveTo}
            />
          )}
          {url && !playing && !loadError && !crop.on && (
            <div className="take-stage-glyph pointer-events-none absolute inset-0 flex items-center justify-center" aria-hidden>
              <span className="recorder-scrim flex h-12 w-12 items-center justify-center rounded-full">
                <PlayIcon size={20} />
              </span>
            </div>
          )}
          {editing && (
            <div className="recorder-scrim absolute inset-0 flex items-center justify-center">
              <CenterSpinner />
            </div>
          )}
        </div>

        <aside
          className="flex w-[280px] shrink-0 flex-col gap-(--sp-gap) overflow-y-auto max-md:w-full max-md:overflow-visible"
          aria-label="Take tools"
        >
          <TrimCard
            region={region}
            onSetIn={setIn}
            onSetOut={setOut}
            onClear={() => {
              record();
              setRegion(null);
            }}
            canTrim={canTrim}
            busy={trimBusy}
            error={trimError}
            onTrim={() => setTrimAsk(true)}
            blocked={trimBlocked}
          />
          {clips.inspected && (
            <ClipInspector
              clip={clips.inspected.clip}
              linked={clips.inspected.linked}
              disabled={editing}
              onEdit={edit}
            />
          )}
          {doc && (
            <MediaBin
              takeId={rec.id}
              media={media ?? []}
              doc={doc}
              disabled={editing}
              at={() => transport.now() * 1000}
              onEdit={(ops) => edit(ops)}
              onError={setImportError}
            />
          )}
          {isVideo && <CropCard crop={crop} disabled={editing} onOpenTake={onOpenTake} />}
          <RenderCard rec={rec} disabled={editing || doc === null} onCreated={onCreated} onOpenTake={onOpenTake} />
        </aside>
      </div>

      {/* Tracks (ruler + region, picture, one lane per audio track with its
          mixer header, master) + transport share one card under the stage. */}
      <div className="take-deck shrink-0 flex flex-col gap-2 rounded-(--r-card) px-(--sp-card) py-3">
        {doc ? (
          <EditorLanes
            duration={duration}
            takeSec={takeSec}
            playhead={playhead}
            region={region}
            loop={loop}
            onSeek={seek}
            onRegionChange={(start, end) => {
              record('region');
              setRegion({ start, end });
            }}
            hasVideo={isVideo}
            videoAspect={videoDims ? videoDims.w / videoDims.h : null}
            frameSec={frameSec}
            applied={sync.applied}
            pending={sync.pending}
            onPendingChange={sync.change}
            audio={tracks.audio}
            filmstrip={tracks.filmstrip}
            reference={tracks.reference}
            hasReference={hasReference}
            showReference={showReference}
            onToggleReference={toggleReference}
            onAutoSync={() => void sync.autoSync()}
            autoBusy={sync.autoBusy}
            hint={
              sync.error
                ? `Couldn’t apply: ${sync.error}`
                : importError
                  ? `Couldn’t import: ${importError}`
                  : timeline.error
                    ? `Mixer: ${timeline.error}`
                    : sync.hint
            }
            onApply={() => void sync.apply()}
            onCancel={sync.cancel}
            applyBusy={sync.busy}
            locked={editing}
            doc={doc}
            bounds={bounds}
            laneWaves={laneWaves}
            mediaWaves={mediaLanes.waves}
            mediaStrips={mediaLanes.strips}
            mediaSec={mediaSec}
            trackActions={trackActions}
            onTrackChange={onTrackChange}
            onMasterChange={onMasterChange}
            onEdit={(ops) => edit(ops)}
            tool={clips.tool}
            onTool={clips.setTool}
            snap={clips.snap}
            onSnap={clips.toggleSnap}
            selection={clips.selection}
            onSelect={clips.setSelection}
            controlRef={lanesControl}
            meters={mode === 'graph' ? meters : null}
            toolbarExtra={mixerActions}
            trackExtra={(t) =>
              t.kind === 'audio' ? <TrackFxButton track={t} fx={trackFx} onOpen={() => setFxTrack(t.id)} /> : null
            }
            clipMenu={(id) =>
              clipMenuItems(doc, id, clips, {
                now: transport.now(),
                locked: editing,
                onRegion: (start, end) => {
                  record();
                  setRegion({ start, end });
                },
              })
            }
            onImport={(paths, atMs, track) => {
              setImportError(null);
              void importMediaFiles(rec.id, paths, atMs, track).then(setImportError);
            }}
            onFilmDensity={setFilmDensity}
          />
        ) : (
          <div className="flex h-24 items-center justify-center">
            {timeline.error ? (
              <span className="text-meta text-[color:var(--color-danger-fg)]">Couldn&rsquo;t load the timeline: {timeline.error}</span>
            ) : (
              <CenterSpinner />
            )}
          </div>
        )}

        <TransportBar
          playing={playing}
          onToggle={togglePlay}
          onStep={stepFrame}
          onSkip={skip}
          playhead={playhead}
          duration={duration}
          loop={loop}
          hasRegion={region !== null}
          onLoop={() => setLoop((l) => !l)}
          speed={speed}
          onSpeed={setSpeed}
          muted={muted}
          onMute={() => setMuted((m) => !m)}
          volume={volume}
          onVolume={setVolume}
          isVideo={isVideo}
          mirror={mirror}
          onMirror={toggleMirror}
          onFullscreen={toggleFullscreen}
          onHelp={() => setSheetOpen(true)}
        />
      </div>

      <ConfirmDialog
        open={trimAsk}
        title="Trim this take?"
        description={
          region
            ? `Keeps ${formatPreciseTime(region.start)} → ${formatPreciseTime(
                region.end,
              )} and discards the rest. The file is rewritten — this can't be undone. Mixer settings stay.`
            : undefined
        }
        confirmLabel="Trim"
        tone="danger"
        onConfirm={() => void doTrim()}
        onCancel={() => setTrimAsk(false)}
      />
      <TrackFxDrawer
        track={doc?.tracks.find((t) => t.id === fxTrack && t.kind === 'audio') ?? null}
        fx={trackFx}
        onEdit={(ops) => edit(ops)}
        locked={editing}
        loop={region}
        onAudition={(track) => {
          transport.pause();
          const loopMs = region ? { fromMs: region.start * 1000, toMs: region.end * 1000 } : undefined;
          trackFx.audition(track, transport.now() * 1000, loopMs);
        }}
        onClose={closeFx}
      />
      <Cheatsheet open={sheetOpen} onClose={() => setSheetOpen(false)} groups={editorShortcuts(isVideo)} />
    </div>,
    document.body,
  );
};
