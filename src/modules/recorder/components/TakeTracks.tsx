import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from 'react';
import { accent } from '../../../shared/theme/accent';
import { Button } from '../../../shared/ui/Button';
import { IconButton } from '../../../shared/ui/IconButton';
import { NumberInput } from '../../../shared/ui/NumberInput';
import { Tooltip } from '../../../shared/ui/Tooltip';
import { WaveformIcon } from '../../../shared/ui/icons';
import type { TakeFilmstrip, TrackWaveform } from '../api';
import type { BackingTrack } from '../recorder.constants';
import { AV_OFFSET_LIMIT_MS, BACKING_OFFSET_LIMIT_MS } from '../recorder.constants';
import { formatAvOffset, formatClickGap, formatFirstClick, formatPreciseTime } from '../recorder.utils';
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

/** Smallest IN→OUT span the handles allow (s). */
const MIN_REGION_SEC = 0.1;
/** A press that moves less than this is a click, not a drag (px). */
const DRAG_SLOP_PX = 3;

const LANE_H = { video: 32, reference: 26, audio: 40, backing: 32 } as const;

/** A backing lane: the track plus its peaks (undefined = loading). */
export type BackingLane = { track: BackingTrack; wave: TrackWaveform | null | undefined };

type Region = { start: number; end: number };

type Drag =
  | { kind: 'seek' }
  | { kind: 'in' | 'out' }
  | { kind: 'body'; x0: number; t0: number; region: Region; moved: boolean }
  | { kind: 'audio'; x0: number; origin: number }
  | { kind: 'backing'; id: string; x0: number; origin: number };

type Props = {
  /** Seconds. */
  duration: number;
  /* `hasVideo` false = an audio take: no A/V offset to edit — the lanes
     compare the interface audio with the reference mic by first click. */
  current: number;
  region: Region | null;
  loop: boolean;
  onSeek: (t: number) => void;
  onRegionChange: (start: number, end: number) => void;
  hasVideo: boolean;
  /** width / height of the picture, for filmstrip tiles. */
  videoAspect: number | null;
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
  /** An edit is running — offset changes are frozen. */
  locked: boolean;
  /** Backing lanes recorded under the take (drag to move, persisted on release). */
  backing: BackingLane[];
  onBackingOffset: (id: string, offsetMs: number) => void;
};

/** Peaks → canvas, `shiftSec` later than where the data says. */
const drawPeaks = (
  canvas: HTMLCanvasElement,
  wave: TrackWaveform,
  view: TimelineView,
  shiftSec: number,
  layers: { shift: number; alpha: number }[],
) => {
  const dpr = window.devicePixelRatio || 1;
  const w = Math.round(canvas.clientWidth * dpr);
  const h = Math.round(canvas.clientHeight * dpr);
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.clearRect(0, 0, w, h);
  const { peaks } = wave;
  const n = peaks.length;
  if (n === 0 || w === 0 || view.span <= 0) return;
  let max = 1;
  for (let i = 0; i < n; i++) if (peaks[i] > max) max = peaks[i];
  const binSec = wave.duration_ms / 1000 / n;
  const pxPerSec = w / view.span;
  const mid = h / 2;
  ctx.fillStyle = getComputedStyle(canvas).color;
  for (const layer of layers) {
    const t0 = wave.start_ms / 1000 + shiftSec * layer.shift;
    ctx.globalAlpha = layer.alpha;
    for (let x = 0; x < w; x++) {
      const ta = view.start + x / pxPerSec;
      const tb = view.start + (x + 1) / pxPerSec;
      let i0 = Math.floor((ta - t0) / binSec);
      let i1 = Math.ceil((tb - t0) / binSec);
      if (i1 <= 0 || i0 >= n) continue;
      i0 = Math.max(0, i0);
      i1 = Math.min(n, Math.max(i1, i0 + 1));
      let m = 0;
      for (let i = i0; i < i1; i++) if (peaks[i] > m) m = peaks[i];
      const a = (m / max) * (mid - dpr);
      ctx.fillRect(x, mid - a, 1, Math.max(dpr, a * 2));
    }
  }
  ctx.globalAlpha = 1;
};

