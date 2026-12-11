import { useContext, useLayoutEffect, useRef, type ReactNode } from 'react';
import { Tooltip } from './Tooltip';
import { SideNavTierContext } from './SideNavLayout';

export type SideNavItem<T extends string> = {
  id: T;
  label: string;
  /** ~14 px glyph, `currentColor` stroke. Rendered in a 28 px circle. */
  icon: ReactNode;
  /** Longer description, surfaced as the hover tooltip. */
  hint?: string;
  /** Small trailing marker (Badge, count). */
  badge?: ReactNode;
};

export type SideNavGroup<T extends string> = {
  id: string;
  /** Quiet uppercase group label. Omit for an unlabeled group. */
  label?: string;
  items: SideNavItem<T>[];
};

type SideNavProps<T extends string> = {
  groups: SideNavGroup<T>[];
  value: T;
  onChange: (id: T) => void;
  /** Accessible name of the navigation. */
  ariaLabel: string;
  /** `tabs` → `role="tablist"` + `role="tab"`/`aria-selected` (the items
   *  switch panels in place). `nav` → `<nav>` + `aria-current="page"`. */
  semantics?: 'tabs' | 'nav';
  /** Icon-only rail: round chips with the label in a tooltip. Inside a
   *  `SideNavLayout` the rail is also forced in the medium tier. */
  collapsed?: boolean;
  /** Slot above the list (search field, collapse toggle). */
  header?: ReactNode;
  /** Slot under the list (empty-filter message, footer actions). */
  footer?: ReactNode;
  /** Expanded width in px (default 232). Collapsed is always 68. */
  width?: number;
  className?: string;
};

/// Floating bento sidebar: a rounded `--bg-pane` card column that sits on
/// the page canvas (never a full-height strip glued to the window edge).
/// Each item is a pill row — accent-soft glyph circle + label; the active
/// item gets the elevated row tint and a solid accent circle. Shared by
/// System and Settings; any module with a section list should use it.
/// Responsive only inside a `SideNavLayout` (which measures the layout
/// width): medium tier → the 68 px icon rail (header/footer hidden),
/// compact tier → a horizontal, swipeable pill strip above the content.
export const SideNav = <T extends string>({
  groups,
  value,
  onChange,
  ariaLabel,
  semantics = 'nav',
  collapsed: collapsedProp = false,
  header: headerProp,
  footer: footerProp,
  width = 232,
  className = '',
}: SideNavProps<T>) => {
  const tier = useContext(SideNavTierContext);
  const isTabs = semantics === 'tabs';
  if (tier === 'compact') {
    return (
      <SideNavStrip
        groups={groups}
        value={value}
        onChange={onChange}
        ariaLabel={ariaLabel}
        isTabs={isTabs}
        className={className}
      />
    );
  }
  const autoRail = tier === 'medium';
  const collapsed = collapsedProp || autoRail;
  // The slots are designed for the expanded column (search fields etc.);
  // an automatic rail has no room for them.
  const header = autoRail ? undefined : headerProp;
  const footer = autoRail ? undefined : footerProp;
  const listProps = isTabs
    ? { role: 'tablist' as const, 'aria-orientation': 'vertical' as const, 'aria-label': ariaLabel }
    : {};

  const body = (
    <>
      {header != null && <div className="shrink-0 px-1 pb-2">{header}</div>}
      <div
        {...listProps}
        className={`flex-1 min-h-0 overflow-y-auto flex flex-col ${
          collapsed ? 'items-center gap-1.5' : 'gap-0.5'
        }`}
      >
        {groups.map((g, gi) => {
          if (g.items.length === 0) return null;
          return (
            <div
              key={g.id}
              role={isTabs ? 'presentation' : undefined}
              className={`flex flex-col ${collapsed ? 'items-center gap-1.5' : 'gap-0.5'} ${
                gi > 0 ? (collapsed ? 'pt-2' : 'pt-3') : ''
              }`}
            >
              {g.label && !collapsed && (
                <div className="stash-section-label px-3 pb-1.5" aria-hidden={isTabs || undefined}>
                  {g.label}
                </div>
              )}
              {g.items.map((item) => {
                const active = item.id === value;
                const a11y = isTabs
                  ? { role: 'tab' as const, 'aria-selected': active }
                  : { 'aria-current': active ? ('page' as const) : undefined };
                const chip = (
                  <span
                    aria-hidden
                    className={`shrink-0 inline-flex items-center justify-center rounded-full transition-colors duration-150 motion-reduce:transition-none ${
                      collapsed ? 'w-10 h-10' : 'w-7 h-7'
                    } ${
                      active
                        ? '[background:var(--stash-accent)] [color:var(--accent-fg)]'
                        : '[background:var(--accent-soft)] accent-fg'
                    }`}
                  >
                    {item.icon}
                  </span>
                );
                if (collapsed) {
                  return (
                    <Tooltip key={item.id} label={item.label} side="right">
                      <button
                        type="button"
                        {...a11y}
                        aria-label={item.label}
                        onClick={() => onChange(item.id)}
                        className="hit-slop rounded-full ring-focus"
                      >
                        {chip}
                      </button>
                    </Tooltip>
                  );
                }
                return (
                  <Tooltip key={item.id} label={item.hint} side="right">
                    <button
                      type="button"
                      {...a11y}
                      onClick={() => onChange(item.id)}
                      className={`w-full h-10 shrink-0 flex items-center gap-3 pl-1.5 pr-3 rounded-full text-left ring-focus transition-colors duration-150 motion-reduce:transition-none ${
                        active
                          ? '[background:var(--bg-elev)] t-primary'
                          : 't-secondary hover:t-primary hover:[background:var(--bg-hover)]'
                      }`}
                    >
                      {chip}
                      <span className="min-w-0 flex-1 truncate text-body font-medium">
                        {item.label}
                      </span>
                      {item.badge}
                    </button>
                  </Tooltip>
                );
              })}
            </div>
          );
        })}
      </div>
      {footer != null && <div className="shrink-0 pt-2">{footer}</div>}
    </>
  );

  const shellClass = `shrink-0 h-full min-h-0 flex flex-col rounded-[var(--r-card)] [background:var(--bg-pane)] p-3 transition-[width] duration-200 ease-out motion-reduce:transition-none ${
    collapsed ? 'items-center' : ''
  } ${className}`;
  const style = { width: collapsed ? 68 : width };

  return isTabs ? (
    <div className={shellClass} style={style}>
      {body}
    </div>
  ) : (
    <nav aria-label={ariaLabel} className={shellClass} style={style}>
      {body}
    </nav>
  );
};

