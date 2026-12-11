import { useCallback, useSyncExternalStore } from 'react';

/// Viewport media-query state for the rare JS-driven responsive case (most
/// layouts should use Tailwind `max-sm:` / `@max-2xl:` classes instead).
/// Returns `false` where `matchMedia` is unavailable (jsdom).
export const useMediaQuery = (query: string): boolean => {
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
        return () => {};
      }
      const mql = window.matchMedia(query);
      mql.addEventListener('change', onChange);
      return () => mql.removeEventListener('change', onChange);
    },
    [query],
  );
  const getSnapshot = () =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(query).matches
      : false;
  return useSyncExternalStore(subscribe, getSnapshot, () => false);
};

/// Phone viewport — the same edge as Tailwind `max-sm:` (< 640 px).
export const PHONE_QUERY = '(width < 40rem)';

export const useIsPhone = (): boolean => useMediaQuery(PHONE_QUERY);
