import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { anySoloOf } from '../../../shared/audio/mixPolicy';
import { accent } from '../../../shared/theme/accent';
import { ContextMenu, type ContextMenuItem } from '../../../shared/ui/ContextMenu';
import type { TakeFilmstrip, TrackWaveform } from '../api';
import { AV_OFFSET_LIMIT_MS } from '../recorder.constants';
import { formatPreciseTime } from '../recorder.utils';
import {
  clampView,
  formatOffsetBadge,
  minSpanFor,
  snapOffset,
  tickLabel,
  tickStep,
  ticksIn,
  zoomView,
  type TimelineView,
} from '../tracks.utils';
import type { SourceBounds } from './clipOps';
import { EditorToolbar } from './EditorToolbar';
import { OffsetBadge } from './OffsetBadge';
import { readFlag, writeFlag } from './prefs';
import { editPoints, SNAP_PX, snapTime } from './snap';
import { useMediaDrop } from './useMediaDrop';
import {
  ClickMarker,
  ClipFilmLane,
  ClipWaveLane,
  laneHeights,
  sourceToTimeline,
  type SourceStrip,
  type SourceWave,
} from './lanePaint';
import { MasterStrip, TrackHeader, type TrackPatch } from './MixerControls';
import { TrackTitle, type TrackActions } from './TrackTitle';
import type { MeterBank } from './useMeters';
import type { Playhead } from './playhead';
import { useClipDrag, type EditTool } from './useClipDrag';
import {
  AUDIO_TRACK,
  clipEnd,
  findClip,
  laneIdOf,
  linkGroupOf,
  REF_TRACK,
  trackOrigin,
  type Master,
  type Timeline,
  type TimelineOp,
  type Track,
} from './timeline.types';

/** Smallest IN→OUT span the handles allow (s). */
const MIN_REGION_SEC = 0.1;
/** A press that moves less than this is a click, not a drag (px). */
const DRAG_SLOP_PX = 3;
/** Zoom step of the keys / API. */
export const ZOOM_STEP = 1.5;

type Region = { start: number; end: number };

type Drag =
  | { kind: 'seek' }
  | { kind: 'in' | 'out' }
  | { kind: 'body'; x0: number; t0: number; region: Region; moved: boolean }
  /** ⇧-drag on A1: slip the take's audio against the picture (A/V sync). */
  | { kind: 'audio'; x0: number; origin: number; moved: boolean; clipId: string | null; alt: boolean };

/** Imperative zoom for the editor's keys. */
export type LanesControl = { zoom: (factor: number) => void; fit: () => void };

const TALL_KEY = 'stash.recorder.tallLanes';

