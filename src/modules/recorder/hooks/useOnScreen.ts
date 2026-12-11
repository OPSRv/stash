import { useEffect, useState, type RefObject } from 'react';

export type OnScreen = {
  /** Rendered with a size and the window is visible — false when the Studio
   *  section is collapsed (`hidden` → zero size), the host tab is switched
   *  away (`display: none`) or the popup itself is hidden. Gates the mic. */
  shown: boolean;
  /** `shown` AND inside the scroller's viewport. Gates per-frame work only —
   *  scrolling the element out of view must not reopen the mic. */
  inView: boolean;
};

/** Where an element stands visibility-wise, derived from the DOM alone (no
 *  host wiring): ResizeObserver for zero-size (hidden ancestor),
 *  IntersectionObserver for scrolled-out, `visibilitychange` for the popup. */
export const useOnScreen = (ref: RefObject<HTMLElement | null>): OnScreen => {
  const [state, setState] = useState<OnScreen>({ shown: false, inView: false });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    // Without the observers (jsdom) assume visible — only the mic gate
    // matters there and tests drive it explicitly.
    let sized = typeof ResizeObserver === 'undefined';
    let intersecting = typeof IntersectionObserver === 'undefined';
    let docVisible = document.visibilityState !== 'hidden';
    const update = () => {
      const shown = sized && docVisible;
      const inView = shown && intersecting;
      setState((s) => (s.shown === shown && s.inView === inView ? s : { shown, inView }));
    };
    const ro =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(([entry]) => {
            const r = entry.contentRect;
            sized = r.width > 0 || r.height > 0;
            update();
          });
    ro?.observe(el);
    const io =
      typeof IntersectionObserver === 'undefined'
        ? null
        : new IntersectionObserver(([entry]) => {
            intersecting = entry?.isIntersecting ?? false;
            update();
          });
    io?.observe(el);
    const onVis = () => {
      docVisible = document.visibilityState !== 'hidden';
      update();
    };
    document.addEventListener('visibilitychange', onVis);
    update();
    return () => {
      ro?.disconnect();
      io?.disconnect();
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [ref]);
  return state;
};
