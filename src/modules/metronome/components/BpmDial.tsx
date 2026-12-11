import { useCallback, useEffect, useRef, useState } from 'react';
import { BPM_MAX, BPM_MIN, tempoName } from '../metronome.constants';

type Props = {
  bpm: number;
  onChange: (bpm: number) => void;
  /** Pulse trigger — increment from parent on every beat. */
  pulseSeq: number;
  pulseAccent: boolean;
  isPlaying: boolean;
  /** Outer diameter in px. */
  size?: number;
  /** Allowed range for the current meter + unit (default 40–240). */
  min?: number;
  max?: number;
  /** Note BPM counts when it isn't a plain quarter (`♩.`, `♪`, …). */
  unit?: string;
  /** Felt-beat tempo for the Italian marking (defaults to `bpm`). */
  nameBpm?: number;
};

/** Arc thickness relative to the dial diameter — chunky, like `RangeSlider`. */
const STROKE_RATIO = 0.055;
/** Sweep of the tempo arc; the 100° gap sits at the bottom. */
const SWEEP = 260;
/** Arc starts at ~7:40 (230° clockwise from 12 o'clock) and ends at ~4:20. */
const START_DEG = 230;

const clampTo = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, Math.round(v)));
const clamp = (v: number) => clampTo(v, BPM_MIN, BPM_MAX);

const polar = (cx: number, cy: number, r: number, deg: number) => {
  const rad = ((deg - 90) * Math.PI) / 180;
  return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) };
};

const arcPath = (cx: number, cy: number, r: number, startDeg: number, endDeg: number): string => {
  const start = polar(cx, cy, r, startDeg);
  const end = polar(cx, cy, r, endDeg);
  const large = endDeg - startDeg > 180 ? 1 : 0;
  return `M ${start.x} ${start.y} A ${r} ${r} 0 ${large} 1 ${end.x} ${end.y}`;
};

/** The tempo dial — a flat accent arc on `--bg-track` around the hero BPM
 *  numeral. Drag along the arc, scroll, or focus it and use the arrow keys
 *  (Shift = ±5). A thin accent ring pulses on every beat while playing. */