type Props = {
  /** Programme length (s). */
  duration: number;
  playhead: Playhead;
  region: Region | null;
  loop: boolean;
  onSeek: (t: number) => void;
  onRegionChange: (start: number, end: number) => void;
  hasVideo: boolean;
  /** width / height of the picture, for filmstrip tiles. */
  videoAspect: number | null;
  /** Length of the take file (s) — what the filmstrip spans. */
  takeSec: number;
  frameSec: number;
  /** Offset baked into the file / being previewed (ms, > 0 = audio later). */
  applied: number;
  pending: number;
  onPendingChange: (ms: number) => void;
  audio: TrackWaveform | null | undefined;
  filmstrip: TakeFilmstrip | null | undefined;
  reference: TrackWaveform | null | undefined;
  hasReference: boolean;
  showReference: boolean;
  onToggleReference: () => void;
  onAutoSync: () => void;
  autoBusy: boolean;
  /** Transient auto-sync outcome / hint, shown in the toolbar. */
  hint: string | null;
  onApply: () => void;
  onCancel: () => void;
  applyBusy: boolean;
  /** A file rewrite is running — edits are frozen. */
  locked: boolean;
  /** The timeline document: one lane per track. */
  doc: Timeline;
  /** Source lengths, for previewing trims exactly as the backend clamps. */
  bounds: SourceBounds;
  /** Peaks of the backing lanes by lane id (undefined = loading). */
  laneWaves: Record<string, TrackWaveform | null | undefined>;
  /** Imported media: peaks / filmstrips by media id, length (s) by id. */
  mediaWaves: Record<string, TrackWaveform | null | undefined>;
  mediaStrips: Record<string, TakeFilmstrip | null | undefined>;
  mediaSec: (id: string) => number;
  /** Rename / reorder / remove tracks. */
  trackActions: TrackActions;
  onTrackChange: (trackId: string, patch: TrackPatch, coalesce?: string) => void;
  onMasterChange: (patch: Partial<Master>, coalesce?: string) => void;
  /** Commit one clip gesture (one undo step). */
  onEdit: (ops: TimelineOp[]) => void;
  tool: EditTool;
  onTool: (tool: EditTool) => void;
  snap: boolean;
  onSnap: () => void;
  selection: ReadonlySet<string>;
  onSelect: (ids: Set<string>) => void;
  controlRef: RefObject<LanesControl | null>;
  /** Null when the preview can't meter (direct fallback). */
  meters: MeterBank | null;
  /** Mixer actions (undo / redo / reset) for the toolbar. */
  toolbarExtra?: ReactNode;
  /** Per-track header addition for sound tracks (the track-FX button). */
  trackExtra?: (t: Track) => ReactNode;
  /** Right-click menu of a clip (it is selected first). */
  clipMenu: (clipId: string) => ContextMenuItem[];
  /** Files dropped on the lanes: place them at `atMs` (on `track`). */
  onImport: (paths: string[], atMs: number, track: string | null) => void;
  /** Filmstrip frames per second of source the zoom shows (tile per tile). */
  onFilmDensity: (perSec: number) => void;
};

/** Premiere-style timeline under the take editor: a time ruler with the loop
 *  / trim region, the picture (V1), then one lane per audio track with its
 *  mixer header (fader, pan, mute / solo, meter) and the master strip. Every
 *  lane shows its clips: select, move (also onto another track of the same
 *  kind), trim the edges, cut with the razor (`useClipDrag`). ⇧-drag on the
 *  take's audio re-syncs it to the picture (snaps to frames, ⌥ frees it).
 *  ⌘-wheel / pinch zooms around the cursor down to single frames, sideways
 *  scroll pans (no bar — the view is virtual, only the visible range is
 *  painted). The playhead moves without React renders (see `playhead.ts`). */
