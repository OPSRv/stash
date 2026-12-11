import { useEffect, useState, type RefObject } from 'react';

export interface ScrollFades {
  /** Content is scrolled away from the start — show the leading fade. */
  start: boolean;
  /** More content past the end edge — show the trailing fade. */
  end: boolean;
}

/// Edge-fade hint state for a horizontal scroller with a hidden bar (the
/// app shows no scrollbars): `start` / `end` are true only while content
/// actually overflows on that side. Tracks scroll and size changes; pass
/// `deps` that change the scroller's content (e.g. item count) so a newly
/// overflowing strip is re-measured even when its own box did not resize.
export const useScrollFades = (
  ref: RefObject<HTMLElement | null>,
  deps: readonly unknown[] = [],
): ScrollFades => {
  const [fades, setFades] = useState<ScrollFades>({ start: false, end: false });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () => {
      const max = el.scrollWidth - el.clientWidth;
      const start = el.scrollLeft > 2;
      const end = max > 2 && el.scrollLeft < max - 2;
      setFades((f) => (f.start === start && f.end === end ? f : { start, end }));
    };
    update();
    el.addEventListener('scroll', update, { passive: true });
    if (typeof ResizeObserver === 'undefined') {
      return () => el.removeEventListener('scroll', update);
    }
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => {
      el.removeEventListener('scroll', update);
      ro.disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ref, ...deps]);
  return fades;
};
