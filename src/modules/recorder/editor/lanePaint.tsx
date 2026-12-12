import { memo, useEffect, useLayoutEffect, useRef, type ReactNode } from 'react';
import { LinkIcon } from '../../../shared/ui/icons';
import { Tooltip } from '../../../shared/ui/Tooltip';
import type { TakeFilmstrip, TrackWaveform } from '../api';
import { formatFirstClick } from '../recorder.utils';
import type { TimelineView } from '../tracks.utils';
import { onPeakDetail, peakDetail, type PeakDetail } from './peakDetail';
import { clipEnd, dbToLinear, sourceKey, type Clip, type Track } from './timeline.types';

/** Lane heights (px), compact / tall. Audio lanes are at least tall enough
 *  for their mixer header (name + M / S, fader + pan). */
export const laneHeights = (tall: boolean) => (tall ? { video: 56, audio: 88 } : { video: 32, audio: 48 });

/** Loudest overview peak per waveform (computed once, not per paint). */
const maxPeak = new WeakMap<TrackWaveform, number>();
const maxOf = (wave: TrackWaveform): number => {
  let max = maxPeak.get(wave);
  if (max === undefined) {
    max = 1;
    for (const p of wave.peaks) if (p > max) max = p;
    maxPeak.set(wave, max);
  }
  return max;
};

/** One clip as a lane paints it (seconds on the timeline / in its source;
 *  `scale` = the clip's level — the peaks grow / shrink with it). */
export type PaintClip = { at: number; end: number; srcIn: number; scale: number };

/** Peaks drawn up to this multiple of their full height (a clip boosted
 *  by +12 dB is clipped at the lane). */
const MAX_SCALE = 2;

export const paintClipsOf = (clips: readonly Clip[]): PaintClip[] =>
  clips.map((c) => ({
    at: c.at_ms / 1000,
    end: clipEnd(c) / 1000,
    srcIn: c.src_in_ms / 1000,
    scale: Math.min(MAX_SCALE, dbToLinear(c.gain_db)),
  }));

/** Peaks of every visible clip → canvas. Each pixel column inside a clip
 *  shows the source time it plays (`srcIn + (t − at)`), `shiftSec` later
 *  (the A/V-offset preview), per layer. Only the visible part of each clip
 *  is touched — painting cost is the lane width, not the take length. Past
 *  one overview bin per device pixel the zoom pyramid draws true min / max
 *  (fetched for the visible range; the overview stands in until it lands). */
export const drawClipPeaks = (
  canvas: HTMLCanvasElement,
  wave: TrackWaveform,
  srcStartSec: number,
  clips: readonly PaintClip[],
  view: TimelineView,
  shiftSec: number,
  layers: { shift: number; alpha: number }[],
  clear = true,
) => {
  const dpr = window.devicePixelRatio || 1;
  const w = Math.round(canvas.clientWidth * dpr);
  const h = Math.round(canvas.clientHeight * dpr);
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  if (clear) ctx.clearRect(0, 0, w, h);
  const { peaks } = wave;
  const n = peaks.length;
  if (n === 0 || w === 0 || view.span <= 0) return;
  const max = maxOf(wave);
  const binSec = wave.duration_ms / 1000 / n;
  const pxPerSec = w / view.span;
  const mid = h / 2;
  ctx.fillStyle = getComputedStyle(canvas).color;
  const detail = wave.pyramid && binSec * pxPerSec > 1.5 ? detailFor(wave.pyramid, clips, view, pxPerSec, shiftSec, layers, srcStartSec) : null;
  if (detail) {
    drawDetail(ctx, detail, clips, view, pxPerSec, shiftSec, layers, srcStartSec, w, mid, dpr, 255 / max / 127);
    ctx.globalAlpha = 1;
    return;
  }
  for (const layer of layers) {
    ctx.globalAlpha = layer.alpha;
    for (const c of clips) {
      const x0 = Math.max(0, Math.floor((c.at - view.start) * pxPerSec));
      const x1 = Math.min(w, Math.ceil((c.end - view.start) * pxPerSec));
      if (x1 <= x0) continue;
      // Source time at timeline t: srcIn + (t − at) − shift; bins count from srcStart.
      const off = c.srcIn - c.at - shiftSec * layer.shift - srcStartSec;
      for (let x = x0; x < x1; x++) {
        const ta = Math.max(c.at, view.start + x / pxPerSec);
        const tb = Math.min(c.end, view.start + (x + 1) / pxPerSec);
        if (tb <= ta) continue;
        let i0 = Math.floor((ta + off) / binSec);
        let i1 = Math.ceil((tb + off) / binSec);
        if (i1 <= 0 || i0 >= n) continue;
        i0 = Math.max(0, i0);
        i1 = Math.min(n, Math.max(i1, i0 + 1));
        let m = 0;
        for (let i = i0; i < i1; i++) if (peaks[i] > m) m = peaks[i];
        const a = Math.min(mid - dpr, (m / max) * (mid - dpr) * c.scale);
        ctx.fillRect(x, mid - a, 1, Math.max(dpr, a * 2));
      }
    }
  }
  ctx.globalAlpha = 1;
};

