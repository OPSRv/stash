import type { ReactNode } from 'react';

type Props = {
  /// 0..1 filled arc ratio.
  value: number;
  size?: number;
  thickness?: number;
  label: ReactNode;
  sublabel?: ReactNode;
};

/// Fraction of the full circle the gauge sweeps: a 270° arc with the gap
/// centred at the bottom.
const SWEEP = 0.75;
/// SVG circles start at 3 o'clock; rotating by 135° puts the arc start at
/// the bottom-left so the 90° gap sits symmetric around 6 o'clock.
const START_DEG = 135;

/// Monochrome + accent gauge: neutral `--bg-track` arc with a solid accent
/// value arc on top, round caps, no glow and no per-metric colour.
export const RadialGauge = ({ value, size = 96, thickness = 9, label, sublabel }: Props) => {
  const clamped = Math.max(0, Math.min(1, value));
  const radius = (size - thickness) / 2;
  const circumference = 2 * Math.PI * radius;
  const arc = circumference * SWEEP;
  const dash = arc * clamped;
  const center = size / 2;
  const transform = `rotate(${START_DEG} ${center} ${center})`;
  return (
    <div
      className="relative inline-flex items-center justify-center"
      style={{ width: size, height: size }}
    >
      <svg width={size} height={size} className="relative" aria-hidden>
        <circle
          cx={center}
          cy={center}
          r={radius}
          fill="none"
          stroke="var(--bg-track)"
          strokeWidth={thickness}
          strokeLinecap="round"
          strokeDasharray={`${arc} ${circumference}`}
          transform={transform}
        />
        {/* A zero-length dash with round caps would still paint a dot, so
            the value arc is hidden entirely at 0. */}
        <circle
          cx={center}
          cy={center}
          r={radius}
          fill="none"
          stroke="var(--stash-accent)"
          strokeWidth={thickness}
          strokeLinecap="round"
          strokeDasharray={`${dash} ${circumference}`}
          transform={transform}
          opacity={dash > 0 ? 1 : 0}
          style={{ transition: 'stroke-dasharray 400ms ease' }}
        />
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center text-center">
        <div className="t-primary font-semibold text-title leading-tight">{label}</div>
        {sublabel && (
          <div className="t-tertiary text-meta leading-tight mt-0.5">{sublabel}</div>
        )}
      </div>
    </div>
  );
};
