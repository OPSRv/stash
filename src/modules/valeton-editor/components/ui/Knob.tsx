import { useRef } from 'react';
import { displayParam } from '../../lib/actions';
import { roundToStep } from '../../lib/utils';

interface Props {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  disabled: boolean;
  dataId?: string;
  size?: number;
  /** Текст у центрі замість числа (для дискретних параметрів-переліків). */
  display?: string;
  onChange: (value: number) => void;
}

const A_MIN = -135;
const A_MAX = 135;
const SWEEP = A_MAX - A_MIN;

const clamp = (v: number, lo: number, hi: number) =>
  Math.min(hi, Math.max(lo, v));

// точка на колі (0° = вгору, за годинниковою)
const pt = (
  cx: number,
  cy: number,
  r: number,
  deg: number,
): [number, number] => {
  const rad = (deg * Math.PI) / 180;
  return [cx + r * Math.sin(rad), cy - r * Math.cos(rad)];
};

const arcPath = (
  cx: number,
  cy: number,
  r: number,
  a0: number,
  a1: number,
): string => {
  const [x0, y0] = pt(cx, cy, r, a0);
  const [x1, y1] = pt(cx, cy, r, a1);
  const large = Math.abs(a1 - a0) > 180 ? 1 : 0;
  return `M ${x0} ${y0} A ${r} ${r} 0 ${large} 1 ${x1} ${y1}`;
};

/** Поворотна ручка: drag (вертикально), коліщатко та стрілки.
   Shift — точне підлаштування. */
export const Knob = ({
  label,
  value,
  min,
  max,
  step,
  disabled,
  dataId,
  size = 84,
  display,
  onChange,
}: Props) => {
  const drag = useRef<{ y: number; value: number } | null>(null);
  const shown = displayParam(value, step);
  const span = max - min || 1;
  const frac = clamp((shown - min) / span, 0, 1);
  const angle = A_MIN + frac * SWEEP;

  const set = (v: number) => {
    const nv = clamp(roundToStep(v, step), min, max);
    if (nv !== value) onChange(nv);
  };

  const onPointerDown = (e: React.PointerEvent) => {
    if (disabled) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { y: e.clientY, value: shown };
  };
  const onPointerMove = (e: React.PointerEvent) => {
    if (!drag.current) return;
    const sens = (e.shiftKey ? 800 : 200) / span;
    set(drag.current.value + (drag.current.y - e.clientY) / sens);
  };
  const onPointerUp = (e: React.PointerEvent) => {
    drag.current = null;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {}
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (disabled) return;
    if (e.key === 'ArrowUp' || e.key === 'ArrowRight') {
      e.preventDefault();
      set(shown + step);
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') {
      e.preventDefault();
      set(shown - step);
    }
  };

  const text = display ?? String(shown);

  return (
    <div className="flex flex-col items-center gap-2 select-none">
      <div
        role="slider"
        aria-label={label}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={shown}
        aria-valuetext={display}
        aria-disabled={disabled}
        tabIndex={disabled ? -1 : 0}
        data-id={dataId}
        style={{ width: size, height: size }}
        className={`relative touch-none rounded-full outline-none ${disabled ? 'opacity-40' : 'cursor-ns-resize ring-focus'}`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onKeyDown={onKeyDown}
        onWheel={(e) => !disabled && set(shown + (e.deltaY < 0 ? step : -step))}
      >
        {/* Flat dial: neutral 270° track, solid accent fill, accent end dot.
            No hub, no bevel — the value itself sits in the middle. */}
        <svg viewBox="0 0 72 72" className="absolute inset-0 h-full w-full" aria-hidden="true">
          <path
            d={arcPath(36, 36, 31, A_MIN, A_MAX)}
            fill="none"
            stroke="var(--bg-track)"
            strokeWidth={6}
            strokeLinecap="round"
          />
          {angle > A_MIN + 0.5 && (
            <path
              d={arcPath(36, 36, 31, A_MIN, angle)}
              fill="none"
              stroke="var(--stash-accent)"
              strokeWidth={6}
              strokeLinecap="round"
            />
          )}
          <circle cx={pt(36, 36, 31, angle)[0]} cy={pt(36, 36, 31, angle)[1]} r={5} fill="var(--fg)" />
        </svg>
        <span
          className={`absolute inset-0 flex items-center justify-center px-3 text-center font-medium tabular-nums t-primary ${
            text.length > 5 ? 'text-meta' : 'text-title'
          }`}
        >
          {text}
        </span>
      </div>
      <span className="max-w-[96px] truncate text-center text-meta t-tertiary">{label}</span>
    </div>
  );
};