export const BpmDial = ({
  bpm,
  onChange,
  pulseSeq,
  pulseAccent,
  isPlaying,
  size = 180,
  min = BPM_MIN,
  max = BPM_MAX,
  unit,
  nameBpm,
}: Props) => {
  const SIZE = size;
  const lo = min;
  const hi = max;
  const fit = (v: number) => clampTo(v, lo, hi);
  const marking = tempoName(nameBpm ?? bpm);
  const STROKE = Math.max(6, Math.round(SIZE * STROKE_RATIO));
  const RADIUS = SIZE / 2 - STROKE / 2 - 2;
  const cx = SIZE / 2;
  const cy = SIZE / 2;
  const fraction = (Math.min(hi, Math.max(lo, bpm)) - lo) / (hi - lo);
  const endDeg = START_DEG + fraction * SWEEP;
  const trackPath = arcPath(cx, cy, RADIUS, START_DEG, START_DEG + SWEEP);
  const fillPath = arcPath(cx, cy, RADIUS, START_DEG, Math.max(START_DEG + 0.01, endDeg));
  const head = polar(cx, cy, RADIUS, endDeg);

  const [pulseKey, setPulseKey] = useState(0);
  useEffect(() => {
    if (pulseSeq === 0) return;
    setPulseKey((k) => k + 1);
  }, [pulseSeq]);

  const draggingRef = useRef(false);
  const [dragging, setDragging] = useState(false);
  const svgRef = useRef<SVGSVGElement | null>(null);

  const bpmFromPoint = useCallback(
    (clientX: number, clientY: number): number | null => {
      const svg = svgRef.current;
      if (!svg) return null;
      const rect = svg.getBoundingClientRect();
      const x = clientX - rect.left - cx;
      const y = clientY - rect.top - cy;
      const angle = (Math.atan2(y, x) * 180) / Math.PI + 90;
      let rel = angle - START_DEG;
      while (rel < 0) rel += 360;
      if (rel > SWEEP) {
        rel = rel - SWEEP < 360 - rel ? SWEEP : 0;
      }
      return clampTo(lo + (rel / SWEEP) * (hi - lo), lo, hi);
    },
    [cx, cy, lo, hi],
  );

  const onPointerDown = (e: React.PointerEvent) => {
    draggingRef.current = true;
    setDragging(true);
    (e.target as Element).setPointerCapture?.(e.pointerId);
    const next = bpmFromPoint(e.clientX, e.clientY);
    if (next !== null) onChange(next);
  };
  const onPointerMove = (e: React.PointerEvent) => {
    if (!draggingRef.current) return;
    const next = bpmFromPoint(e.clientX, e.clientY);
    if (next !== null) onChange(next);
  };
  const onPointerUp = (e: React.PointerEvent) => {
    draggingRef.current = false;
    setDragging(false);
    (e.target as Element).releasePointerCapture?.(e.pointerId);
  };

  // Accumulate wheel delta so a trackpad's stream of tiny deltas advances the
  // tempo evenly instead of jumping a full BPM per micro-event; a notch of a
  // mouse wheel still steps cleanly once the threshold is crossed.
  const wheelAccum = useRef(0);
  const onWheel = (e: React.WheelEvent) => {
    e.preventDefault();
    const THRESHOLD = 28;
    wheelAccum.current += e.deltaY;
    let steps = 0;
    while (wheelAccum.current <= -THRESHOLD) {
      steps += 1;
      wheelAccum.current += THRESHOLD;
    }
    while (wheelAccum.current >= THRESHOLD) {
      steps -= 1;
      wheelAccum.current -= THRESHOLD;
    }
    if (steps !== 0) onChange(fit(bpm + steps * (e.shiftKey ? 5 : 1)));
  };

  // Keyboard while the dial itself is focused. Stops propagation so a host
  // (Valeton editor) never sees the same arrow press.
  const onKeyDown = (e: React.KeyboardEvent) => {
    const step = e.shiftKey ? 5 : 1;
    let next: number | null = null;
    if (e.key === 'ArrowUp' || e.key === 'ArrowRight') next = bpm + step;
    else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') next = bpm - step;
    else if (e.key === 'PageUp') next = bpm + 10;
    else if (e.key === 'PageDown') next = bpm - 10;
    else if (e.key === 'Home') next = lo;
    else if (e.key === 'End') next = hi;
    if (next === null) return;
    e.preventDefault();
    e.stopPropagation();
    onChange(fit(next));
  };

  return (
    <div
      className="metro-dial ring-focus"
      style={{ width: SIZE, height: SIZE }}
      data-playing={isPlaying}
      data-testid="bpm-dial"
      role="slider"
      tabIndex={0}
      aria-label="Tempo"
      aria-valuemin={lo}
      aria-valuemax={hi}
      aria-valuenow={bpm}
      aria-valuetext={`${unit ? `${unit} = ` : ''}${bpm} BPM, ${marking}`}
      onKeyDown={onKeyDown}
    >
      <svg
        ref={svgRef}
        width={SIZE}
        height={SIZE}
        viewBox={`0 0 ${SIZE} ${SIZE}`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onWheel={onWheel}
        className="metro-dial-svg"
        aria-hidden="true"
      >
        <path d={trackPath} fill="none" stroke="var(--bg-track)" strokeWidth={STROKE} strokeLinecap="round" />
        <path
          d={fillPath}
          fill="none"
          stroke="var(--stash-accent)"
          strokeWidth={STROKE}
          strokeLinecap="round"
          style={{ transition: dragging ? 'none' : 'd 200ms cubic-bezier(0.2,0,0,1)' }}
        />
        {/* Flat handle — a solid dot at the arc head, a touch wider than the arc. */}
        <circle cx={head.x} cy={head.y} r={STROKE * 0.85} fill="var(--stash-accent)" />

        {pulseKey > 0 && (
          <circle
            key={pulseKey}
            cx={cx}
            cy={cy}
            r={RADIUS - STROKE * 1.8}
            fill="none"
            className="metro-pulse"
            data-accent={pulseAccent || undefined}
            stroke="var(--stash-accent)"
            strokeWidth={pulseAccent ? 2.5 : 1.5}
          />
        )}
      </svg>
      <div className="metro-dial-readout" aria-hidden="true">
        <span className="metro-bpm-hero t-primary" style={{ fontSize: Math.round(SIZE * 0.3) }}>
          {bpm}
        </span>
        <span className="text-meta t-secondary">
          {unit ? <span className="metro-dial-unit">{unit} · </span> : null}
          {marking}
        </span>
      </div>
    </div>
  );
};

export const __test = { arcPath, polar, clamp };