type Layers = { shift: number; alpha: number }[];

/** The pyramid's detail for every visible clip's source range (null =
 *  requested, not here yet). */
const detailFor = (
  file: string,
  clips: readonly PaintClip[],
  view: TimelineView,
  pxPerSec: number,
  shiftSec: number,
  layers: Layers,
  srcStartSec: number,
): PeakDetail | null => {
  let from = Infinity;
  let to = -Infinity;
  for (const c of clips) {
    const a = Math.max(c.at, view.start);
    const b = Math.min(c.end, view.start + view.span);
    if (b <= a) continue;
    for (const l of layers) {
      const off = c.srcIn - c.at - shiftSec * l.shift - srcStartSec;
      from = Math.min(from, a + off);
      to = Math.max(to, b + off);
    }
  }
  if (!(to > from)) return null;
  return peakDetail(file, pxPerSec, Math.max(0, from), to);
};

const drawDetail = (
  ctx: CanvasRenderingContext2D,
  d: PeakDetail,
  clips: readonly PaintClip[],
  view: TimelineView,
  pxPerSec: number,
  shiftSec: number,
  layers: Layers,
  srcStartSec: number,
  w: number,
  mid: number,
  dpr: number,
  norm: number,
) => {
  const perSec = d.rate / d.spb;
  const count = d.data.length / 2;
  for (const layer of layers) {
    ctx.globalAlpha = layer.alpha;
    for (const c of clips) {
      const x0 = Math.max(0, Math.floor((c.at - view.start) * pxPerSec));
      const x1 = Math.min(w, Math.ceil((c.end - view.start) * pxPerSec));
      const off = c.srcIn - c.at - shiftSec * layer.shift - srcStartSec;
      const k = (mid - dpr) * norm * c.scale;
      for (let x = x0; x < x1; x++) {
        const ta = Math.max(c.at, view.start + x / pxPerSec);
        const tb = Math.min(c.end, view.start + (x + 1) / pxPerSec);
        if (tb <= ta) continue;
        let i0 = Math.floor((ta + off) * perSec) - d.first;
        let i1 = Math.ceil((tb + off) * perSec) - d.first;
        if (i1 <= 0 || i0 >= count) continue;
        i0 = Math.max(0, i0);
        i1 = Math.min(count, Math.max(i1, i0 + 1));
        let lo = 127;
        let hi = -128;
        for (let i = i0; i < i1; i++) {
          if (d.data[2 * i] < lo) lo = d.data[2 * i];
          if (d.data[2 * i + 1] > hi) hi = d.data[2 * i + 1];
        }
        const top = Math.max(dpr, mid - hi * k);
        const bottom = Math.min(2 * mid - dpr, mid - lo * k);
        ctx.fillRect(x, top, 1, Math.max(dpr, bottom - top));
      }
    }
  }
};

/** Visible part of `c` in lane pixels, or null. */
const clipBox = (c: Clip, view: TimelineView, width: number): { left: number; w: number } | null => {
  const pxPerSec = view.span > 0 ? width / view.span : 0;
  const l = (c.at_ms / 1000 - view.start) * pxPerSec;
  const r = (clipEnd(c) / 1000 - view.start) * pxPerSec;
  if (r < -2 || l > width + 2 || pxPerSec <= 0) return null;
  return { left: l, w: r - l };
};

type BlocksProps = {
  clips: readonly Clip[];
  view: TimelineView;
  width: number;
  selected: ReadonlySet<string>;
  /** Edge + fade handles (the Select tool). */
  edges: boolean;
  /** Video lanes paint frames inside the blocks. */
  tiles?: (c: Clip, box: { left: number; w: number }) => ReactNode;
};

/** The fade ramps of a clip: a shaded wedge over each fade (linear — the
 *  line is the gain curve) under its top corner. */
const FadeWedges = ({ c, w, pxPerSec }: { c: Clip; w: number; pxPerSec: number }) => {
  const fi = Math.min(w, (c.fade_in_ms / 1000) * pxPerSec);
  const fo = Math.min(w, (c.fade_out_ms / 1000) * pxPerSec);
  if (fi < 1 && fo < 1) return null;
  return (
    <svg
      className="take-clip-fades"
      viewBox={`0 0 ${Math.max(1, w)} 100`}
      preserveAspectRatio="none"
      aria-hidden
    >
      {fi >= 1 && <polygon className="take-clip-fade" points={`0,0 ${fi},0 0,100`} />}
      {fi >= 1 && <line className="take-clip-fade-line" x1={0} y1={100} x2={fi} y2={0} vectorEffect="non-scaling-stroke" />}
      {fo >= 1 && <polygon className="take-clip-fade" points={`${w},0 ${w - fo},0 ${w},100`} />}
      {fo >= 1 && <line className="take-clip-fade-line" x1={w - fo} y1={0} x2={w} y2={100} vectorEffect="non-scaling-stroke" />}
    </svg>
  );
};

