import type { ReactNode } from 'react';
import { Tooltip } from './Tooltip';

export type SegmentOption<T extends string = string> = {
  value: T;
  label: ReactNode;
  icon?: ReactNode;
  disabled?: boolean;
  title?: string;
};

type SegmentedControlProps<T extends string> = {
  options: ReadonlyArray<SegmentOption<T>>;
  value: T;
  onChange: (v: T) => void;
  size?: 'sm' | 'md';
  className?: string;
  ariaLabel?: string;
};

// Outer heights incl. the 4 px track padding: sm 36 / md 40 — matching
// the Button / Input control heights they sit next to.
const padding: Record<'sm' | 'md', string> = {
  sm: 'h-7 px-3 text-meta',
  md: 'h-8 px-4 text-body',
};

export const SegmentedControl = <T extends string>({
  options,
  value,
  onChange,
  size = 'md',
  className = '',
  ariaLabel,
}: SegmentedControlProps<T>) => (
  // `max-w-full` + own horizontal scroll: in a narrow container the track
  // never pushes its parent wider — extra segments swipe (no scrollbar).
  <div
    className={`seg no-scrollbar flex max-w-full min-w-0 overflow-x-auto font-medium ${className}`}
    role="radiogroup"
    aria-label={ariaLabel}
  >
    {options.map((opt) => {
      const active = opt.value === value;
      return (
        <Tooltip key={opt.value} label={opt.title}>
          <button
            type="button"
            role="radio"
            aria-checked={active}
            aria-label={opt.title}
            disabled={opt.disabled}
            data-seg-title={opt.title}
            onClick={() => onChange(opt.value)}
            className={`shrink-0 rounded-full inline-flex items-center justify-center gap-1.5 whitespace-nowrap ring-focus disabled:opacity-35 disabled:cursor-not-allowed ${padding[size]} ${active ? 'on' : ''}`}
          >
            {opt.icon}
            {opt.label}
          </button>
        </Tooltip>
      );
    })}
  </div>
);
