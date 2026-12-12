import type { CSSProperties } from 'react';
import './RangeSlider.css';

export interface RangeSliderProps {
  value: number;
  onChange: (v: number) => void;
  min?: number;
  max?: number;
  step?: number;
  label?: string;
  /// Human-readable value for assistive tech (`aria-valuetext`), e.g.
  /// "−6.0 dB" for a fader whose raw value is just a number.
  valueText?: string;
  showFill?: boolean;
  /// `md` (default) — 24 px tall, 22 px thumb. `sm` — 16 px tall with a
  /// thin track and 12 px thumb, for dense rows (mixer track headers).
  size?: 'md' | 'sm';
  /// e.g. reset a fader to its default on double-click.
  onDoubleClick?: () => void;
  disabled?: boolean;
  className?: string;
  style?: CSSProperties;
  id?: string;
  'data-testid'?: string;
  /// Comma-separated RGB triple (e.g. `"236, 72, 153"`) that replaces
  /// the global accent for *this* slider only. Used by per-stem volume
  /// sliders in the Stems mixer where each lane carries its own hue.
  /// When omitted, the slider tracks `--stash-accent-rgb`.
  colorRgb?: string;
}

export const RangeSlider = ({
  value,
  onChange,
  min = 0,
  max = 100,
  step = 1,
  label,
  valueText,
  showFill = true,
  size = 'md',
  onDoubleClick,
  disabled,
  className,
  style: styleProp,
  id,
  'data-testid': dataTestId,
  colorRgb,
}: RangeSliderProps) => {
  const range = max - min;
  const rawPct = range > 0 ? ((value - min) / range) * 100 : 0;
  const pct = Math.min(100, Math.max(0, rawPct));

  const fillStyle: CSSProperties = {};
  if (showFill) {
    (fillStyle as Record<string, string>)['--stash-range-pct'] = `${pct}%`;
  }
  // Per-instance accent override. Scoped via inline custom property
  // so the existing CSS continues to read `rgba(var(--stash-accent-rgb), …)`
  // without per-stem rules.
  if (colorRgb) {
    (fillStyle as Record<string, string>)['--stash-accent-rgb'] = colorRgb;
  }

  const style: CSSProperties | undefined =
    Object.keys(fillStyle).length > 0 || styleProp != null
      ? { ...fillStyle, ...styleProp }
      : undefined;

  return (
    <input
      type="range"
      id={id}
      min={min}
      max={max}
      step={step}
      value={value}
      disabled={disabled}
      aria-label={label}
      aria-valuetext={valueText}
      onChange={(e) => onChange(Number(e.currentTarget.value))}
      onDoubleClick={onDoubleClick}
      data-testid={dataTestId}
      className={[
        'stash-range ring-focus',
        size === 'sm' ? 'stash-range--sm' : '',
        !showFill ? 'stash-range--no-fill' : '',
        className ?? '',
      ]
        .filter(Boolean)
        .join(' ')}
      style={style}
    />
  );
};
