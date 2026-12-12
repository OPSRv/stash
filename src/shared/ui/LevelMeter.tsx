import { useImperativeHandle, useRef, type CSSProperties, type Ref } from 'react';
import './LevelMeter.css';

export type LevelMeterOrientation = 'horizontal' | 'vertical';

/** Imperative updates for meters driven by an animation-frame loop: writes
 *  straight to the DOM (CSS custom properties), never re-renders React. */
export type LevelMeterHandle = {
  /** `level` / `hold` are 0..1 positions on the meter (see `dbToFraction`
   *  helpers); `hold` < 0 hides the peak tick. */
  set: (level: number, hold?: number, clipped?: boolean) => void;
};

export interface LevelMeterProps {
  /** Initial / static level, 0..1. Live meters update through `ref`. */
  level?: number;
  /** Peak-hold tick, 0..1; omitted or < 0 hides it. */
  hold?: number;
  /** Clip latch (red outline). */
  clipped?: boolean;
  orientation?: LevelMeterOrientation;
  /** Where the amber / red zones start, 0..1 of the scale. */
  warnAt?: number;
  hotAt?: number;
  /** Accessible name — the meter is a static image to assistive tech (a
   *  60 fps value would flood screen readers). */
  label: string;
  className?: string;
  style?: CSSProperties;
  ref?: Ref<LevelMeterHandle>;
}

const clamp01 = (v: number) => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0);

const write = (el: HTMLElement, level: number, hold: number, clipped: boolean) => {
  el.style.setProperty('--lvl', clamp01(level).toFixed(4));
  if (hold >= 0) {
    el.style.setProperty('--hold', clamp01(hold).toFixed(4));
    el.style.setProperty('--hold-on', '1');
  } else {
    el.style.setProperty('--hold-on', '0');
  }
  if (clipped) el.setAttribute('data-clipped', '');
  else el.removeAttribute('data-clipped');
};

/** Thin peak meter (accent → amber → red), horizontal or vertical, with an
 *  optional peak-hold tick and clip latch. Static via props, live via the
 *  imperative `ref.set(...)` (one rAF loop for every meter on screen). */
export const LevelMeter = ({
  level = 0,
  hold,
  clipped = false,
  orientation = 'horizontal',
  warnAt = 0.8,
  hotAt = 0.95,
  label,
  className,
  style,
  ref,
}: LevelMeterProps) => {
  const elRef = useRef<HTMLDivElement | null>(null);
  useImperativeHandle(
    ref,
    () => ({
      set: (lvl, hld = -1, clip = false) => {
        if (elRef.current) write(elRef.current, lvl, hld, clip);
      },
    }),
    [],
  );
  const vars = {
    '--lvl': clamp01(level).toFixed(4),
    '--hold': clamp01(hold ?? 0).toFixed(4),
    '--hold-on': hold !== undefined && hold >= 0 ? '1' : '0',
    '--warn-at': `${clamp01(warnAt) * 100}%`,
    '--hot-at': `${clamp01(hotAt) * 100}%`,
    ...style,
  } as CSSProperties;
  return (
    <div
      ref={elRef}
      role="img"
      aria-label={label}
      data-orientation={orientation}
      data-clipped={clipped || undefined}
      className={['stash-meter', className ?? ''].filter(Boolean).join(' ')}
      style={vars}
    >
      <div className="stash-meter-fill" />
      <div className="stash-meter-hold" />
    </div>
  );
};
