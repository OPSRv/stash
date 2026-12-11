import { IconButton } from '../../../shared/ui/IconButton';
import { PlusIcon } from '../../../shared/ui/icons';

/** Flat −/value/+ stepper used by the signature and trainer fields in the
 *  setup sheet. Supports click and wheel (up = +step); the ± buttons are
 *  `IconButton`s whose `title` doubles as their accessible name. */

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, Math.round(v)));

const MinusGlyph = () => (
  <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
    <rect x="2" y="5.25" width="8" height="1.5" rx="0.75" fill="currentColor" />
  </svg>
);

type StepperProps = {
  value: number;
  min: number;
  max: number;
  step?: number;
  onChange: (v: number) => void;
  /** Accessible name for the − button (e.g. "Decrease numerator"). */
  decLabel: string;
  /** Accessible name for the + button (e.g. "Increase numerator"). */
  incLabel: string;
  /** Small unit rendered after the value (e.g. "bpm", "bars"). */
  suffix?: string;
  testId?: string;
  /** Min width of the value cell so the row never reflows as digits change. */
  valueWidth?: number;
  /** Custom readout (e.g. `5:00` for seconds). */
  format?: (v: number) => string;
  /** Variable step: the next value in direction `dir` (overrides `step`). */
  next?: (v: number, dir: 1 | -1) => number;
};

export const Stepper = ({
  value,
  min,
  max,
  step = 1,
  onChange,
  decLabel,
  incLabel,
  suffix,
  testId,
  valueWidth = 26,
  format,
  next,
}: StepperProps) => {
  const bump = (dir: 1 | -1) => onChange(clamp(next ? next(value, dir) : value + dir * step, min, max));
  return (
    <div
      className="metro-stepper"
      data-testid={testId}
      onWheel={(e) => {
        e.preventDefault();
        bump(e.deltaY < 0 ? 1 : -1);
      }}
    >
      <IconButton size="sm" title={decLabel} onClick={() => bump(-1)} disabled={value <= min} tooltipSide="top">
        <MinusGlyph />
      </IconButton>
      <span className="metro-stepper-val text-body font-medium t-primary tabular-nums" style={{ minWidth: valueWidth }}>
        {format ? format(value) : value}
        {suffix ? <span className="metro-stepper-unit text-meta t-tertiary">{suffix}</span> : null}
      </span>
      <IconButton size="sm" title={incLabel} onClick={() => bump(1)} disabled={value >= max} tooltipSide="top">
        <PlusIcon size={12} />
      </IconButton>
    </div>
  );
};
