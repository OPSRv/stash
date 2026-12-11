import type { ReactNode } from 'react';

type StatCardProps = {
  /// ~18 px SVG rendered in a 36 px accent-soft circle at the top-right of
  /// the card. Stroke should be `currentColor` — the circle sets the
  /// accent foreground.
  icon?: ReactNode;
  /// Card label at the top-left (e.g. `Free disk`, `Wi-Fi`). Rendered as
  /// the card title — `text-title`, sentence case.
  eyebrow?: ReactNode;
  /// The key value. Rendered at `text-display` (big, light, tabular).
  value: ReactNode;
  /// Muted caption under the value (unit, "of 1 TB", trend).
  hint?: ReactNode;
  /// Optional top-right slot next to the icon (badge, small pill control).
  trailing?: ReactNode;
  /// Optional footer slot under the value (sparkline, two rates, a meter).
  footer?: ReactNode;
  className?: string;
};

/// Bento stat card: title row (label left, icon circle right), one big
/// light numeral, a muted caption, optional footer. Flat `--bg-pane`
/// surface with the `--r-card` radius; the only colour comes from the
/// accent icon circle, so every card follows the user's accent.
export const StatCard = ({
  icon,
  eyebrow,
  value,
  hint,
  trailing,
  footer,
  className = '',
}: StatCardProps) => (
  <div
    className={`rounded-[var(--r-card)] p-(--sp-card) relative overflow-hidden flex flex-col [background:var(--bg-pane)] ${className}`}
  >
    {(eyebrow != null || icon != null || trailing != null) && (
      <div className="flex items-center gap-3 min-h-9">
        <div className="min-w-0 flex-1 t-primary text-title font-medium truncate">{eyebrow}</div>
        {trailing != null && <div className="shrink-0">{trailing}</div>}
        {icon && (
          <div
            aria-hidden
            className="shrink-0 w-9 h-9 rounded-full inline-flex items-center justify-center accent-fg [background:var(--accent-soft)]"
          >
            {icon}
          </div>
        )}
      </div>
    )}
    <div className="mt-3 t-primary text-display tabular-nums truncate">{value}</div>
    {hint != null && <div className="mt-1 t-tertiary text-body truncate">{hint}</div>}
    {footer != null && <div className="mt-4">{footer}</div>}
  </div>
);
