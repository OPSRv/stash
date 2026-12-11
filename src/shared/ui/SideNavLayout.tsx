import { createContext, useRef, type ReactNode } from 'react';
import { useContainerTier, type ContainerTier } from '../hooks/useContainerTier';

/// Container tier of the enclosing `SideNavLayout`; `wide` outside one, so a
/// bare `SideNav` keeps its fixed desktop behaviour.
export const SideNavTierContext = createContext<ContainerTier>('wide');

type SideNavLayoutProps = {
  /** The `SideNav` (rendered inside the layout's padded nav slot). */
  nav: ReactNode;
  /** The content pane — one element that takes `flex-1 min-w-0 min-h-0`
   *  (usually a `<main>` / `<section>` hosting a `PageCanvas`). */
  children: ReactNode;
  className?: string;
};

/// Responsive scaffold for "SideNav + page" screens (System, Settings).
/// Measures its own width and feeds the tier to the `SideNav` inside:
/// - wide (≥ 1024 px): nav column on the left, as before;
/// - medium (< 1024 px): the nav becomes the 68 px icon rail;
/// - compact (< 672 px): the layout flips to a column and the nav becomes a
///   horizontal pill strip above the content.
/// Owns the nav slot padding (`--sp-canvas`), so the content's PageCanvas
/// keeps the canonical gutter on every side.
export const SideNavLayout = ({ nav, children, className = '' }: SideNavLayoutProps) => {
  const ref = useRef<HTMLDivElement>(null);
  const tier = useContainerTier(ref);
  const compact = tier === 'compact';
  return (
    <SideNavTierContext.Provider value={tier}>
      <div
        ref={ref}
        data-tier={tier}
        className={`h-full min-h-0 w-full flex ${compact ? 'flex-col' : ''} ${className}`}
      >
        <div
          className={
            compact
              ? 'shrink-0 min-w-0 px-(--sp-canvas) pt-(--sp-canvas)'
              : 'shrink-0 h-full min-h-0 py-(--sp-canvas) pl-(--sp-canvas)'
          }
        >
          {nav}
        </div>
        {children}
      </div>
    </SideNavTierContext.Provider>
  );
};
