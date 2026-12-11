import type { MouseEvent, ReactNode } from 'react';
import { Tooltip } from './Tooltip';

type IconButtonProps = {
  onClick: (e: MouseEvent<HTMLElement>) => void;
  children: ReactNode;
  title?: string;
  tone?: 'default' | 'danger';
  /** Renders a subtle accent highlight — use for toggle-on / pressed state. */
  active?: boolean;
  stopPropagation?: boolean;
  disabled?: boolean;
  /** Tooltip placement relative to the button. Defaults to `bottom` because
   *  most icon buttons live near the top of a scroll container, and a
   *  top-placed tooltip would clip behind the tabs bar above. */
  tooltipSide?: 'top' | 'bottom' | 'left' | 'right';
  /** `sm` 28 px — dense inline rows. `md` 32 px (default) — hover-reveal
   *  row actions and toolbars, transparent until hovered. `lg` 36 px —
   *  filled round chip on `--bg-elev`: card-header actions, shell actions;
   *  `active` turns it into a solid accent chip. */
  size?: 'sm' | 'md' | 'lg';
  'data-testid'?: string;
};

/** Round icon-only button. Always pass `title` — it feeds both
 *  `aria-label` and the shared Tooltip.
 *  - Default state: transparent (`sm`/`md`) or a filled `--bg-elev` chip
 *    (`lg`). Hover lifts the background and bumps foreground to `--fg`.
 *  - `active` (toggle-on): accent-soft fill + accent glyph; on `lg` a solid
 *    accent chip with `--accent-fg` glyph.
 *  - `tone="danger"`: only colours on hover (red foreground).
 */
export const IconButton = ({
  onClick,
  children,
  title,
  tone = 'default',
  active = false,
  stopPropagation = true,
  disabled = false,
  tooltipSide = 'bottom',
  size = 'md',
  'data-testid': dataTestId,
}: IconButtonProps) => {
  const sizeClass = size === 'sm' ? ' icon-btn--sm' : size === 'lg' ? ' icon-btn--lg' : '';
  const stateClass = active
    ? 'icon-btn-active'
    : tone === 'danger'
      ? 'icon-btn-default icon-btn-danger'
      : 'icon-btn-default';
  return (
    <Tooltip label={title} side={tooltipSide}>
      <button
        type="button"
        aria-label={title}
        aria-pressed={active}
        disabled={disabled}
        onClick={(e) => {
          if (stopPropagation) e.stopPropagation();
          onClick(e);
        }}
        data-testid={dataTestId}
        className={`icon-btn ring-focus ${stateClass}${sizeClass}`}
      >
        {children}
      </button>
    </Tooltip>
  );
};
