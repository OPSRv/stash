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
  /** Only with `scroll={false}`: in the compact container tier (< 672 px)
   *  the fixed-height column turns into a vertical scroller — rows stop
   *  shrinking and the `flex-1` child keeps `--stack-fill-min-h` (60dvh).
   *  Default `true`; pass `false` for screens that must stay fixed. */
  stackScroll?: boolean;
  className?: string;
  /** Accessible name when the canvas is a landmark region. */
  ariaLabel?: string;
};

/// Bento page scaffold: the padded `--bg-window` canvas a screen's cards sit
/// on. Owns the outer padding (`--sp-canvas`), the vertical gap between
/// rows of cards (`--sp-gap`) and the optional page header row. Modules
/// should never hand-roll `p-4 space-y-4` wrappers — use this, then lay
/// cards out with `CardGrid`.
///
/// Responsive: the outer element is a CSS query container, so anything
/// inside can use the container tiers `@max-5xl:` (medium, < 1024 px) and
/// `@max-2xl:` (compact, < 672 px). `className` lands on the inner padded
/// flex column (a container cannot query itself, hence two elements).
export const PageCanvas = ({
  title,
  subtitle,
  actions,
  children,
  scroll = true,
  stackScroll = true,
  className = '',
  ariaLabel,
}: PageCanvasProps) => (
  <div aria-label={ariaLabel} className="@container h-full min-h-0 w-full">
    <div
      data-stack-scroll={!scroll && stackScroll ? '' : undefined}
      className={`page-canvas h-full min-h-0 w-full flex flex-col gap-(--sp-gap) p-(--sp-canvas) ${
        scroll ? 'overflow-y-auto' : 'overflow-hidden'
      } ${className}`}
    >
      {(title != null || actions != null) && (
        <header className="shrink-0 flex items-end justify-between gap-x-4 gap-y-2 px-1 @max-2xl:flex-wrap @max-2xl:items-start">
          <div className="min-w-0 @max-2xl:w-full">
            {title != null && (
              <h1 className="m-0 t-primary text-heading font-semibold truncate">{title}</h1>
            )}
            {subtitle != null && (
              <div className="mt-0.5 t-tertiary text-body truncate">{subtitle}</div>
            )}
          </div>
          {actions != null && (
            <div className="shrink-0 flex items-center gap-2 @max-2xl:max-w-full @max-2xl:shrink @max-2xl:flex-wrap">
              {actions}
            </div>
          )}
        </header>
      )}
      {children}
    </div>
  </div>
);

type CardGridProps = {
  children: ReactNode;
  /** Fixed column count. Wins over `minItem`. */
  cols?: number;
  /** Responsive auto-fit: columns are at least this many px wide (capped at
   *  the container width, so a tile never overflows a narrow column). */
  minItem?: number;
  /** Columns in the medium container tier (< 1024 px). Default: 2 when
   *  `cols >= 3`, otherwise unchanged. */
  colsMedium?: number;
  /** Columns in the compact container tier (< 672 px). Default: 1 for `cols`
   *  and custom `gridTemplateColumns` grids; `minItem` grids keep auto-fit. */
  colsCompact?: number;
  /** Stretch to fill the remaining canvas height (rows share it). Once
   *  stacked (compact tier) the grid sizes to its content instead. */
  fill?: boolean;
  className?: string;
  /** A `gridTemplateColumns` here becomes the desktop template (it still
   *  collapses per `colsMedium` / `colsCompact`). */
  style?: CSSProperties;
};

const repeatCols = (n: number) => `repeat(${n}, minmax(0, 1fr))`;

/// Grid of bento cards with the canonical `--sp-gap` gutter. Use `cols` for
/// a deliberate composition (4 hero gauges), `minItem` for homogeneous
/// tiles (quick actions, stat cards). For asymmetric rows pass your own
/// `style={{ gridTemplateColumns: '1.5fr 1fr' }}`.
/// Responsive by default (container tiers, see PageCanvas): `cols >= 3`
/// drops to 2 columns in medium, `cols` / custom templates drop to 1 in
/// compact; override with `colsMedium` / `colsCompact`.
export const CardGrid = ({
  children,
  cols,
  minItem = 220,
  colsMedium,
  colsCompact,
  fill = false,
  className = '',
  style,
}: CardGridProps) => {
  const { gridTemplateColumns: customCols, ...rest } = style ?? {};
  const desktop =
    customCols != null
      ? String(customCols)
      : cols
        ? repeatCols(cols)
        : `repeat(auto-fit, minmax(min(100%, ${minItem}px), 1fr))`;
  const fixedLayout = customCols != null || cols != null;
  const medium = colsMedium ?? (cols != null && cols >= 3 && customCols == null ? 2 : undefined);
  const compact = colsCompact ?? (fixedLayout ? 1 : undefined);
  // All three are always set: custom properties inherit, so a nested grid
  // must never pick up its parent's tier templates.
  const mediumCols = medium != null ? repeatCols(medium) : desktop;
  const vars = {
    '--cg-cols': desktop,
    '--cg-cols-md': mediumCols,
    '--cg-cols-sm': compact != null ? repeatCols(compact) : mediumCols,
  } as CSSProperties;
  return (
    <div
      className={`card-grid grid gap-(--sp-gap) ${fill ? 'card-grid--fill' : 'shrink-0'} ${className}`}
      style={{ ...vars, ...rest }}
    >
      {children}
    </div>
  );
};
