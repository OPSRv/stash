import { accentSolid } from '../theme/accent';

type Props = {
  values: number[];
  /// Fixed pixel size. Ignored when `fluid` is set.
  width?: number;
  height?: number;
  /// Fill the parent box (100% × 100%) instead of a fixed pixel size. The
  /// stroke keeps its width while the path stretches (`non-scaling-stroke`).
  /// Give the parent an explicit height (e.g. `flex-1 min-h-0`).
  fluid?: boolean;
  /// Stroke / area colour. Defaults to the app accent — dashboards stay
  /// monochrome + accent, so only pass this for a deliberately muted
  /// secondary series (e.g. `var(--fg-faint)`).
  color?: string;
  /// Dashed stroke and no area fill — used for a secondary series drawn
  /// next to the primary accent line.
  dashed?: boolean;
  /// Upper bound for the Y axis. Defaults to the max of `values` with a
  /// sensible minimum so a flat zero series doesn't render a sideways line
  /// at the canvas top.
  max?: number;
  /// Lower bound for the Y axis (default 0). Raise it for series that live
  /// far from zero — a tempo climbing 100 → 120 BPM — so the change reads.
  min?: number;
  /// Accessible description; when omitted the chart is decorative.
  label?: string;
};

// Internal coordinate space for fluid mode; the SVG scales it to the box.
const VB_W = 600;
const VB_H = 160;

/// Flat line chart: solid accent stroke over a low-alpha flat accent area
/// (no gradients, no glow — bento redesign rule for charts).
export const Sparkline = ({
  values,
  width = 120,
  height = 32,
  fluid = false,
  color,
  dashed = false,
  max,
  min = 0,
  label,
}: Props) => {
  const c = color ?? accentSolid();
  const w = fluid ? VB_W : width;
  const h = fluid ? VB_H : height;
  const a11y = label ? { role: 'img' as const, 'aria-label': label } : { 'aria-hidden': true };
  const box = fluid
    ? { width: '100%', height: '100%', viewBox: `0 0 ${w} ${h}`, preserveAspectRatio: 'none' as const }
    : { width, height };
  if (values.length === 0) {
    return <svg {...box} {...a11y} className={fluid ? 'block' : undefined} />;
  }
  const top = Math.max(min + 1, max ?? Math.max(1, ...values));
  const step = values.length > 1 ? w / (values.length - 1) : 0;
  // Keep a 2 px headroom so a full-scale value isn't clipped by the stroke.
  const usable = h - 2;
  const points = values
    .map((v, i) => {
      const x = i * step;
      const y = h - ((Math.min(top, Math.max(min, v)) - min) / (top - min)) * usable;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
  const areaPath = `M0,${h} L${points.replace(/ /g, ' L')} L${w},${h} Z`;
  const linePath = `M${points.replace(/ /g, ' L')}`;
  return (
    <svg {...box} {...a11y} className={fluid ? 'block' : undefined}>
      {!dashed && <path d={areaPath} fill={c} fillOpacity={0.12} />}
      <path
        d={linePath}
        stroke={c}
        strokeWidth={fluid ? 2.5 : 1.6}
        fill="none"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeDasharray={dashed ? '4 4' : undefined}
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
};