/** Waveform lane body: canvas once data is in, shimmer while loading.
 *  Memoized and redrawn only when what it shows changes — never per
 *  playhead tick. */
const WaveLane = memo(function WaveLane({
  wave,
  view,
  width,
  shiftSec,
  ghost,
  tone,
}: {
  wave: TrackWaveform | null | undefined;
  view: TimelineView;
  /** Lane width (px) — a resize must repaint at the new size. */
  width: number;
  shiftSec: number;
  /** Also draw the un-shifted position faintly (pending offset preview). */
  ghost: boolean;
  tone: 'audio' | 'reference' | 'backing';
}) {
  const ref = useRef<HTMLCanvasElement | null>(null);
  useLayoutEffect(() => {
    const c = ref.current;
    if (!c || !wave) return;
    drawPeaks(
      c,
      wave,
      view,
      shiftSec,
      ghost ? [{ shift: 0, alpha: 0.25 }, { shift: 1, alpha: 1 }] : [{ shift: 1, alpha: 1 }],
    );
  }, [wave, view, width, shiftSec, ghost]);
  if (wave === undefined) return <div className="take-lane-skeleton absolute inset-0" aria-hidden />;
  if (wave === null) {
    return (
      <div className="absolute inset-0 flex items-center px-2 text-meta t-tertiary">Waveform unavailable</div>
    );
  }
  return <canvas ref={ref} className="take-lane-canvas absolute inset-0 h-full w-full" data-tone={tone} aria-hidden />;
});

/** First-click marker over a lane at `x` px: purely visual (no layout), the
 *  flag at its top carries the tooltip. */
const ClickMarker = ({ x, sec, lane }: { x: number; sec: number; lane: string }) => (
  <div className="take-tr-click" style={{ left: x }} role="img" aria-label={`${lane}: ${formatFirstClick(sec)}`}>
    <Tooltip label={formatFirstClick(sec)} side="top">
      <span className="take-tr-click-flag" />
    </Tooltip>
  </div>
);

/** Where a lane's first click sits on the take's timeline (s), shifted like
 *  the lane is drawn; null when none was detected. */
const firstClickAt = (wave: TrackWaveform | null | undefined, shiftSec: number): number | null =>
  wave && typeof wave.first_click_ms === 'number'
    ? wave.start_ms / 1000 + shiftSec + wave.first_click_ms / 1000
    : null;

/** Filmstrip lane: lane-height tiles, each showing the frame nearest its centre. */
const FilmLane = memo(function FilmLane({
  strip,
  view,
  width,
  duration,
  aspect,
}: {
  strip: TakeFilmstrip | null | undefined;
  view: TimelineView;
  width: number;
  duration: number;
  aspect: number;
}) {
  if (strip === undefined) return <div className="take-lane-skeleton absolute inset-0" aria-hidden />;
  if (strip === null || strip.frames.length === 0 || duration <= 0) {
    return <div className="absolute inset-0 flex items-center px-2 text-meta t-tertiary">Frames unavailable</div>;
  }
  const tileW = Math.max(24, Math.round(LANE_H.video * aspect));
  const pxPerSec = width / view.span;
  const n = strip.frames.length;
  const tiles = [];
  for (let x = 0; x < width; x += tileW) {
    const t = view.start + (x + tileW / 2) / pxPerSec;
    if (t > duration) break;
    const i = Math.min(n - 1, Math.max(0, Math.floor((t / duration) * n)));
    tiles.push(
      <div
        key={x}
        className="take-film-tile absolute top-0 h-full"
        style={{ left: x, width: tileW, backgroundImage: `url("${strip.frames[i]}")` }}
      />,
    );
  }
  return <div className="absolute inset-0 overflow-hidden" aria-hidden>{tiles}</div>;
});

