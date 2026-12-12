/** Snapping and edit points of the take editor's timeline. Times in
 *  seconds. Pure. */

import { clipEnd, type Timeline } from './timeline.types';

/** Pointer distance that snaps (px). */
export const SNAP_PX = 8;

/** Every clip edge of `doc` (except clips in `exclude`), plus `extra`
 *  (timeline start, playhead, markers), sorted and de-duplicated. */
export const snapTargets = (doc: Timeline, exclude: ReadonlySet<string>, extra: (number | null)[]): number[] => {
  const out: number[] = [];
  for (const t of doc.tracks) {
    for (const c of t.clips) {
      if (exclude.has(c.id)) continue;
      out.push(c.at_ms / 1000, clipEnd(c) / 1000);
    }
  }
  for (const x of extra) if (x !== null && Number.isFinite(x)) out.push(x);
  out.sort((a, b) => a - b);
  return out.filter((v, i) => i === 0 || v - out[i - 1] > 1e-6);
};

/** The target nearest to `t` within `threshold`, else null. `targets` is
 *  sorted (`snapTargets`): a binary search, so a drag over hundreds of clips
 *  stays cheap per pointer move. */
export const nearest = (t: number, targets: readonly number[], threshold: number): number | null => {
  let lo = 0;
  let hi = targets.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (targets[mid] < t) lo = mid + 1;
    else hi = mid;
  }
  let best: number | null = null;
  let dist = threshold;
  for (const i of [lo - 1, lo]) {
    const x = targets[i];
    if (x === undefined) continue;
    const d = Math.abs(x - t);
    if (d <= dist) {
      dist = d;
      best = x;
    }
  }
  return best;
};

/** Snap a single time: `{ t, at }` — `at` is where the snap line goes (null
 *  when nothing is close). */
export const snapTime = (t: number, targets: readonly number[], threshold: number): { t: number; at: number | null } => {
  const hit = nearest(t, targets, threshold);
  return hit === null ? { t, at: null } : { t: hit, at: hit };
};

/** Snap a moving span: whichever of its `edges` (already shifted by `delta`)
 *  lands closest to a target pulls the whole span. */
export const snapDelta = (
  delta: number,
  edges: readonly number[],
  targets: readonly number[],
  threshold: number,
): { delta: number; at: number | null } => {
  let best: { delta: number; at: number; dist: number } | null = null;
  for (const e of edges) {
    const moved = e + delta;
    const hit = nearest(moved, targets, threshold);
    if (hit === null) continue;
    const dist = Math.abs(hit - moved);
    if (!best || dist < best.dist) best = { delta: delta + (hit - moved), at: hit, dist };
  }
  return best ? { delta: best.delta, at: best.at } : { delta, at: null };
};

/** Edit points (clip edges, the start, the end) for ↑ / ↓. */
export const editPoints = (doc: Timeline, endSec: number): number[] => snapTargets(doc, new Set(), [0, endSec]);

/** The edit point before / after `t` (beyond a hair, so repeated presses
 *  walk), or null. */
export const stepEditPoint = (points: readonly number[], t: number, dir: 1 | -1): number | null => {
  const eps = 1e-3;
  if (dir > 0) return points.find((p) => p > t + eps) ?? null;
  for (let i = points.length - 1; i >= 0; i--) if (points[i] < t - eps) return points[i];
  return null;
};