export const EditorLanes = ({
  duration,
  playhead,
  region,
  loop,
  onSeek,
  onRegionChange,
  hasVideo,
  videoAspect,
  takeSec,
  frameSec,
  applied,
  pending,
  onPendingChange,
  audio,
  filmstrip,
  reference,
  hasReference,
  showReference,
  onToggleReference,
  onAutoSync,
  autoBusy,
  hint,
  onApply,
  onCancel,
  applyBusy,
  locked,
  doc,
  bounds,
  laneWaves,
  mediaWaves,
  mediaStrips,
  mediaSec,
  trackActions,
  onTrackChange,
  onMasterChange,
  onEdit,
  tool,
  onTool,
  snap,
  onSnap,
  selection,
  onSelect,
  controlRef,
  meters,
  toolbarExtra,
  trackExtra,
  clipMenu,
  onImport,
  onFilmDensity,
}: Props) => {
  const lanesRef = useRef<HTMLDivElement | null>(null);
  const rulerRef = useRef<HTMLDivElement | null>(null);
  const playheadRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<Drag | null>(null);
  const [width, setWidth] = useState(0);
  const [dragging, setDragging] = useState<Drag['kind'] | null>(null);
  /** Time readout under the ruler — moved by hand, never re-rendered. */
  const hoverRef = useRef<HTMLDivElement | null>(null);
  const [menu, setMenu] = useState<{ clipId: string; x: number; y: number } | null>(null);
  const [tall, setTall] = useState(() => readFlag(TALL_KEY));
  const laneH = laneHeights(tall);
  const toggleTall = () =>
    setTall((on) => {
      writeFlag(TALL_KEY, !on);
      return !on;
    });
  const safeDur = duration > 0 ? duration : 1;
  const minSpan = minSpanFor(width, frameSec);
  const [view, setView] = useState<TimelineView>({ start: 0, span: safeDur });
  const viewRef = useRef(view);
  viewRef.current = view;

  // The programme got longer / shorter (an edit, a trim, another take): a
  // view showing everything keeps showing everything; a zoomed one stays
  // where it is.
  const durRef = useRef(safeDur);
  useEffect(() => {
    const prev = durRef.current;
    durRef.current = safeDur;
    setView((v) => (v.start <= 1e-6 && v.span >= prev - 1e-6 ? { start: 0, span: safeDur } : clampView(v, safeDur, minSpan)));
    // minSpan only matters for the clamp, not as a trigger.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [safeDur]);

  useLayoutEffect(() => {
    const el = lanesRef.current;
    if (!el) return;
    setWidth(el.clientWidth);
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(([entry]) => {
      if (entry) setWidth(entry.contentRect.width);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // ⌘-wheel / pinch zoom, sideways pan. Native and non-passive: React's
  // `onWheel` can't preventDefault, and the popup must not scroll underneath.
  // A plain vertical wheel scrolls the lanes (many tracks).
  const wheelRef = useRef<(e: WheelEvent) => void>(() => {});
  wheelRef.current = (e: WheelEvent) => {
    const el = lanesRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const v = viewRef.current;
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      // Pinch arrives as ctrl+wheel with small deltas — scale it up.
      const factor = Math.exp(e.deltaY * (e.ctrlKey && !e.metaKey ? 0.012 : 0.0025));
      const anchor = v.start + ((e.clientX - rect.left) / Math.max(rect.width, 1)) * v.span;
      setView(zoomView(v, factor, anchor, safeDur, minSpan));
      return;
    }
    const dx = e.shiftKey && e.deltaX === 0 ? e.deltaY : e.deltaX;
    if (Math.abs(dx) <= Math.abs(e.shiftKey ? 0 : e.deltaY)) return;
    e.preventDefault();
    setView(clampView({ start: v.start + (dx / Math.max(rect.width, 1)) * v.span, span: v.span }, safeDur, minSpan));
  };
  useEffect(() => {
    const el = lanesRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => wheelRef.current(e);
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  const fit = useCallback(() => setView({ start: 0, span: safeDur }), [safeDur]);
  // Keys zoom around the playhead (kept in view), else the centre.
  controlRef.current = {
    zoom: (factor) => {
      const v = viewRef.current;
      const t = playhead.get();
      const anchor = t >= v.start && t <= v.start + v.span ? t : v.start + v.span / 2;
      setView(zoomView(v, factor, anchor, safeDur, minSpan));
    },
    fit,
  };

  const pxPerSec = width > 0 ? width / view.span : 0;
  const xOf = (t: number) => (t - view.start) * pxPerSec;
  const inView = (t: number) => t >= view.start && t <= view.start + view.span;

  // Playhead line + ruler value + auto-follow, straight from the clock.
  const placeRef = useRef<(t: number) => void>(() => {});
  placeRef.current = (t: number) => {
    const line = playheadRef.current;
    if (line) {
      const visible = width > 0 && inView(t);
      line.style.display = visible ? '' : 'none';
      if (visible) line.style.transform = `translateX(${xOf(t)}px)`;
    }
    const ruler = rulerRef.current;
    if (ruler) {
      ruler.setAttribute('aria-valuenow', String(Math.round(t * 100) / 100));
      ruler.setAttribute('aria-valuetext', `${formatPreciseTime(t)} of ${formatPreciseTime(duration)}`);
    }
    // Keep the playhead on screen while it plays past the edge.
    const v = viewRef.current;
    if (!dragRef.current && !clip.dragging() && width > 0 && (t < v.start || t > v.start + v.span)) {
      setView(clampView({ start: t - v.span * 0.1, span: v.span }, safeDur, minSpan));
    }
  };
  useEffect(() => playhead.subscribe((t) => placeRef.current(t)), [playhead]);
  useLayoutEffect(() => placeRef.current(playhead.get()), [playhead, view, width, duration]);

  const timeAt = (clientX: number) => {
    const el = lanesRef.current;
    if (!el) return { t: 0, x: 0 };
    const rect = el.getBoundingClientRect();
    const x = Math.min(rect.width, Math.max(0, clientX - rect.left));
    return { t: Math.min(duration, view.start + (rect.width > 0 ? (x / rect.width) * view.span : 0)), x };
  };
  /** A seek target: with Snap on, edit points (clip edges, start, end)
   *  within 8 px pull it. */
  const seekTime = (clientX: number) => {
    const { t } = timeAt(clientX);
    return snap && pxPerSec > 0 ? snapTime(t, editPoints(doc, duration), SNAP_PX / pxPerSec).t : t;
  };

  // ---- sync markers ----

  const deltaSec = (pending - applied) / 1000;
  const previewing = pending !== applied;
  const audioTracks = doc.tracks.filter((t) => t.kind === 'audio');
  const a1 = audioTracks.find((t) => t.id === AUDIO_TRACK);
  const refTrack = audioTracks.find((t) => t.id === REF_TRACK);
  // The reference is a sync aid on video takes: shown on demand, or whenever
  // it is part of the mix.
  const refShown =
    hasReference && refTrack !== undefined && (showReference || !hasVideo || !refTrack.muted || refTrack.solo);
  const refName = hasVideo ? 'Camera mic' : 'Reference mic';
  const clickOf = (t: Track | undefined, kind: string, wave: TrackWaveform | null | undefined, srcStart: number) =>
    t && wave && typeof wave.first_click_ms === 'number'
      ? sourceToTimeline(t, kind, srcStart + wave.first_click_ms / 1000)
      : null;
  const mainAt = clickOf(a1, 'take', audio, (audio?.start_ms ?? 0) / 1000);
  const mainClick = mainAt === null ? null : mainAt + deltaSec;
  const refClick = refShown ? clickOf(refTrack, 'reference', reference, 0) : null;
  const gapMs =
    mainClick !== null && refClick !== null && Math.abs(mainClick - refClick) * 1000 <= AV_OFFSET_LIMIT_MS
      ? (mainClick - refClick) * 1000
      : null;

  // ---- clips ----

  const rowsIn = (y0: number, y1: number): string[] => {
    const out: string[] = [];
    for (const row of lanesRef.current?.querySelectorAll<HTMLElement>('[data-track]') ?? []) {
      const r = row.getBoundingClientRect();
      if (y1 >= r.top && y0 < r.bottom && row.dataset.track) out.push(row.dataset.track);
    }
    return out;
  };
  const trackAt = (clientY: number): string | null => rowsIn(clientY, clientY)[0] ?? null;
  const clip = useClipDrag({
    doc,
    bounds,
    lanesRef,
    view,
    width,
    tool,
    snap,
    selection,
    onSelect,
    onEdit,
    snapExtra: () => [0, playhead.get(), mainClick, refClick],
    trackAt,
    tracksIn: rowsIn,
    onBackgroundClick: (clientX, shift) => {
      if (!shift && selection.size > 0) onSelect(new Set());
      onSeek(seekTime(clientX));
    },
    locked,
  });
  const shown = clip.preview ?? doc;

  const dropping = useMediaDrop({
    targetRef: lanesRef,
    disabled: locked,
    onDrop: (paths, x, y) => {
      const track = trackAt(y);
      onImport(paths, Math.round(timeAt(x).t * 1000), track);
    },
  });

  // ---- region / seek / sync drags ----

  const moveHandle = (kind: 'in' | 'out', t: number) => {
    const start = region?.start ?? 0;
    const end = region?.end ?? duration;
    if (kind === 'in') onRegionChange(Math.max(0, Math.min(t, end - MIN_REGION_SEC)), end);
    else onRegionChange(start, Math.min(duration, Math.max(t, start + MIN_REGION_SEC)));
  };

  const beginDrag = (drag: Drag, e: PointerEvent<HTMLElement>, capture: HTMLElement | null) => {
    if (e.button !== 0 || duration <= 0) return false;
    e.preventDefault();
    e.stopPropagation();
    dragRef.current = drag;
    setDragging(drag.kind);
    capture?.setPointerCapture?.(e.pointerId);
    return true;
  };

  const showHover = (pos: { t: number; x: number } | null) => {
    const el = hoverRef.current;
    if (!el) return;
    el.style.display = pos && duration > 0 ? '' : 'none';
    if (!pos) return;
    el.style.left = `${pos.x}px`;
    el.textContent = formatPreciseTime(pos.t);
  };

  const onMove = (e: PointerEvent<HTMLElement>) => {
    const pos = timeAt(e.clientX);
    showHover(pos);
    const d = dragRef.current;
    if (!d) return;
    switch (d.kind) {
      case 'seek':
        onSeek(seekTime(e.clientX));
        break;
      case 'in':
      case 'out':
        moveHandle(d.kind, pos.t);
        break;
      case 'body': {
        if (!d.moved && Math.abs(e.clientX - d.x0) < DRAG_SLOP_PX) break;
        d.moved = true;
        const len = d.region.end - d.region.start;
        const start = Math.min(duration - len, Math.max(0, d.region.start + (pos.t - d.t0)));
        onRegionChange(start, start + len);
        break;
      }
      case 'audio': {
        if (pxPerSec <= 0) break;
        if (!d.moved && Math.abs(e.clientX - d.x0) < DRAG_SLOP_PX) break;
        d.moved = true;
        const raw = d.origin + ((e.clientX - d.x0) / pxPerSec) * 1000;
        onPendingChange(snapOffset(raw, d.origin, frameSec * 1000, e.altKey, AV_OFFSET_LIMIT_MS));
        break;
      }
    }
  };

  const endDrag = (e: PointerEvent<HTMLElement>) => {
    const d = dragRef.current;
    dragRef.current = null;
    setDragging(null);
    (e.currentTarget as HTMLElement).releasePointerCapture?.(e.pointerId);
    // A press on the region that never moved is a seek.
    if (d?.kind === 'body' && !d.moved) onSeek(seekTime(e.clientX));
    // A ⇧-press on an A1 clip that never moved toggles it in the selection.
    if (d?.kind === 'audio' && !d.moved && d.clipId) clip.toggle(d.clipId, d.alt);
  };

  const startSeek = (e: PointerEvent<HTMLElement>) => {
    if (beginDrag({ kind: 'seek' }, e, e.currentTarget)) onSeek(seekTime(e.clientX));
  };

  const onRulerKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const keys: Record<string, number> = { ArrowLeft: -frameSec, ArrowRight: frameSec };
    if (e.key === 'Home') onSeek(0);
    else if (e.key === 'End') onSeek(duration);
    else if (e.key in keys) onSeek(playhead.get() + keys[e.key] * (e.shiftKey ? 10 : 1));
    else return;
    e.preventDefault();
    e.stopPropagation();
  };

  const onHandleKey = (kind: 'in' | 'out') => (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    e.stopPropagation();
    const step = (e.shiftKey ? 1 : 0.1) * (e.key === 'ArrowLeft' ? -1 : 1);
    moveHandle(kind, (kind === 'in' ? (region?.start ?? 0) : (region?.end ?? duration)) + step);
  };

  const solo = anySoloOf(audioTracks);
  const shownAudio = shown.tracks.filter((t) => t.kind === 'audio');
  const lanes = shownAudio.filter((t) => t.id !== REF_TRACK || refShown);
  const videoTracks = shown.tracks.filter((t) => t.kind === 'video');
  /** Peaks by source key, for every audio lane (stable while the peaks are,
   *  so the memoized lanes skip renders that change nothing they draw). */
  const waveOf = useCallback(
    (key: string): SourceWave => {
      if (key === 'take') return { wave: audio, srcStartSec: (audio?.start_ms ?? 0) / 1000 };
      if (key === 'reference') return { wave: reference, srcStartSec: 0 };
      const [kind, id = ''] = key.split(/:(.*)/s);
      if (kind === 'backing') return { wave: laneWaves[id], srcStartSec: 0 };
      if (kind === 'media') return { wave: mediaWaves[id], srcStartSec: 0 };
      return { wave: null, srcStartSec: 0 };
    },
    [audio, reference, laneWaves, mediaWaves],
  );
  // The frames' own shape (rotation applied), else the player's, else 16:9.
  const aspectOf = (strip: TakeFilmstrip | null | undefined, fallback: number | null) =>
    strip?.aspect && strip.aspect > 0 ? strip.aspect : fallback && fallback > 0 ? fallback : 16 / 9;
  const stripOf = (key: string): SourceStrip => {
    if (key === 'take') return { strip: filmstrip, sourceSec: takeSec, aspect: aspectOf(filmstrip, videoAspect) };
    const id = key.startsWith('media:') ? key.slice(6) : '';
    const strip = id ? mediaStrips[id] : null;
    return { strip, sourceSec: mediaSec(id), aspect: aspectOf(strip, null) };
  };
  // Tiles per second of source at this zoom → how dense a filmstrip to load.
  // Stepped by powers of two: the editor re-renders only when a step changes.
  const tilesPerSec = pxPerSec > 0 ? pxPerSec / (laneH.video * aspectOf(filmstrip, videoAspect)) : 0;
  const densityStep = tilesPerSec > 0 ? 2 ** Math.ceil(Math.log2(tilesPerSec)) : 0;
  useEffect(() => {
    if (densityStep > 0) onFilmDensity(densityStep);
  }, [densityStep, onFilmDensity]);
  const marker = (t: number | null, lane: string) =>
    t !== null && width > 0 && t <= duration && inView(t) ? <ClickMarker x={xOf(t)} sec={t} lane={lane} /> : null;
  const step = tickStep(pxPerSec || 1, frameSec);
  const ticks = width > 0 ? ticksIn(view, step) : [];
  const zoomed = view.span < safeDur - 1e-6;
  const edges = tool === 'select' && !locked;

  const handle = (kind: 'in' | 'out', t: number) =>
    inView(t) ? (
      <div
        role="slider"
        tabIndex={0}
        data-own-arrows
        aria-label={kind === 'in' ? 'Loop / trim start (I)' : 'Loop / trim end (O)'}
        aria-valuemin={0}
        aria-valuemax={Math.round(duration * 100) / 100}
        aria-valuenow={Math.round(t * 100) / 100}
        aria-valuetext={formatPreciseTime(t)}
        onPointerDown={(e) => beginDrag({ kind }, e, rulerRef.current)}
        onKeyDown={onHandleKey(kind)}
        className="take-tr-handle ring-focus"
        data-kind={kind}
        style={{ left: xOf(t) }}
      />
    ) : null;

  const regionLeft = region ? Math.max(0, xOf(region.start)) : 0;
  const regionRight = region ? Math.min(width, xOf(region.end)) : 0;
  const regionVisible = region !== null && regionRight > regionLeft;

  const offsetBadge = hasVideo ? (
    <OffsetBadge pending={pending} previewing={previewing} locked={locked} onChange={onPendingChange} />
  ) : null;

  const header = (t: Track) => {
    const extra =
      t.id === AUDIO_TRACK ? (
        offsetBadge
      ) : laneIdOf(t.id) !== null ? (
        <span className="shrink-0 text-meta tabular-nums t-tertiary">{formatOffsetBadge(trackOrigin(t))}</span>
      ) : null;
    const more = trackExtra?.(t);
    return (
      <TrackHeader
        key={t.id}
        track={t}
        height={laneH.audio}
        anySolo={solo}
        meter={meters ? meters.register(t.id) : null}
        onChange={(patch, coalesce) => onTrackChange(t.id, patch, coalesce)}
        extra={
          more ? (
            <>
              {more}
              {extra}
            </>
          ) : (
            extra
          )
        }
        actions={trackActions}
      />
    );
  };

  /** Pointer wiring shared by every lane: clips first, then empty space
   *  (clears the selection, seeks / scrubs); ⇧ on the take's audio slips it. */
  const laneEvents = (t: Track) => ({
    'data-track': t.id,
    onPointerDown: (e: PointerEvent<HTMLDivElement>) => {
      if (hasVideo && t.id === AUDIO_TRACK && e.shiftKey && tool === 'select' && e.button === 0) {
        if (locked) return;
        const id = (e.target as HTMLElement).closest<HTMLElement>('[data-clip]')?.dataset.clip ?? null;
        beginDrag({ kind: 'audio', x0: e.clientX, origin: pending, moved: false, clipId: id, alt: e.altKey }, e, e.currentTarget);
        return;
      }
      if (clip.onPress(e, t.id)) return;
      if (e.button !== 0) return;
      // Select tool: a rubber band (a click seeks); the razor scrubs.
      if (clip.onEmptyPress(e)) return;
      if (!e.shiftKey && selection.size > 0) onSelect(new Set());
      startSeek(e);
    },
    onDoubleClick: (e: MouseEvent<HTMLDivElement>) => {
      // A clip press captures the pointer on the lane, so the double-click
      // targets the lane: find the clip under the pointer instead.
      const under = document.elementFromPoint(e.clientX, e.clientY) ?? (e.target as Element);
      const id = under.closest<HTMLElement>('[data-clip]')?.dataset.clip;
      const hit = id ? findClip(doc, id) : null;
      if (hit) onRegionChange(hit.clip.at_ms / 1000, clipEnd(hit.clip) / 1000);
    },
    onContextMenu: (e: MouseEvent<HTMLDivElement>) => {
      const id = (e.target as HTMLElement).closest<HTMLElement>('[data-clip]')?.dataset.clip;
      const hit = id ? findClip(doc, id) : null;
      if (!id || !hit) return;
      e.preventDefault();
      if (!selection.has(id)) onSelect(new Set(linkGroupOf(doc, hit.clip)));
      setMenu({ clipId: id, x: e.clientX, y: e.clientY });
    },
    onPointerMove: (e: PointerEvent<HTMLDivElement>) => {
      if (!clip.onMove(e)) onMove(e);
    },
    onPointerUp: (e: PointerEvent<HTMLDivElement>) => {
      if (!clip.onUp(e)) endDrag(e);
    },
    onPointerCancel: (e: PointerEvent<HTMLDivElement>) => {
      if (!clip.onUp(e)) endDrag(e);
    },
    onPointerLeave: () => {
      clip.onLeave();
      // The time readout follows the pointer over the lanes too — it must
      // not stay behind where the pointer left them.
      showHover(null);
    },
  });

  const laneBody = (t: Track) => {
    const muted = !(solo ? t.solo : !t.muted);
    const sync = hasVideo && t.id === AUDIO_TRACK;
    return (
      <div
        key={t.id}
        className="take-tr-lane"
        data-dragging={(sync && dragging === 'audio') || undefined}
        data-muted={muted || undefined}
        style={{ height: laneH.audio }}
        {...laneEvents(t)}
      >
        <ClipWaveLane
          clips={t.clips}
          waveOf={waveOf}
          view={view}
          width={width}
          shiftSec={sync ? deltaSec : 0}
          ghost={sync && previewing}
          tone={t.id === AUDIO_TRACK ? 'audio' : t.id === REF_TRACK ? 'reference' : 'backing'}
          selected={selection}
          edges={edges}
          height={laneH.audio}
        />
        {t.id === AUDIO_TRACK && marker(mainClick, 'Audio')}
        {t.id === REF_TRACK && marker(refClick, refName)}
      </div>
    );
  };

  return (
    <section className="take-tracks flex shrink-0 flex-col gap-1" aria-label="Tracks">
      <EditorToolbar
        hasVideo={hasVideo}
        pending={pending}
        applied={applied}
        gapMs={gapMs}
        refName={refName}
        noCommonClick={!hasVideo && !!audio && !!reference && gapMs === null}
        hint={hint}
        tool={tool}
        onTool={onTool}
        snap={snap}
        onSnap={onSnap}
        hasReference={hasReference}
        showReference={showReference}
        onToggleReference={onToggleReference}
        zoomed={zoomed}
        onFit={fit}
        onAutoSync={onAutoSync}
        autoBusy={autoBusy}
        locked={locked}
        onCancel={onCancel}
        onApply={onApply}
        applyBusy={applyBusy}
        extra={toolbarExtra}
        tall={tall}
        onTall={toggleTall}
      />

      {/* Lanes + master. Vertical scroll when many tracks — the bar is hidden
          app-wide. */}
      <div className="take-tracks-body flex min-w-0 flex-col">
        <div className="take-tr-scroll flex min-w-0">
          <div className="take-tr-gutter flex shrink-0 flex-col">
            <div className="take-tr-ruler-gap" />
            {videoTracks.map((v) => (
              <div
                key={v.id}
                className="take-tr-label take-mix-head group flex items-center gap-1 t-tertiary"
                style={{ height: laneH.video }}
              >
                <TrackTitle track={v} actions={trackActions} />
              </div>
            ))}
            {lanes.map(header)}
          </div>

          <div
            ref={lanesRef}
            className="take-tr-lanes relative min-w-0 flex-1"
            data-tool={tool}
            data-active={clip.active ?? undefined}
            data-slip={(clip.slipKeys && tool === 'select') || undefined}
            data-drop={dropping || undefined}
          >
            {/* Ruler: click / drag seeks; region handles + body live here. */}
            <div
              ref={rulerRef}
              role="slider"
              tabIndex={0}
              aria-label="Seek (Home / End, ← / → one frame)"
              aria-valuemin={0}
              aria-valuemax={Math.round(duration * 100) / 100}
              className="take-tr-ruler ring-focus"
              onPointerDown={startSeek}
              onPointerMove={onMove}
              onPointerUp={endDrag}
              onPointerCancel={endDrag}
              onPointerLeave={() => showHover(null)}
              onKeyDown={onRulerKey}
            >
              {ticks.map((t) => (
                <span key={t} className="take-tr-tick text-meta tabular-nums t-tertiary" style={{ left: xOf(t) }}>
                  {tickLabel(t, step, frameSec)}
                </span>
              ))}
              {regionVisible && region && (
                <div
                  className="take-tr-region-grip"
                  data-dragging={dragging === 'body' || undefined}
                  style={{ left: regionLeft, width: regionRight - regionLeft, background: accent(loop ? 0.45 : 0.3) }}
                  onPointerDown={(e) =>
                    beginDrag(
                      { kind: 'body', x0: e.clientX, t0: timeAt(e.clientX).t, region, moved: false },
                      e,
                      rulerRef.current,
                    )
                  }
                />
              )}
              {region && handle('in', region.start)}
              {region && handle('out', region.end)}
              <div ref={hoverRef} className="take-tr-hover text-meta tabular-nums" style={{ display: 'none' }} aria-hidden />
            </div>

            {videoTracks.map((v) => (
              <div key={v.id} className="take-tr-lane" style={{ height: laneH.video }} {...laneEvents(v)}>
                <ClipFilmLane
                  clips={v.clips}
                  stripOf={stripOf}
                  view={view}
                  width={width}
                  selected={selection}
                  edges={edges}
                  height={laneH.video}
                />
              </div>
            ))}

            {lanes.map(laneBody)}

            {/* Region shade, snap / razor guide and playhead across every lane. */}
            {regionVisible && (
              <div
                className="take-tr-region pointer-events-none"
                style={{ left: regionLeft, width: regionRight - regionLeft, background: accent(loop ? 0.14 : 0.08) }}
                aria-hidden
              />
            )}
            {clip.guide && width > 0 && inView(clip.guide.t) && (
              <div
                className="take-tr-guide pointer-events-none"
                data-kind={clip.guide.kind}
                style={{ transform: `translateX(${xOf(clip.guide.t)}px)` }}
                aria-hidden
              />
            )}
            {clip.marquee && (
              <div
                className="take-tr-marquee pointer-events-none"
                style={{ ...clip.marquee, background: accent(0.1), borderColor: accent(0.6) }}
                aria-hidden
              />
            )}
            {shown.tracks.every((t) => t.clips.length === 0) && (
              <div className="pointer-events-none absolute inset-x-0 bottom-0 top-5 flex items-center justify-center px-4 text-center text-meta t-tertiary">
                No clips left — undo (⌘Z), drop a file here or use + to import media
              </div>
            )}
            <div ref={playheadRef} className="take-tr-playhead pointer-events-none" aria-hidden />
          </div>
        </div>
        <MasterStrip master={doc.master} meter={meters ? meters.register : null} onChange={onMasterChange} />
      </div>
      <ContextMenu
        open={menu !== null}
        x={menu?.x ?? 0}
        y={menu?.y ?? 0}
        items={menu ? clipMenu(menu.clipId) : []}
        onClose={() => setMenu(null)}
        label="Clip actions"
      />
    </section>
  );
};
