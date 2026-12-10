import { useEffect, useState, type RefObject } from 'react';
import { recorderThumbnail } from '../api';

/** Posters keyed by `id:revision` — module-level so scrolling a row out and
 *  back, or re-mounting the tab, never re-asks the backend. A revision bump
 *  (trim / A/V sync) naturally misses the cache and fetches a fresh frame. */
const cache = new Map<string, string | null>();
const inflight = new Map<string, Promise<string | null>>();

const load = (id: string, key: string): Promise<string | null> => {
  const pending = inflight.get(key);
  if (pending) return pending;
  const p = recorderThumbnail(id)
    .then((url) => (typeof url === 'string' && url ? url : null))
    .catch(() => null)
    .then((url) => {
      cache.set(key, url);
      inflight.delete(key);
      return url;
    });
  inflight.set(key, p);
  return p;
};

/** Lazily resolves a video take's poster once `ref` scrolls into view.
 *  Returns `undefined` while unknown, `null` when there is no poster. */
export const useTakeThumbnail = (
  ref: RefObject<HTMLElement | null>,
  id: string,
  revision: number,
  enabled: boolean,
): string | null | undefined => {
  const key = `${id}:${revision}`;
  const [url, setUrl] = useState<string | null | undefined>(() => cache.get(key));

  useEffect(() => {
    if (!enabled) return;
    if (cache.has(key)) {
      setUrl(cache.get(key));
      return;
    }
    setUrl(undefined);
    let alive = true;
    const fetchNow = () => {
      void load(id, key).then((u) => {
        if (alive) setUrl(u);
      });
    };
    const el = ref.current;
    if (!el || typeof IntersectionObserver === 'undefined') {
      fetchNow();
      return () => {
        alive = false;
      };
    }
    const io = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting) return;
      io.disconnect();
      fetchNow();
    });
    io.observe(el);
    return () => {
      alive = false;
      io.disconnect();
    };
  }, [ref, id, key, enabled]);

  return url;
};
