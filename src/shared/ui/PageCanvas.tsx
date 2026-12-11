import type { CSSProperties, ReactNode } from 'react';

type PageCanvasProps = {
  /** Page title (`text-heading`). Omit for screens whose first card
   *  already names the content. */
  title?: ReactNode;
  /** Muted caption under the title. */
  subtitle?: ReactNode;
  /** Right side of the page header: status pill, primary action, etc. */
  actions?: ReactNode;
  children: ReactNode;
  /** `true` (default): the canvas itself scrolls (dashboards, settings).
   *  `false`: the canvas is a fixed-height flex column and one child card
   *  is expected to take `flex-1 min-h-0` and scroll internally (lists). */
  scroll?: boolean;
  className?: string;
  /** Accessible name when the canvas is a landmark region. */
  ariaLabel?: string;
};

/// Bento page scaffold: the padded `--bg-window` canvas a screen's cards sit
/// on. Owns the outer padding (`--sp-canvas`), the vertical gap between
/// rows of cards (`--sp-gap`) and the optional page header row. Modules
/// should never hand-roll `p-4 space-y-4` wrappers — use this, then lay
/// cards out with `CardGrid`.
export const PageCanvas = ({
  title,
  subtitle,
  actions,
  children,
  scroll = true,
  className = '',
  ariaLabel,
}: PageCanvasProps) => (
  <div
    aria-label={ariaLabel}
    className={`h-full min-h-0 w-full flex flex-col gap-(--sp-gap) p-(--sp-canvas) ${
      scroll ? 'overflow-y-auto' : 'overflow-hidden'
    } ${className}`}
  >
    {(title != null || actions != null) && (
      <header className="shrink-0 flex items-end justify-between gap-4 px-1">
        <div className="min-w-0">
          {title != null && (
            <h1 className="m-0 t-primary text-heading font-semibold truncate">{title}</h1>
          )}
          {subtitle != null && (
            <div className="mt-0.5 t-tertiary text-body truncate">{subtitle}</div>
          )}
        </div>
        {actions != null && <div className="shrink-0 flex items-center gap-2">{actions}</div>}
      </header>
    )}
    {children}
  </div>
);

type CardGridProps = {
  children: ReactNode;
  /** Fixed column count. Wins over `minItem`. */
  cols?: number;
  /** Responsive auto-fit: columns are at least this many px wide. */
  minItem?: number;
  /** Stretch to fill the remaining canvas height (rows share it). */
  fill?: boolean;
  className?: string;
  style?: CSSProperties;
};

/// Grid of bento cards with the canonical `--sp-gap` gutter. Use `cols` for
/// a deliberate composition (4 hero gauges), `minItem` for homogeneous
/// tiles (quick actions, stat cards). For asymmetric rows pass your own
/// `style={{ gridTemplateColumns: '1.5fr 1fr' }}`.
export const CardGrid = ({
  children,
  cols,
  minItem = 220,
  fill = false,
  className = '',
  style,
}: CardGridProps) => (
  <div
    className={`grid gap-(--sp-gap) ${fill ? 'flex-1 min-h-0' : 'shrink-0'} ${className}`}
    style={{
      gridTemplateColumns: cols
        ? `repeat(${cols}, minmax(0, 1fr))`
        : `repeat(auto-fit, minmax(${minItem}px, 1fr))`,
      ...style,
    }}
  >
    {children}
  </div>
);