/** The clip blocks over a lane: visible edges, the accent on selected
 *  clips, a link hint, fades, trim + fade handles. Pointer targets carry
 *  `data-clip` / `data-edge` / `data-fade`; the lane resolves presses (see
 *  `useClipDrag`). */
const ClipBlocks = ({ clips, view, width, selected, edges, tiles }: BlocksProps) => {
  const pxPerSec = view.span > 0 ? width / view.span : 0;
  return (
    <>
      {clips.map((c) => {
        const box = clipBox(c, view, width);
        if (!box) return null;
        const sel = selected.has(c.id);
        const fadeX = (ms: number) => Math.min(box.w, (ms / 1000) * pxPerSec);
        return (
          <div
            key={c.id}
            className="take-clip"
            data-clip={c.id}
            data-selected={sel || undefined}
            style={{ left: box.left, width: Math.max(1, box.w) }}
          >
            {tiles?.(c, box)}
            <FadeWedges c={c} w={box.w} pxPerSec={pxPerSec} />
            {c.link && box.w > 18 && (
              <span className="take-clip-link" aria-hidden>
                <LinkIcon size={9} />
              </span>
            )}
            {edges && box.w >= 14 && (
              <>
                <span className="take-clip-edge" data-clip={c.id} data-edge="start" aria-hidden />
                <span className="take-clip-edge" data-clip={c.id} data-edge="end" aria-hidden />
              </>
            )}
            {edges && box.w >= 28 && (
              <>
                <span
                  className="take-clip-fade-handle"
                  data-clip={c.id}
                  data-fade="in"
                  style={{ left: fadeX(c.fade_in_ms) }}
                  aria-hidden
                />
                <span
                  className="take-clip-fade-handle"
                  data-clip={c.id}
                  data-fade="out"
                  style={{ left: box.w - fadeX(c.fade_out_ms) }}
                  aria-hidden
                />
              </>
            )}
          </div>
        );
      })}
    </>
  );
};

/** Peaks of one source and where its bin 0 sits in the source (s). */
export type SourceWave = { wave: TrackWaveform | null | undefined; srcStartSec: number };

/** An audio lane: peaks of every clip (one canvas, each clip drawn from
 *  its own source's peaks, scaled by its level) under the clip blocks.
 *  Memoized and redrawn only when what it shows changes — never per
 *  playhead tick. */
export const ClipWaveLane = memo(function ClipWaveLane({
  clips,
  waveOf,
  view,
  width,
  shiftSec,
  ghost,
  tone,
  selected,
  edges,
  height,
}: {
  clips: readonly Clip[];
  /** Peaks by source key (`sourceKey`). */
  waveOf: (key: string) => SourceWave;
  view: TimelineView;
  width: number;
  /** Shift of the take's own clips (the A/V-offset preview). */
  shiftSec: number;
  /** Also draw the un-shifted position faintly (pending offset preview). */
  ghost: boolean;
  tone: 'audio' | 'reference' | 'backing';
  selected: ReadonlySet<string>;
  edges: boolean;
  /** Lane height (px) — the canvas repaints when it changes. */
  height: number;
}) {
  const ref = useRef<HTMLCanvasElement | null>(null);
  const groups = new Map<string, Clip[]>();
  for (const c of clips) {
    const k = sourceKey(c.source);
    groups.set(k, [...(groups.get(k) ?? []), c]);
  }
  const waves = [...groups.keys()].map((k) => [k, waveOf(k)] as const);
  const loading = waves.some(([, w]) => w.wave === undefined);
  const failed = waves.length > 0 && waves.every(([, w]) => w.wave === null);
  const sig = waves.map(([k, w]) => `${k}:${w.wave ? w.wave.peaks.length : String(w.wave)}:${w.srcStartSec}`).join('|');
  const paint = useRef<() => void>(() => {});
  paint.current = () => {
    const canvas = ref.current;
    if (!canvas) return;
    let first = true;
    for (const [k, w] of waves) {
      if (!w.wave) continue;
      const take = k === 'take';
      drawClipPeaks(
        canvas,
        w.wave,
        w.srcStartSec,
        paintClipsOf(groups.get(k) ?? []),
        view,
        take ? shiftSec : 0,
        take && ghost ? [{ shift: 0, alpha: 0.25 }, { shift: 1, alpha: 1 }] : [{ shift: 1, alpha: 1 }],
        first,
      );
      first = false;
    }
    if (first) canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
  };
  // `waves` / `groups` are captured through `sig` + `clips`.
  useLayoutEffect(() => paint.current(), [sig, clips, view, width, shiftSec, ghost, height]);
  // Zoom detail arriving later repaints once per frame.
  useEffect(() => {
    let frame = 0;
    const off = onPeakDetail(() => {
      if (!frame) frame = requestAnimationFrame(() => {
        frame = 0;
        paint.current();
      });
    });
    return () => {
      off();
      cancelAnimationFrame(frame);
    };
  }, []);
  return (
    <>
      {loading && clips.length > 0 && <div className="take-lane-skeleton absolute inset-0" aria-hidden />}
      {failed && <div className="absolute inset-0 flex items-center px-2 text-meta t-tertiary">Waveform unavailable</div>}
      <canvas ref={ref} className="take-lane-canvas pointer-events-none absolute inset-0 h-full w-full" data-tone={tone} aria-hidden />
      <ClipBlocks clips={clips} view={view} width={width} selected={selected} edges={edges} />
    </>
  );
});