type SideNavStripProps<T extends string> = {
  groups: SideNavGroup<T>[];
  value: T;
  onChange: (id: T) => void;
  ariaLabel: string;
  isTabs: boolean;
  className: string;
};

/// Compact-tier SideNav: every item of every group in one horizontally
/// scrollable pill strip (no scrollbar — swipe / wheel), the active item
/// kept in view.
const SideNavStrip = <T extends string>({
  groups,
  value,
  onChange,
  ariaLabel,
  isTabs,
  className,
}: SideNavStripProps<T>) => {
  const stripRef = useRef<HTMLDivElement>(null);
  const activeRef = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const strip = stripRef.current;
    const el = activeRef.current;
    if (!strip || !el) return;
    // Scroll only the strip (scrollIntoView would also move the page).
    const start = el.offsetLeft;
    const end = start + el.offsetWidth;
    if (start < strip.scrollLeft) strip.scrollLeft = Math.max(0, start - 8);
    else if (end > strip.scrollLeft + strip.clientWidth) {
      strip.scrollLeft = end - strip.clientWidth + 8;
    }
  }, [value]);
  const items = groups.flatMap((g) => g.items);
  const list = (
    <div
      ref={stripRef}
      {...(isTabs
        ? { role: 'tablist' as const, 'aria-orientation': 'horizontal' as const, 'aria-label': ariaLabel }
        : {})}
      className="no-scrollbar relative flex items-center gap-1 overflow-x-auto"
    >
      {items.map((item) => {
        const active = item.id === value;
        const a11y = isTabs
          ? { role: 'tab' as const, 'aria-selected': active }
          : { 'aria-current': active ? ('page' as const) : undefined };
        return (
          <button
            key={item.id}
            ref={active ? activeRef : undefined}
            type="button"
            {...a11y}
            onClick={() => onChange(item.id)}
            className={`hit-slop h-10 shrink-0 inline-flex items-center gap-2 pl-1.5 pr-3.5 rounded-full whitespace-nowrap ring-focus transition-colors duration-150 motion-reduce:transition-none ${
              active
                ? '[background:var(--bg-elev)] t-primary'
                : 't-secondary hover:t-primary hover:[background:var(--bg-hover)]'
            }`}
          >
            <span
              aria-hidden
              className={`shrink-0 w-7 h-7 inline-flex items-center justify-center rounded-full ${
                active
                  ? '[background:var(--stash-accent)] [color:var(--accent-fg)]'
                  : '[background:var(--accent-soft)] accent-fg'
              }`}
            >
              {item.icon}
            </span>
            <span className="text-body font-medium">{item.label}</span>
            {item.badge}
          </button>
        );
      })}
    </div>
  );
  const shellClass = `w-full min-w-0 rounded-full [background:var(--bg-pane)] p-1.5 ${className}`;
  return isTabs ? (
    <div className={shellClass}>{list}</div>
  ) : (
    <nav aria-label={ariaLabel} className={shellClass}>
      {list}
    </nav>
  );
};
