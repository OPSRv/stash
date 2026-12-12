import { recorderPeaksRange } from '../api';

/** Zoomed-in min / max peaks of one pyramid file, for a source range. */
export type PeakDetail = {
  /** Samples per bucket and decode rate: bucket i covers
   *  `(first + i) * spb / rate` s of the source. */
  spb: number;
  rate: number;
  first: number;
  /** `[min, max]` pairs, −128…127 (127 = full scale). */
  data: Int8Array;
  /** Device px per second it was fetched for, and the range it covers (s). */
  px: number;
  from: number;
  to: number;
};

/** Pyramid files kept in memory (each holds about three view widths). */
const MAX_ENTRIES = 48;
const cache = new Map<string, PeakDetail>();
const inflight = new Set<string>();
/** The newest wish per file while a request runs (one at a time per file). */
const wanted = new Map<string, [number, number, number]>();
const listeners = new Set<() => void>();

/** Called whenever new detail arrives (lanes repaint). */
export const onPeakDetail = (fn: () => void): (() => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};

export const parsePeakDetail = (buf: ArrayBuffer, px: number, from: number, to: number): PeakDetail | null => {
  if (buf.byteLength < 12) return null;
  const v = new DataView(buf);
  const spb = v.getUint32(0, true);
  const rate = v.getUint32(4, true);
  if (spb <= 0 || rate <= 0) return null;
  return { spb, rate, first: v.getUint32(8, true), data: new Int8Array(buf, 12), px, from, to };
};

const request = (file: string, px: number, from: number, to: number) => {
  if (inflight.has(file)) {
    wanted.set(file, [px, from, to]);
    return;
  }
  inflight.add(file);
  recorderPeaksRange(file, px, from, to)
    .then((buf) => {
      const d = parsePeakDetail(buf, px, from, to);
      if (!d) return;
      cache.delete(file);
      cache.set(file, d);
      while (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value as string);
      for (const fn of listeners) fn();
    })
    .catch(() => {
      /* no detail: the overview keeps drawing */
    })
    .finally(() => {
      inflight.delete(file);
      const next = wanted.get(file);
      wanted.delete(file);
      if (next) request(file, ...next);
    });
};

/** A zoom level counts as the same when within 2× (the backend levels are
 *  4× apart). */
const sameZoom = (a: number, b: number) => a / b < 2 && b / a < 2;

/**
 * Detail of `file` covering source seconds `from..to` at `px` device px / s,
 * or null — then a request for that range (plus a view width each side, so
 * panning stays covered) goes out and listeners hear when it lands.
 */
export const peakDetail = (file: string, px: number, from: number, to: number): PeakDetail | null => {
  const d = cache.get(file);
  const covers = d !== undefined && d.from <= from && d.to >= to;
  if (covers && sameZoom(d.px, px)) return d;
  const span = Math.max(0, to - from);
  request(file, px, Math.max(0, from - span), to + span);
  return null;
};
