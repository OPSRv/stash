import { useLayoutEffect, useState, type RefObject } from 'react';

/// Container tiers of the responsive contract, in px — the same edges as the
/// Tailwind container variants `@max-5xl:` (64rem) and `@max-2xl:` (42rem)
/// with the 16 px root font size.
export const CONTAINER_MEDIUM_PX = 1024;
export const CONTAINER_COMPACT_PX = 672;

export type ContainerTier = 'wide' | 'medium' | 'compact';

export const tierForWidth = (width: number): ContainerTier =>
  width < CONTAINER_COMPACT_PX ? 'compact' : width < CONTAINER_MEDIUM_PX ? 'medium' : 'wide';

/// JS mirror of the container tiers for the rare case where a tier must
/// change the DOM, not just styles (prefer `@max-5xl:` / `@max-2xl:` classes).
/// Observes the element's own width; `wide` until measured, and wherever
/// ResizeObserver is missing or reports nothing (jsdom).
export const useContainerTier = (ref: RefObject<HTMLElement | null>): ContainerTier => {
  const [tier, setTier] = useState<ContainerTier>('wide');
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const measure = (width: number) => {
      if (width > 0) setTier(tierForWidth(width));
    };
    measure(el.getBoundingClientRect().width);
    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) measure(entry.contentRect.width);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return tier;
};