/** DAW-style timeline under the take player: a time ruler with the loop /
 *  trim region, the video filmstrip, the take's audio (drag it sideways to
 *  re-sync — snaps to frames, ⌥ frees it) and, on demand, the camera-mic
 *  reference auto-sync lines the audio up with. Audio takes show the audio
 *  and their reference mic (always) with no A/V controls. Both audio lanes
 *  mark their first click, and the toolbar shows how far apart they are.
 *  Wheel / pinch zooms around the cursor down to single frames; horizontal
 *  scroll pans. */
export const TakeTracks = ({
  duration,
  current,
  region,
  loop,
  onSeek,
  onRegionChange,
  hasVideo,
  videoAspect,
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
  backing,
  onBackingOffset,
}: Props) => {
  const lanesRef = useRef<HTMLDivElement | null>(null);
  const rulerRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<Drag | null>(null);
  const [width, setWidth] = useState(0);
  const [dragging, setDragging] = useState<Drag['kind'] | null>(null);
  const [hover, setHover] = useState<{ t: number; x: number } | null>(null);
  const [editing, setEditing] = useState(false);
  /** Offset of the backing lane being dragged (ms), until it's released. */
  const [laneDrag, setLaneDrag] = useState<{ id: string; ms: number } | null>(null);
  const editRef = useRef<HTMLInputElement | null>(null);
  const safeDur = duration > 0 ? duration : 1;
  const minSpan = minSpanFor(width, frameSec);
  const [view, setView] = useState<TimelineView>({ start: 0, span: safeDur });
  const viewRef = useRef(view);
  viewRef.current = view;

  // A new take / a trim changes the length: show the whole thing again.
  useEffect(() => {
    setView({ start: 0, span: safeDur });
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

  // Keep the playhead on screen while it plays past the right edge.
  useEffect(() => {
    if (dragRef.current) return;
    const v = viewRef.current;
    if (current >= v.start && current <= v.start + v.span) return;
    setView(clampView({ start: current - v.span * 0.1, span: v.span }, safeDur, minSpan));
  }, [current, safeDur, minSpan]);

  // Wheel / pinch zoom + horizontal pan. Native and non-passive: React's
  // `onWheel` can't preventDefault, and the popup must not scroll underneath.
  const wheelRef = useRef<(e: WheelEvent) => void>(() => {});
  wheelRef.current = (e: WheelEvent) => {
    const el = lanesRef.current;
    if (!el) return;
    e.preventDefault();
    const rect = el.getBoundingClientRect();
    const v = viewRef.current;
    if (e.ctrlKey || e.metaKey || Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      // Pinch arrives as ctrl+wheel with small deltas — scale it up.
      const factor = Math.exp(e.deltaY * (e.ctrlKey ? 0.012 : 0.0025));
      const anchor = v.start + ((e.clientX - rect.left) / Math.max(rect.width, 1)) * v.span;
      setView(zoomView(v, factor, anchor, safeDur, minSpan));
    } else {
      setView(clampView({ start: v.start + (e.deltaX / Math.max(rect.width, 1)) * v.span, span: v.span }, safeDur, minSpan));
    }
  };
  useEffect(() => {
    const el = lanesRef.current?.parentElement;
    if (!el) return;
    const onWheel = (e: WheelEvent) => wheelRef.current(e);
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  const pxPerSec = width > 0 ? width / view.span : 0;
  const xOf = (t: number) => (t - view.start) * pxPerSec;
  const inView = (t: number) => t >= view.start && t <= view.start + view.span;

  const timeAt = (clientX: number) => {
    const el = lanesRef.current;
    if (!el) return { t: 0, x: 0 };
    const rect = el.getBoundingClientRect();
    const x = Math.min(rect.width, Math.max(0, clientX - rect.left));
    return { t: Math.min(duration, view.start + (rect.width > 0 ? (x / rect.width) * view.span : 0)), x };
  };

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

  const onMove = (e: PointerEvent<HTMLElement>) => {
    const pos = timeAt(e.clientX);
    setHover(pos);
    const d = dragRef.current;
    if (!d) return;
    switch (d.kind) {
      case 'seek':
        onSeek(pos.t);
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
        const raw = d.origin + ((e.clientX - d.x0) / pxPerSec) * 1000;
        onPendingChange(snapOffset(raw, d.origin, frameSec * 1000, e.altKey, AV_OFFSET_LIMIT_MS));
        break;
      }
      case 'backing': {
        if (pxPerSec <= 0) break;
        const raw = d.origin + ((e.clientX - d.x0) / pxPerSec) * 1000;
        setLaneDrag({ id: d.id, ms: snapOffset(raw, d.origin, frameSec * 1000, e.altKey, BACKING_OFFSET_LIMIT_MS) });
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
    if (d?.kind === 'body' && !d.moved) onSeek(timeAt(e.clientX).t);
    // A released backing lane persists its new place.
    if (d?.kind === 'backing') {
      const moved = laneDrag && laneDrag.id === d.id ? laneDrag.ms : d.origin;
      setLaneDrag(null);
      if (moved !== d.origin) onBackingOffset(d.id, moved);
    }
  };

  const startSeek = (e: PointerEvent<HTMLElement>) => {
    if (beginDrag({ kind: 'seek' }, e, e.currentTarget)) onSeek(timeAt(e.clientX).t);
  };

  const onRulerKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const keys: Record<string, number> = { ArrowLeft: -frameSec, ArrowRight: frameSec };
    if (e.key === 'Home') onSeek(0);
    else if (e.key === 'End') onSeek(duration);
    else if (e.key in keys) onSeek(current + keys[e.key] * (e.shiftKey ? 10 : 1));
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

  const fit = useCallback(() => setView({ start: 0, span: safeDur }), [safeDur]);

  useEffect(() => {
    if (!editing) return;
    editRef.current?.focus();
    editRef.current?.select();
  }, [editing]);

  const deltaSec = (pending - applied) / 1000;
  const previewing = pending !== applied;
  // Audio takes have nothing to calibrate — the reference lane is the point.
  const refShown = hasReference && (showReference || !hasVideo);
  const refName = hasVideo ? 'Camera mic' : 'Reference mic';
  const mainClick = firstClickAt(audio, deltaSec);
  const refClick = refShown ? firstClickAt(reference, 0) : null;
  const gapMs =
    mainClick !== null && refClick !== null && Math.abs(mainClick - refClick) * 1000 <= AV_OFFSET_LIMIT_MS
      ? (mainClick - refClick) * 1000
      : null;
  const marker = (t: number | null, lane: string) =>
    t !== null && width > 0 && t <= duration && inView(t) ? <ClickMarker x={xOf(t)} sec={t} lane={lane} /> : null;
  const step = tickStep(pxPerSec || 1, frameSec);
  const ticks = width > 0 ? ticksIn(view, step) : [];
  const zoomed = view.span < safeDur - 1e-6;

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

  return (
    <section className="take-tracks flex shrink-0 flex-col gap-1" aria-label="Tracks">
      {/* Toolbar */}
      {/* Phone (lives in the fixed take-player overlay → viewport variants):
          the sync actions wrap onto their own line. */}
      <div className="flex h-7 min-w-0 items-center gap-1 max-md:h-auto max-md:min-h-7 max-md:flex-wrap max-md:gap-y-1">
        <span className="shrink-0 text-body font-medium t-primary">{hasVideo ? 'A/V sync' : 'Reference mic'}</span>
        {hasVideo && (
          <span className="ml-1 shrink-0 text-meta tabular-nums t-primary" aria-live="polite">
            {formatAvOffset(pending)}
            {previewing && <span className="t-tertiary"> · saved {formatOffsetBadge(applied)}</span>}
          </span>
        )}
        {gapMs !== null ? (
          <Tooltip label={`First click: the audio hears it ${Math.abs(Math.round(gapMs))} ms ${gapMs >= 0 ? 'after' : 'before'} the ${refName.toLowerCase()}`}>
            <span className="ml-1 shrink-0 text-meta tabular-nums t-secondary" aria-live="polite">
              {formatClickGap(gapMs)}
            </span>
          </Tooltip>
        ) : (
          !hasVideo &&
          audio &&
          reference && (
            <span className="ml-1 shrink-0 text-meta t-tertiary">No common first click — clap once at the start</span>
          )
        )}
        {hint && (
          <span className="ml-1 min-w-0 truncate text-meta t-secondary" role="status">
            {hint}
          </span>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-1 max-md:max-w-full max-md:flex-wrap max-md:justify-end">
          {hasVideo && (
            <IconButton
              onClick={onToggleReference}
              active={showReference}
              disabled={!hasReference}
              title={
                hasReference
                  ? showReference
                    ? 'Hide the camera-mic reference lane'
                    : 'Show the camera-mic reference lane'
                  : 'No camera-mic reference was recorded with this take'
              }
              tooltipSide="top"
            >
              <WaveformIcon size={14} />
            </IconButton>
          )}
          <Button size="sm" onClick={fit} disabled={!zoomed} title="Zoom to fit the whole take">
            Fit
          </Button>
          {hasVideo && (
            <Button
              size="sm"
              variant="soft"
              onClick={onAutoSync}
              disabled={!hasReference || locked}
              loading={autoBusy}
              title={
                hasReference
                  ? 'Line the audio up with the picture automatically (A)'
                  : 'Auto-sync needs the camera-mic reference — record a new video take'
              }
            >
              Auto
            </Button>
          )}
          {hasVideo && (
            <>
              <Button size="sm" onClick={onCancel} disabled={!previewing || locked} title="Discard the pending offset (Esc)">
                Cancel
              </Button>
              <Button
                size="sm"
                variant="solid"
                tone="accent"
                disabled={!previewing}
                loading={applyBusy}
                onClick={onApply}
                title="Rewrite the take with this offset and remember it for this camera (↵)"
              >
                Apply
              </Button>
            </>
          )}
        </div>
      </div>

      {/* Lanes */}
      <div className="take-tracks-body flex min-w-0">
        <div className="take-tr-gutter flex shrink-0 flex-col">
          <div className="take-tr-ruler-gap" />
          {hasVideo && (
            <div className="take-tr-label text-meta t-tertiary" style={{ height: LANE_H.video }}>
              Video
            </div>
          )}
          {refShown && (
            <div
              className="take-tr-label text-meta t-tertiary"
              style={{ height: LANE_H.reference }}
            >
              {hasVideo ? 'Cam mic' : 'Ref mic'}
            </div>
          )}
          <div className="take-tr-label relative flex-col !items-start justify-center gap-0.5" style={{ height: LANE_H.audio }}>
            <span className="text-meta t-tertiary">Audio</span>
            {!hasVideo ? null : editing ? (
              <div
                className="absolute left-0 top-1/2 z-10 w-28 -translate-y-1/2"
                onBlur={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setEditing(false);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    setEditing(false);
                  }
                }}
              >
                <NumberInput
                  ref={editRef}
                  size="sm"
                  value={pending}
                  min={-AV_OFFSET_LIMIT_MS}
                  max={AV_OFFSET_LIMIT_MS}
                  step={1}
                  hideStepper
                  suffix="ms"
                  ariaLabel="Audio offset in ms (positive delays the audio)"
                  onChange={(v) => onPendingChange(v ?? 0)}
                />
              </div>
            ) : (
              <Button
                size="xs"
                variant={previewing ? 'soft' : 'ghost'}
                tone={previewing ? 'accent' : 'neutral'}
                className="take-tr-badge tabular-nums"
                disabled={locked}
                onClick={() => setEditing(true)}
                onDoubleClick={() => setEditing(true)}
                title="Audio offset — double-click to type it in ms"
              >
                {formatOffsetBadge(pending)}
              </Button>
            )}
          </div>
          {backing.map(({ track }) => (
            <div
              key={track.id}
              className="take-tr-label relative flex-col !items-start justify-center"
              style={{ height: LANE_H.backing }}
            >
              <span
                className={`w-full truncate pr-1 text-meta ${track.muted ? 't-tertiary line-through' : 't-secondary'}`}
                title={track.name}
              >
                {track.name}
              </span>
              <span className="text-meta tabular-nums t-tertiary">
                {formatOffsetBadge(laneDrag?.id === track.id ? laneDrag.ms : track.offset_ms)}
              </span>
            </div>
          ))}
        </div>

        <div ref={lanesRef} className="take-tr-lanes relative min-w-0 flex-1">
          {/* Ruler: click / drag seeks; region handles + body live here. */}
          <div
            ref={rulerRef}
            role="slider"
            tabIndex={0}
            aria-label="Seek (Home / End, ← / → one frame)"
            aria-valuemin={0}
            aria-valuemax={Math.round(duration * 100) / 100}
            aria-valuenow={Math.round(current * 100) / 100}
            aria-valuetext={`${formatPreciseTime(current)} of ${formatPreciseTime(duration)}`}
            className="take-tr-ruler ring-focus"
            onPointerDown={startSeek}
            onPointerMove={onMove}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
            onPointerLeave={() => setHover(null)}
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
            {hover && duration > 0 && (
              <div className="take-tr-hover text-meta tabular-nums" style={{ left: hover.x }} aria-hidden>
                {formatPreciseTime(hover.t)}
              </div>
            )}
          </div>

          {hasVideo && (
            <div
              className="take-tr-lane"
              style={{ height: LANE_H.video }}
              onPointerDown={startSeek}
              onPointerMove={onMove}
              onPointerUp={endDrag}
              onPointerCancel={endDrag}
            >
              <FilmLane
                strip={filmstrip}
                view={view}
                width={width}
                duration={duration}
                aspect={videoAspect && videoAspect > 0 ? videoAspect : 16 / 9}
              />
            </div>
          )}

          {refShown && (
            <div
              className="take-tr-lane"
              style={{ height: LANE_H.reference }}
              onPointerDown={startSeek}
              onPointerMove={onMove}
              onPointerUp={endDrag}
              onPointerCancel={endDrag}
            >
              <WaveLane wave={reference} view={view} width={width} shiftSec={0} ghost={false} tone="reference" />
              {marker(refClick, refName)}
            </div>
          )}

          <div
            className={hasVideo ? 'take-tr-lane take-tr-audio' : 'take-tr-lane'}
            data-dragging={dragging === 'audio' || undefined}
            data-locked={locked || undefined}
            style={{ height: LANE_H.audio }}
            onPointerDown={(e) => {
              // Audio take: nothing to re-sync — the lane seeks like the ruler.
              if (!hasVideo) return startSeek(e);
              if (locked) return;
              beginDrag({ kind: 'audio', x0: e.clientX, origin: pending }, e, e.currentTarget);
            }}
            onPointerMove={onMove}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
          >
            <WaveLane wave={audio} view={view} width={width} shiftSec={deltaSec} ghost={previewing} tone="audio" />
            {marker(mainClick, 'Audio')}
          </div>

          {backing.map(({ track, wave }) => {
            const ms = laneDrag?.id === track.id ? laneDrag.ms : track.offset_ms;
            return (
              <div
                key={track.id}
                className="take-tr-lane take-tr-audio take-tr-backing"
                data-dragging={laneDrag?.id === track.id || undefined}
                data-locked={locked || undefined}
                data-muted={track.muted || undefined}
                style={{ height: LANE_H.backing }}
                onPointerDown={(e) => {
                  if (locked) return;
                  beginDrag({ kind: 'backing', id: track.id, x0: e.clientX, origin: track.offset_ms }, e, e.currentTarget);
                }}
                onPointerMove={onMove}
                onPointerUp={endDrag}
                onPointerCancel={endDrag}
              >
                <WaveLane wave={wave} view={view} width={width} shiftSec={ms / 1000} ghost={false} tone="backing" />
              </div>
            );
          })}

          {/* Region shade + playhead across every lane. */}
          {regionVisible && (
            <div
              className="take-tr-region pointer-events-none"
              style={{ left: regionLeft, width: regionRight - regionLeft, background: accent(loop ? 0.14 : 0.08) }}
              aria-hidden
            />
          )}
          {inView(current) && (
            <div className="take-tr-playhead pointer-events-none" style={{ left: xOf(current) }} aria-hidden />
          )}
        </div>
      </div>
    </section>
  );
};
