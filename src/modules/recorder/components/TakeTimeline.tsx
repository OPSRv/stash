import { useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { accent } from '../../../shared/theme/accent';
import { formatPreciseTime } from '../recorder.utils';

/** Smallest IN→OUT span the handles allow (s). */
const MIN_REGION_SEC = 0.1;

type DragKind = 'seek' | 'in' | 'out';

type Props = {
  /** Seconds. */
  duration: number;
  current: number;
  /** Effective region (seconds) — `null` while no IN / OUT is set. */
  region: { start: number; end: number } | null;
  loop: boolean;
  onSeek: (t: number) => void;
  onRegionChange: (start: number, end: number) => void;
};

/** Custom scrubber: played progress, a draggable IN/OUT region (trim + loop
 *  markers) and a hover-time bubble. The track is a keyboard slider (arrow
 *  keys are routed through the player's global shortcuts, Home/End here);
 *  each handle is its own slider with fine ±0.1 s arrow steps. */
export const TakeTimeline = ({ duration, current, region, loop, onSeek, onRegionChange }: Props) => {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<DragKind | null>(null);
  const [hover, setHover] = useState<{ t: number; x: number } | null>(null);
  const safeDur = duration > 0 ? duration : 1;
  const pct = (t: number) => `${Math.min(100, Math.max(0, (t / safeDur) * 100))}%`;

  const timeAt = (clientX: number) => {
    const el = trackRef.current;
    if (!el) return { t: 0, x: 0 };
    const rect = el.getBoundingClientRect();
    const x = Math.min(rect.width, Math.max(0, clientX - rect.left));
    return { t: rect.width > 0 ? (x / rect.width) * duration : 0, x };
  };

  const moveHandle = (kind: 'in' | 'out', t: number) => {
    const start = region?.start ?? 0;
    const end = region?.end ?? duration;
    if (kind === 'in') onRegionChange(Math.max(0, Math.min(t, end - MIN_REGION_SEC)), end);
    else onRegionChange(start, Math.min(duration, Math.max(t, start + MIN_REGION_SEC)));
  };

  const apply = (kind: DragKind, t: number) => {
    if (kind === 'seek') onSeek(t);
    else moveHandle(kind, t);
  };

  const startDrag = (kind: DragKind, e: PointerEvent<HTMLElement>) => {
    if (e.button !== 0 || duration <= 0) return;
    e.preventDefault();
    e.stopPropagation();
    dragRef.current = kind;
    trackRef.current?.setPointerCapture?.(e.pointerId);
    apply(kind, timeAt(e.clientX).t);
  };

  const onMove = (e: PointerEvent<HTMLDivElement>) => {
    const pos = timeAt(e.clientX);
    setHover(pos);
    if (dragRef.current) apply(dragRef.current, pos.t);
  };

  const endDrag = (e: PointerEvent<HTMLDivElement>) => {
    dragRef.current = null;
    trackRef.current?.releasePointerCapture?.(e.pointerId);
  };

  const onTrackKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Home') {
      e.preventDefault();
      onSeek(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      onSeek(duration);
    }
  };

  const onHandleKey = (kind: 'in' | 'out') => (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    e.stopPropagation();
    const step = (e.shiftKey ? 1 : 0.1) * (e.key === 'ArrowLeft' ? -1 : 1);
    const base = kind === 'in' ? (region?.start ?? 0) : (region?.end ?? duration);
    moveHandle(kind, base + step);
  };

  const handle = (kind: 'in' | 'out', t: number) => (
    <div
      role="slider"
      tabIndex={0}
      data-own-arrows
      aria-label={kind === 'in' ? 'Loop / trim start (I)' : 'Loop / trim end (O)'}
      aria-valuemin={0}
      aria-valuemax={Math.round(duration * 100) / 100}
      aria-valuenow={Math.round(t * 100) / 100}
      aria-valuetext={formatPreciseTime(t)}
      onPointerDown={(e) => startDrag(kind, e)}
      onKeyDown={onHandleKey(kind)}
      className="take-tl-handle ring-focus"
      data-kind={kind}
      style={{ left: pct(t) }}
    />
  );

  return (
    <div
      ref={trackRef}
      role="slider"
      tabIndex={0}
      aria-label="Seek (← / →)"
      aria-valuemin={0}
      aria-valuemax={Math.round(duration * 100) / 100}
      aria-valuenow={Math.round(current * 100) / 100}
      aria-valuetext={`${formatPreciseTime(current)} of ${formatPreciseTime(duration)}`}
      className="take-tl ring-focus"
      onPointerDown={(e) => startDrag('seek', e)}
      onPointerMove={onMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onPointerLeave={() => setHover(null)}
      onKeyDown={onTrackKey}
    >
      <div className="take-tl-rail">
        <div className="take-tl-played" style={{ width: pct(current) }} />
        {region && (
          <div
            className="take-tl-region"
            data-loop={loop || undefined}
            style={{
              left: pct(region.start),
              width: `calc(${pct(region.end)} - ${pct(region.start)})`,
              background: accent(loop ? 0.32 : 0.18),
            }}
          />
        )}
      </div>
      {region && handle('in', region.start)}
      {region && handle('out', region.end)}
      <div className="take-tl-head" style={{ left: pct(current) }} aria-hidden />
      {hover && duration > 0 && (
        <div className="take-tl-hover text-meta tabular-nums" style={{ left: hover.x }} aria-hidden>
          {formatPreciseTime(hover.t)}
        </div>
      )}
    </div>
  );
};
