/** The playhead position outside React: the transport's animation-frame
 *  loop writes it, subscribers (the playhead line, the time readout, the
 *  ruler's aria value, auto-follow) update the DOM directly — playing never
 *  re-renders the editor 60 times a second. */
export type Playhead = {
  get: () => number;
  set: (t: number) => void;
  subscribe: (fn: (t: number) => void) => () => void;
};

export const createPlayhead = (): Playhead => {
  let t = 0;
  const subs = new Set<(t: number) => void>();
  return {
    get: () => t,
    set: (next) => {
      if (next === t) return;
      t = next;
      subs.forEach((fn) => fn(t));
    },
    subscribe: (fn) => {
      subs.add(fn);
      fn(t);
      return () => {
        subs.delete(fn);
      };
    },
  };
};
