import type { MouseEvent, ReactNode } from 'react';
import { Tooltip } from './Tooltip';

export type CardTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger';
export type CardPadding = 'none' | 'sm' | 'md' | 'lg';
export type CardElevation = 'flat' | 'raised';

type CardHeaderProps = {
  /** Card title — `text-title`, medium weight, sentence case. */
  title: ReactNode;
  /** Muted caption under (or, with `inline`, next to) the title. */
  subtitle?: ReactNode;
  /** Right-side slot: one round `IconButton size="lg"`, a small pill
   *  control (`Button size="sm"`, `SegmentedControl size="sm"`), or a
   *  value readout. Keep it to one or two items. */
  action?: ReactNode;
  /** Optional leading glyph, rendered in a 36 px accent-soft circle. */
  icon?: ReactNode;
  className?: string;
};

/// The bento card header row: title (+ caption) on the left, one action
/// on the right. Rendered by `Card` when `heading` is passed; exported so
/// custom surfaces (virtualised lists, split cards) can reuse the exact
/// same row. Narrow cards: the title truncates down to 8rem, below that the
/// action wraps onto its own line (right-aligned) instead of crushing it.
export const CardHeader = ({ title, subtitle, action, icon, className = '' }: CardHeaderProps) => (
  <div className={`flex flex-wrap items-center gap-x-3 gap-y-2 min-h-9 ${className}`}>
    {icon != null && (
      <span
        aria-hidden
        className="shrink-0 w-9 h-9 rounded-full inline-flex items-center justify-center accent-fg [background:var(--accent-soft)]"
      >
        {icon}
      </span>
    )}
    <div className="min-w-[min(8rem,100%)] flex-1 basis-0">
      <div className="t-primary text-title font-medium truncate">{title}</div>
      {subtitle != null && <div className="t-tertiary text-meta truncate">{subtitle}</div>}
    </div>
    {action != null && (
      <div className="shrink-0 max-w-full ml-auto flex flex-wrap items-center justify-end gap-2">
        {action}
      </div>
    )}
  </div>
);

type Props = {
  children?: ReactNode;
  /** Header row title. When set, the card renders a `CardHeader` above
   *  `children` (separated by a 16 px gap, no hairline). */
  heading?: ReactNode;
  subheading?: ReactNode;
  headerAction?: ReactNode;
  headerIcon?: ReactNode;
  tone?: CardTone;
  padding?: CardPadding;
  elevation?: CardElevation;
  /** `card` = the bento `--r-card` (22 px) radius — use it for every card
   *  that sits on a PageCanvas. */
  rounded?: 'md' | 'lg' | 'xl' | 'card';
  onClick?: (e: MouseEvent<HTMLElement>) => void;
  title?: string;
  className?: string;
  ariaLabel?: string;
};

// sm 12 / md 16 / lg 20 (= `--sp-card`, the bento default).
const padClass: Record<CardPadding, string> = {
  none: '',
  sm: 'p-3',
  md: 'p-4',
  lg: 'p-(--sp-card)',
};

const roundedClass = {
  md: 'rounded-md',
  lg: 'rounded-lg',
  xl: 'rounded-xl',
  card: 'rounded-[var(--r-card)]',
} as const;

const toneClass: Record<CardTone, string> = {
  neutral: '',
  accent: 'stash-card--accent',
  success: 'stash-card--success',
  warning: 'stash-card--warning',
  danger: 'stash-card--danger',
};

export const Card = ({
  children,
  heading,
  subheading,
  headerAction,
  headerIcon,
  tone = 'neutral',
  padding = 'md',
  elevation = 'flat',
  rounded = 'lg',
  onClick,
  title,
  ariaLabel,
  className = '',
}: Props) => {
  const elev = elevation === 'raised' ? 'pane pane-elev' : 'stash-card--flat';
  const base = [
    'stash-card',
    elev,
    roundedClass[rounded],
    padClass[padding],
    toneClass[tone],
    onClick ? 'ring-focus cursor-pointer text-left w-full transition-colors' : '',
    className,
  ]
    .filter(Boolean)
    .join(' ');

  const body =
    heading != null ? (
      <>
        <CardHeader
          title={heading}
          subtitle={subheading}
          action={headerAction}
          icon={headerIcon}
          className={children != null ? 'mb-4' : ''}
        />
        {children}
      </>
    ) : (
      children
    );

  if (onClick) {
    return (
      <Tooltip label={title}>
        <button type="button" onClick={onClick} aria-label={ariaLabel} className={base}>
          {body}
        </button>
      </Tooltip>
    );
  }
  return (
    <Tooltip label={title}>
      <div aria-label={ariaLabel} className={base}>
        {body}
      </div>
    </Tooltip>
  );
};