/** Where source time `srcSec` of `source` plays on track `t` (s), via the
 *  first clip covering it; null when it was cut out. */
export const sourceToTimeline = (t: Track, sourceKind: string, srcSec: number): number | null => {
  const ms = srcSec * 1000;
  for (const c of t.clips) {
    if (c.source.kind !== sourceKind) continue;
    if (ms >= c.src_in_ms && ms < c.src_out_ms) return (c.at_ms + (ms - c.src_in_ms)) / 1000;
  }
  return null;
};

/** First-click marker over a lane at `x` px: purely visual (no layout), the
 *  flag at its top carries the tooltip. */
export const ClickMarker = ({ x, sec, lane }: { x: number; sec: number; lane: string }) => (
  <div className="take-tr-click" style={{ left: x }} role="img" aria-label={`${lane}: ${formatFirstClick(sec)}`}>
    <Tooltip label={formatFirstClick(sec)} side="top">
      <span className="take-tr-click-flag" />
    </Tooltip>
  </div>
);

/** Where a lane's first click sits on the take's timeline (s), shifted like
 *  the lane is drawn; null when none was detected. */
export const firstClickAt = (wave: TrackWaveform | null | undefined, shiftSec: number): number | null =>
  wave && typeof wave.first_click_ms === 'number'
    ? wave.start_ms / 1000 + shiftSec + wave.first_click_ms / 1000
    : null;

/** Frames of one picture source, its length (s) and aspect. */
export type SourceStrip = { strip: TakeFilmstrip | null | undefined; sourceSec: number; aspect: number };

/** Video lane: each clip shows lane-height tiles of the frames it plays
 *  (frame nearest each tile's centre, in its source's time); gaps stay
 *  empty. */
export const ClipFilmLane = memo(function ClipFilmLane({
  clips,
  stripOf,
  view,
  width,
  selected,
  edges,
  height,
}: {
  clips: readonly Clip[];
  /** Frames by source key (`sourceKey`). */
  stripOf: (key: string) => SourceStrip;
  view: TimelineView;
  width: number;
  selected: ReadonlySet<string>;
  edges: boolean;
  /** Lane height (px): tiles keep the picture's shape at it. */
  height: number;
}) {
  const pxPerSec = view.span > 0 ? width / view.span : 0;
  const tiles = (c: Clip, box: { left: number; w: number }) => {
    const { strip, sourceSec, aspect } = stripOf(sourceKey(c.source));
    if (strip === undefined) return <div className="take-lane-skeleton absolute inset-0" aria-hidden />;
    if (strip === null || strip.frames.length === 0 || sourceSec <= 0 || pxPerSec <= 0) return null;
    const tileW = Math.max(24, Math.round(height * (aspect > 0 ? aspect : 16 / 9)));
    const n = strip.frames.length;
    const out: ReactNode[] = [];
    // Tile positions inside the block; only those on screen.
    const first = Math.max(0, Math.floor(-box.left / tileW));
    for (let k = first, x = first * tileW; x < box.w && box.left + x < width; k++, x += tileW) {
      const srcT = c.src_in_ms / 1000 + (x + tileW / 2) / pxPerSec;
      const i = Math.min(n - 1, Math.max(0, Math.floor((srcT / sourceSec) * n)));
      out.push(
        <div
          key={k}
          className="take-film-tile absolute top-0 h-full"
          style={{ left: x, width: tileW, backgroundImage: `url("${strip.frames[i]}")` }}
        />,
      );
    }
    return out;
  };
  return <ClipBlocks clips={clips} view={view} width={width} selected={selected} edges={edges} tiles={tiles} />;
});
