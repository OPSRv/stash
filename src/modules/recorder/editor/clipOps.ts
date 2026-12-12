/** Local (optimistic) application of timeline ops — a faithful port of
 *  `timeline::apply_in` + `timeline_clips.rs` (same clamps, same id / link
 *  naming), so a drag previews exactly what the backend will store and the
 *  backend's answer replaces it without a visible jump. The backend stays
 *  the source of truth. */

import type { Clip, ClipEdge, SourceRef, Timeline, TimelineOp, Track, TrackKind } from './timeline.types';
import { isUserTrack } from './timeline.types';
import { applyFxOp, normalizeFx } from './fxOps';

const GAIN_DB_MIN = -60;
const GAIN_DB_MAX = 12;
const UNBOUNDED_MS = 86_400_000;
/** Shortest clip a trim leaves (`timeline_clips::MIN_CLIP_MS`). */
export const MIN_CLIP_MS = 20;

/** Length of a source (ms); unknown → unbounded. */
export type SourceBounds = (s: SourceRef) => number | null;

const clampDb = (db: number) => (Number.isNaN(db) ? 0 : Math.min(GAIN_DB_MAX, Math.max(GAIN_DB_MIN, db)));
const len = (c: Clip) => Math.max(0, c.src_out_ms - c.src_in_ms);
const end = (c: Clip) => c.at_ms + len(c);

/** Track index by id, then 1-based position, then name (exact, fragment). */
export const findTrackIndex = (doc: Timeline, query: string): number => {
  const q = query.trim();
  if (!q) return -1;
  const byId = doc.tracks.findIndex((t) => t.id === q);
  if (byId >= 0) return byId;
  if (/^\d+$/.test(q)) {
    const n = Number(q);
    return n >= 1 && n <= doc.tracks.length ? n - 1 : -1;
  }
  const lower = q.toLowerCase();
  const exact = doc.tracks.findIndex((t) => t.name.toLowerCase() === lower);
  return exact >= 0 ? exact : doc.tracks.findIndex((t) => t.name.toLowerCase().includes(lower));
};

const freshClipId = (used: Set<string>, trackId: string): string => {
  for (let n = 1; ; n++) {
    const id = `${trackId}:c${n}`;
    if (!used.has(id)) return id;
  }
};

/** `timeline::normalize` for what the UI can produce. */
export const normalizeDoc = (doc: Timeline): Timeline => {
  const seenTracks = new Set<string>();
  const tracks: Track[] = [];
  for (const t0 of doc.tracks) {
    if (!t0.id.trim() || seenTracks.has(t0.id)) continue;
    seenTracks.add(t0.id);
    const want = t0.kind === 'video' ? 'video' : 'audio';
    let clips = t0.clips
      .filter((c) => c.stream === want)
      .map((c0) => {
        const src_in_ms = Math.min(UNBOUNDED_MS, Math.max(0, c0.src_in_ms));
        const src_out_ms = Math.min(UNBOUNDED_MS, Math.max(src_in_ms, c0.src_out_ms));
        return {
          ...c0,
          src_in_ms,
          src_out_ms,
          at_ms: Math.min(UNBOUNDED_MS, Math.max(0, c0.at_ms)),
          gain_db: clampDb(c0.gain_db),
        };
      })
      .filter((c) => len(c) > 0);
    clips = [...clips].sort((a, b) => a.at_ms - b.at_ms);
    let e = -Infinity;
    clips = clips.map((c) => {
      let out = c;
      if (c.at_ms < e) {
        const cut = e - c.at_ms;
        out = { ...c, src_in_ms: Math.min(c.src_out_ms, c.src_in_ms + cut), at_ms: e };
      }
      e = Math.max(e, end(out));
      return out;
    });
    clips = clips
      .filter((c) => len(c) > 0)
      .map((c) => {
        const l = len(c);
        const fade_in_ms = Math.min(l, Math.max(0, c.fade_in_ms));
        return { ...c, fade_in_ms, fade_out_ms: Math.min(l - fade_in_ms, Math.max(0, c.fade_out_ms)) };
      });
    // A picture has no level of its own (`timeline::normalize`).
    const mix =
      t0.kind === 'video'
        ? { gain_db: 0, pan: 0, solo: false }
        : { gain_db: clampDb(t0.gain_db), pan: Math.min(1, Math.max(-1, Number.isNaN(t0.pan) ? 0 : t0.pan)) };
    tracks.push(normalizeFx({ ...t0, ...mix, clips }));
  }
  // Pictures first (the top of the stack), then sound — stable.
  tracks.sort((a, b) => Number(a.kind !== 'video') - Number(b.kind !== 'video'));
  // Unique ids.
  const ids = new Set<string>();
  const missing: [number, number][] = [];
  tracks.forEach((t, ti) =>
    t.clips.forEach((c, ci) => {
      if (!c.id.trim() || ids.has(c.id)) missing.push([ti, ci]);
      else ids.add(c.id);
    }),
  );
  for (const [ti, ci] of missing) {
    const id = freshClipId(ids, tracks[ti].id);
    ids.add(id);
    tracks[ti].clips[ci] = { ...tracks[ti].clips[ci], id };
  }
  // Lone links link nothing.
  const count = new Map<string, number>();
  for (const t of tracks) for (const c of t.clips) if (c.link) count.set(c.link, (count.get(c.link) ?? 0) + 1);
  for (const t of tracks) {
    t.clips = t.clips.map((c) => {
      if (c.link === undefined) return c;
      if (c.link.trim() && (count.get(c.link) ?? 0) >= 2) return c;
      const { link: _drop, ...rest } = c;
      return rest;
    });
  }
  return { ...doc, master: { ...doc.master, gain_db: clampDb(doc.master.gain_db) }, tracks };
};

// ---- clip ops (mutating a deep copy) ----

type Pos = [number, number];

const locate = (doc: Timeline, id: string): Pos | null => {
  for (let ti = 0; ti < doc.tracks.length; ti++) {
    const ci = doc.tracks[ti].clips.findIndex((c) => c.id === id);
    if (ci >= 0) return [ti, ci];
  }
  return null;
};

/** Clip id, else `<track>#<n>`. */
export const findClipPos = (doc: Timeline, query: string): Pos | null => {
  const q = query.trim();
  const hit = locate(doc, q);
  if (hit) return hit;
  const i = q.lastIndexOf('#');
  if (i < 0) return null;
  const ti = findTrackIndex(doc, q.slice(0, i));
  const n = Number(q.slice(i + 1));
  if (ti < 0 || !Number.isInteger(n) || n < 1 || n > doc.tracks[ti].clips.length) return null;
  return [ti, n - 1];
};

const need = (doc: Timeline, q: string): Pos => {
  const p = findClipPos(doc, q);
  if (!p) throw new Error(`no clip matching "${q}"`);
  return p;
};

const at = (doc: Timeline, [ti, ci]: Pos) => doc.tracks[ti].clips[ci];

const groupOf = (doc: Timeline, pos: Pos): string[] => {
  const c = at(doc, pos);
  if (!c.link) return [c.id];
  const out: string[] = [];
  for (const t of doc.tracks) for (const x of t.clips) if (x.link === c.link) out.push(x.id);
  return out;
};

class Ids {
  clips = new Set<string>();
  links = new Set<string>();
  constructor(doc: Timeline) {
    for (const t of doc.tracks)
      for (const c of t.clips) {
        this.clips.add(c.id);
        if (c.link) this.links.add(c.link);
      }
  }
  clip(trackId: string): string {
    const id = freshClipId(this.clips, trackId);
    this.clips.add(id);
    return id;
  }
  link(base0: string): string {
    const base = base0.split('~')[0];
    for (let n = 1; ; n++) {
      const l = `${base}~${n}`;
      if (!this.links.has(l)) {
        this.links.add(l);
        return l;
      }
    }
  }
}

type Piece = { id: string; link: string | undefined };

const setLinkField = (c: Clip, link: string | undefined): Clip => {
  const { link: _old, ...rest } = c;
  return link === undefined ? rest : { ...rest, link };
};

const relink = (doc: Timeline, pieces: Piece[], ids: Ids) => {
  const byLink = new Map<string, string[]>();
  for (const p of pieces) if (p.link) byLink.set(p.link, [...(byLink.get(p.link) ?? []), p.id]);
  const assign = new Map<string, string | undefined>(pieces.map((p) => [p.id, undefined]));
  for (const old of [...byLink.keys()].sort()) {
    const members = byLink.get(old) as string[];
    const fresh = members.length >= 2 ? ids.link(old) : undefined;
    for (const m of members) assign.set(m, fresh);
  }
  for (const t of doc.tracks) t.clips = t.clips.map((c) => (assign.has(c.id) ? setLinkField(c, assign.get(c.id)) : c));
};

const splitClip = (doc: Timeline, pos: Pos, t: number, ids: Ids): string | null => {
  const c = at(doc, pos);
  if (t <= c.at_ms || t >= end(c)) return null;
  const cut = c.src_in_ms + (t - c.at_ms);
  const right: Clip = { ...c, id: ids.clip(doc.tracks[pos[0]].id), src_in_ms: cut, at_ms: t, fade_in_ms: 0 };
  doc.tracks[pos[0]].clips[pos[1]] = { ...c, src_out_ms: cut, fade_out_ms: 0 };
  doc.tracks[pos[0]].clips.splice(pos[1] + 1, 0, right);
  return right.id;
};

const carve = (track: Track, from: number, to: number, ids: Ids): Piece[] => {
  const pieces: Piece[] = [];
  const out: Clip[] = [];
  for (const o of track.clips) {
    if (end(o) <= from || o.at_ms >= to) {
      out.push(o);
      continue;
    }
    if (o.at_ms < from) out.push({ ...o, src_out_ms: o.src_in_ms + (from - o.at_ms), fade_out_ms: 0 });
    if (end(o) > to) {
      let right: Clip = { ...o, src_in_ms: o.src_in_ms + (to - o.at_ms), at_ms: to, fade_in_ms: 0 };
      if (o.at_ms < from) {
        right = { ...right, id: ids.clip(track.id) };
        pieces.push({ id: right.id, link: o.link });
      }
      out.push(right);
    }
  }
  track.clips = out;
  return pieces;
};

const sortClips = (doc: Timeline) => {
  for (const t of doc.tracks) t.clips.sort((a, b) => a.at_ms - b.at_ms);
};

const trackIndices = (doc: Timeline, tracks: string[] | undefined): number[] => {
  if (!tracks || tracks.length === 0) return doc.tracks.map((_, i) => i);
  const out: number[] = [];
  for (const q of tracks) {
    const i = findTrackIndex(doc, q);
    if (i < 0) throw new Error(`no track matching "${q}"`);
    if (!out.includes(i)) out.push(i);
  }
  return out;
};

const clampToZero = (c: Clip): Clip =>
  c.at_ms < 0 ? { ...c, src_in_ms: Math.min(c.src_out_ms, c.src_in_ms - c.at_ms), at_ms: 0 } : c;

const splitAt = (doc: Timeline, t: number, tracks?: string[], clip?: string) => {
  const ids = new Ids(doc);
  let targets: string[];
  if (clip !== undefined) {
    const pos = need(doc, clip);
    const c = at(doc, pos);
    if (t < c.at_ms || t > end(c)) throw new Error(`clip ${c.id} doesn't span ${t} ms`);
    targets = groupOf(doc, pos);
  } else {
    targets = trackIndices(doc, tracks).flatMap((ti) => doc.tracks[ti].clips.map((c) => c.id));
  }
  const pieces: Piece[] = [];
  for (const id of targets) {
    const pos = locate(doc, id);
    if (!pos) continue;
    const link = at(doc, pos).link;
    const right = splitClip(doc, pos, t, ids);
    if (right) pieces.push({ id: right, link });
  }
  relink(doc, pieces, ids);
};

const trimClip = (doc: Timeline, clip: string, edge: ClipEdge, to: number, ripple: boolean, bounds: SourceBounds) => {
  const pos = need(doc, clip);
  const named = at(doc, pos);
  const group = groupOf(doc, pos);
  const want = edge === 'start' ? to - named.at_ms : to - end(named);
  let lo = -Infinity;
  let hi = Infinity;
  const inGroup = new Set(group);
  for (const id of group) {
    const p = locate(doc, id);
    if (!p) continue;
    const clips = doc.tracks[p[0]].clips;
    const x = clips[p[1]];
    const others = clips.filter((o) => !inGroup.has(o.id));
    if (edge === 'start') {
      lo = Math.max(lo, -x.src_in_ms);
      hi = Math.min(hi, len(x) - MIN_CLIP_MS);
      if (!ripple) {
        lo = Math.max(lo, -x.at_ms);
        const prev = others.filter((o) => end(o) <= x.at_ms).map(end);
        if (prev.length) lo = Math.max(lo, Math.max(...prev) - x.at_ms);
      }
    } else {
      lo = Math.max(lo, MIN_CLIP_MS - len(x));
      hi = Math.min(hi, (bounds(x.source) ?? UNBOUNDED_MS) - x.src_out_ms);
      if (!ripple) {
        const next = others.filter((o) => o.at_ms >= end(x)).map((o) => o.at_ms);
        if (next.length) hi = Math.min(hi, Math.min(...next) - end(x));
      }
    }
  }
  if (lo > hi) return;
  const d = Math.min(hi, Math.max(lo, want));
  if (d === 0) return;
  const shifts = new Map<number, number>();
  for (const id of group) {
    const p = locate(doc, id);
    if (!p) continue;
    const x = at(doc, p);
    const oldEnd = end(x);
    let next: Clip;
    if (edge === 'start') next = ripple ? { ...x, src_in_ms: x.src_in_ms + d } : { ...x, at_ms: x.at_ms + d, src_in_ms: x.src_in_ms + d };
    else next = { ...x, src_out_ms: x.src_out_ms + d };
    doc.tracks[p[0]].clips[p[1]] = next;
    if (ripple) shifts.set(p[0], Math.min(shifts.get(p[0]) ?? Infinity, oldEnd));
  }
  const delta = edge === 'start' ? -d : d;
  for (const [ti, from] of shifts) {
    doc.tracks[ti].clips = doc.tracks[ti].clips.map((o) =>
      !inGroup.has(o.id) && o.at_ms >= from ? { ...o, at_ms: o.at_ms + delta } : o,
    );
  }
  sortClips(doc);
};

const moveClip = (doc: Timeline, clip: string, to: number, track?: string) => {
  const pos = need(doc, clip);
  const named = at(doc, pos);
  let dest: number | null = null;
  if (track !== undefined) {
    const di = findTrackIndex(doc, track);
    if (di < 0) throw new Error(`no track matching "${track}"`);
    if (doc.tracks[di].kind !== doc.tracks[pos[0]].kind) throw new Error('a clip only moves to a track of its own kind');
    dest = di;
  }
  const delta = to - named.at_ms;
  if (delta === 0 && (dest === null || dest === pos[0])) return;
  const ids = new Ids(doc);
  const group = groupOf(doc, pos);
  const moved: [number, Clip][] = [];
  for (const id of group) {
    const p = locate(doc, id);
    if (!p) continue;
    const [x] = doc.tracks[p[0]].clips.splice(p[1], 1);
    const m = clampToZero({ ...x, at_ms: x.at_ms + delta });
    if (len(m) === 0) continue;
    moved.push([id === named.id && dest !== null ? dest : p[0], m]);
  }
  const pieces: Piece[] = [];
  for (const [t, m] of moved) pieces.push(...carve(doc.tracks[t], m.at_ms, end(m), ids));
  for (const [t, m] of moved) doc.tracks[t].clips.push(m);
  relink(
    doc,
    pieces.map((p) => ({ id: p.id, link: undefined })),
    ids,
  );
  sortClips(doc);
};

const slipClip = (doc: Timeline, clip: string, delta: number, bounds: SourceBounds) => {
  const pos = need(doc, clip);
  const group = groupOf(doc, pos);
  let lo = -Infinity;
  let hi = Infinity;
  for (const id of group) {
    const p = locate(doc, id);
    if (!p) continue;
    const x = at(doc, p);
    lo = Math.max(lo, -x.src_in_ms);
    hi = Math.min(hi, (bounds(x.source) ?? UNBOUNDED_MS) - x.src_out_ms);
  }
  if (lo > hi) return;
  const d = Math.min(hi, Math.max(lo, delta));
  if (d === 0) return;
  for (const id of group) {
    const p = locate(doc, id);
    if (!p) continue;
    const x = at(doc, p);
    doc.tracks[p[0]].clips[p[1]] = { ...x, src_in_ms: x.src_in_ms + d, src_out_ms: x.src_out_ms + d };
  }
};

const deleteClips = (doc: Timeline, clips: string[], ripple: boolean, only: boolean) => {
  if (clips.length === 0) throw new Error('no clips given');
  const gone = new Set<string>();
  for (const q of clips) {
    const pos = need(doc, q);
    if (only) gone.add(at(doc, pos).id);
    else for (const id of groupOf(doc, pos)) gone.add(id);
  }
  for (const t of doc.tracks) {
    const removed = t.clips.filter((c) => gone.has(c.id)).map((c): [number, number] => [c.at_ms, len(c)]);
    t.clips = t.clips.filter((c) => !gone.has(c.id));
    if (ripple && removed.length) {
      // Both lists are in time order: one pass sums what was removed before
      // each clip.
      removed.sort((x, y) => x[0] - y[0]);
      let k = 0;
      let shift = 0;
      t.clips = t.clips.map((c) => {
        while (k < removed.length && removed[k][0] < c.at_ms) shift += removed[k++][1];
        return shift ? { ...c, at_ms: c.at_ms - shift } : c;
      });
    }
  }
};

const deleteRange = (doc: Timeline, from0: number, to: number, tracks: string[] | undefined, ripple: boolean) => {
  const from = Math.max(0, from0);
  if (to <= from) throw new Error('empty range');
  const ids = new Ids(doc);
  const pieces: Piece[] = [];
  for (const ti of trackIndices(doc, tracks)) {
    pieces.push(...carve(doc.tracks[ti], from, to, ids));
    if (ripple) {
      doc.tracks[ti].clips = doc.tracks[ti].clips.map((c) => (c.at_ms >= to ? { ...c, at_ms: c.at_ms - (to - from) } : c));
    }
  }
  relink(doc, pieces, ids);
};

const setLink = (doc: Timeline, clips: string[], linked: boolean) => {
  const targets = new Set<string>();
  for (const q of clips) targets.add(at(doc, need(doc, q)).id);
  let link: string | undefined;
  if (linked) {
    if (targets.size < 2) throw new Error('linking needs at least two clips');
    link = new Ids(doc).link('link');
  }
  for (const t of doc.tracks) t.clips = t.clips.map((c) => (targets.has(c.id) ? setLinkField(c, link) : c));
};

const placeTrack = (t: Track, origin: number) => {
  const first = t.clips[0];
  if (!first) return;
  const delta = origin - (first.at_ms - first.src_in_ms);
  t.clips = t.clips.map((c, i) => {
    if (i === 0 && c.at_ms === 0 && delta > 0) {
      const restore = Math.min(c.src_in_ms, delta);
      return { ...c, src_in_ms: c.src_in_ms - restore, at_ms: delta - restore };
    }
    return clampToZero({ ...c, at_ms: c.at_ms + delta });
  });
};

// ---- clip level + fades, tracks, placing (`timeline_tracks.rs`) ----

const setClip = (
  doc: Timeline,
  op: { clip: string; gain_db?: number; fade_in_ms?: number; fade_out_ms?: number; linked?: boolean },
) => {
  const { gain_db: g, fade_in_ms: fi, fade_out_ms: fo } = op;
  if (g === undefined && fi === undefined && fo === undefined) throw new Error('set_clip needs a level or a fade');
  const pos = need(doc, op.clip);
  const named = at(doc, pos);
  if (g !== undefined && named.stream === 'video' && !op.linked && fi === undefined && fo === undefined)
    throw new Error(`clip ${named.id} is a picture — it has no level`);
  const targets = op.linked ? groupOf(doc, pos) : [named.id];
  for (const id of targets) {
    const p = locate(doc, id);
    if (!p) continue;
    let c = at(doc, p);
    if (g !== undefined && c.stream === 'audio') c = { ...c, gain_db: clampDb(g) };
    const l = len(c);
    if (fi !== undefined && fo !== undefined) {
      const fin = Math.min(l, Math.max(0, fi));
      c = { ...c, fade_in_ms: fin, fade_out_ms: Math.min(l - fin, Math.max(0, fo)) };
    } else if (fi !== undefined) c = { ...c, fade_in_ms: Math.min(Math.max(0, l - c.fade_out_ms), Math.max(0, fi)) };
    else if (fo !== undefined) c = { ...c, fade_out_ms: Math.min(Math.max(0, l - c.fade_in_ms), Math.max(0, fo)) };
    doc.tracks[p[0]].clips[p[1]] = c;
  }
};

/** First free `v<n>` / `a<n>` (n ≥ 2). */
export const freshTrackId = (doc: Timeline, kind: TrackKind): string => {
  const prefix = kind === 'video' ? 'v' : 'a';
  for (let n = 2; ; n++) {
    const id = `${prefix}${n}`;
    if (!doc.tracks.some((t) => t.id === id)) return id;
  }
};

const byKind = (doc: Timeline): [Track[], Track[]] => [
  doc.tracks.filter((t) => t.kind === 'video'),
  doc.tracks.filter((t) => t.kind !== 'video'),
];

const addTrack = (doc: Timeline, kind: TrackKind, name?: string, index?: number): string => {
  const id = freshTrackId(doc, kind);
  const fallback = `${kind === 'video' ? 'Video' : 'Audio'} ${id.slice(1)}`;
  const track: Track = { id, kind, name: name?.trim() || fallback, gain_db: 0, pan: 0, muted: false, solo: false, clips: [] };
  const [video, audio] = byKind(doc);
  const list = kind === 'video' ? video : audio;
  list.splice(Math.min(index ?? (kind === 'video' ? 0 : list.length), list.length), 0, track);
  doc.tracks = [...video, ...audio];
  return id;
};

const removeTrack = (doc: Timeline, track: string) => {
  const i = findTrackIndex(doc, track);
  if (i < 0) throw new Error(`no track matching "${track}"`);
  if (!isUserTrack(doc.tracks[i].id)) throw new Error(`"${doc.tracks[i].name}" belongs to the take`);
  doc.tracks.splice(i, 1);
};

const moveTrack = (doc: Timeline, track: string, toIndex: number) => {
  const i = findTrackIndex(doc, track);
  if (i < 0) throw new Error(`no track matching "${track}"`);
  const t = doc.tracks[i];
  const [video, audio] = byKind(doc);
  const list = t.kind === 'video' ? video : audio;
  list.splice(list.indexOf(t), 1);
  list.splice(Math.min(Math.max(0, toIndex), list.length), 0, t);
  doc.tracks = [...video, ...audio];
};

const insertClip = (doc: Timeline, op: Extract<TimelineOp, { op: 'insert_clip' }>, bounds: SourceBounds) => {
  const ti = findTrackIndex(doc, op.track);
  if (ti < 0) throw new Error(`no track matching "${op.track}"`);
  const kind = doc.tracks[ti].kind;
  const targets: number[] = [ti];
  if (op.linked_track !== undefined) {
    const li = findTrackIndex(doc, op.linked_track);
    if (li < 0) throw new Error(`no track matching "${op.linked_track}"`);
    if (doc.tracks[li].kind === kind) throw new Error('`linked_track` must be of the other kind');
    targets.push(li);
  }
  const l = bounds(op.source) ?? UNBOUNDED_MS;
  const srcIn = Math.min(Math.max(0, l - 1), Math.max(0, op.src_in_ms ?? 0));
  const srcOut = Math.min(Math.max(l, srcIn + 1), Math.max(srcIn + 1, op.src_out_ms ?? l));
  const ids = new Ids(doc);
  const link = targets.length > 1 ? ids.link('ins') : undefined;
  const pieces: Piece[] = [];
  for (const t of targets) {
    const track = doc.tracks[t];
    const base: Clip = {
      id: ids.clip(track.id),
      source: { ...op.source },
      stream: track.kind === 'video' ? 'video' : 'audio',
      src_in_ms: srcIn,
      src_out_ms: srcOut,
      at_ms: op.at_ms,
      gain_db: 0,
      fade_in_ms: 0,
      fade_out_ms: 0,
    };
    const c = clampToZero(link === undefined ? base : { ...base, link });
    if (len(c) === 0) continue;
    pieces.push(...carve(track, c.at_ms, end(c), ids));
    track.clips.push(c);
  }
  relink(
    doc,
    pieces.map((p) => ({ id: p.id, link: undefined })),
    ids,
  );
  sortClips(doc);
};

const duplicateClips = (doc: Timeline, clips: string[], atMs: number, track: string | undefined, only: boolean) => {
  if (clips.length === 0) throw new Error('no clips given');
  const first = need(doc, clips[0]);
  const seen = new Set<string>();
  for (const q of clips) {
    const pos = need(doc, q);
    for (const id of only ? [at(doc, pos).id] : groupOf(doc, pos)) seen.add(id);
  }
  const wanted = [...seen];
  let dest: number | null = null;
  if (track !== undefined) {
    const di = findTrackIndex(doc, track);
    if (di < 0) throw new Error(`no track matching "${track}"`);
    if (doc.tracks[di].kind !== doc.tracks[first[0]].kind) throw new Error('copies only go to a track of their own kind');
    dest = di;
  }
  const originals: [number, Clip][] = [];
  for (const id of wanted) {
    const p = locate(doc, id);
    if (p) originals.push([p[0], at(doc, p)]);
  }
  const base = Math.min(...originals.map(([, c]) => c.at_ms));
  const delta = atMs - base;
  const ids = new Ids(doc);
  const count = new Map<string, number>();
  for (const [, c] of originals) if (c.link) count.set(c.link, (count.get(c.link) ?? 0) + 1);
  const fresh = new Map<string, string>();
  const copies: [number, Clip][] = [];
  for (const [ti, c] of originals) {
    const t = ti === first[0] ? (dest ?? ti) : ti;
    let link: string | undefined;
    if (c.link && (count.get(c.link) ?? 0) >= 2) {
      if (!fresh.has(c.link)) fresh.set(c.link, ids.link(c.link));
      link = fresh.get(c.link);
    }
    const x = clampToZero(setLinkField({ ...c, source: { ...c.source }, id: ids.clip(doc.tracks[t].id), at_ms: c.at_ms + delta }, link));
    if (len(x) > 0) copies.push([t, x]);
  }
  const pieces: Piece[] = [];
  for (const [t, x] of copies) pieces.push(...carve(doc.tracks[t], x.at_ms, end(x), ids));
  for (const [t, x] of copies) doc.tracks[t].clips.push(x);
  relink(
    doc,
    pieces.map((p) => ({ id: p.id, link: undefined })),
    ids,
  );
  sortClips(doc);
};

const cloneDoc = (doc: Timeline): Timeline => ({
  ...doc,
  master: { ...doc.master },
  tracks: doc.tracks.map((t) => ({ ...t, clips: t.clips.map((c) => ({ ...c, source: { ...c.source } })) })),
});

const noBounds: SourceBounds = () => null;

/** Apply ops locally with the backend's rules. An op the backend would
 *  refuse (unknown clip / track, empty range …) throws. */
export const applyOpsStrict = (doc: Timeline, ops: TimelineOp[], bounds: SourceBounds = noBounds): Timeline => {
  let next = normalizeDoc(cloneDoc(doc));
  for (const op of ops) {
    next = cloneDoc(next);
    switch (op.op) {
      case 'set_master':
        next.master = {
          gain_db: op.gain_db !== undefined ? clampDb(op.gain_db) : next.master.gain_db,
          muted: op.muted ?? next.master.muted,
        };
        break;
      case 'set_track': {
        const i = findTrackIndex(next, op.track);
        if (i < 0) throw new Error(`no track matching "${op.track}"`);
        const t = next.tracks[i];
        const mix = op.gain_db !== undefined || op.pan !== undefined || op.muted !== undefined || op.solo !== undefined;
        if (mix && t.kind !== 'audio') throw new Error(`"${t.name}" is a video track — it has no level, pan, mute or solo`);
        next.tracks[i] = {
          ...t,
          gain_db: op.gain_db !== undefined ? clampDb(op.gain_db) : t.gain_db,
          pan: op.pan !== undefined ? Math.min(1, Math.max(-1, op.pan)) : t.pan,
          muted: op.muted ?? t.muted,
          solo: op.solo ?? t.solo,
          name: op.name !== undefined && op.name.trim() ? op.name.trim().replace(/\s+/g, ' ').slice(0, 80) : t.name,
        };
        break;
      }
      case 'place_track': {
        const i = findTrackIndex(next, op.track);
        if (i < 0) throw new Error(`no track matching "${op.track}"`);
        placeTrack(next.tracks[i], op.offset_ms);
        break;
      }
      case 'split_at':
        splitAt(next, op.at_ms, op.tracks, op.clip);
        break;
      case 'trim_clip':
        trimClip(next, op.clip, op.edge, op.to_ms, op.ripple ?? false, bounds);
        break;
      case 'move_clip':
        moveClip(next, op.clip, op.to_ms, op.track);
        break;
      case 'slip_clip':
        slipClip(next, op.clip, op.delta_ms, bounds);
        break;
      case 'delete_clips':
        deleteClips(next, op.clips, op.ripple ?? false, op.only ?? false);
        break;
      case 'delete_range':
        deleteRange(next, op.from_ms, op.to_ms, op.tracks, op.ripple ?? false);
        break;
      case 'set_link':
        setLink(next, op.clips, op.linked);
        break;
      case 'set_clip':
        setClip(next, op);
        break;
      case 'add_track':
        addTrack(next, op.kind, op.name, op.index);
        break;
      case 'remove_track':
        removeTrack(next, op.track);
        break;
      case 'move_track':
        moveTrack(next, op.track, op.to_index);
        break;
      case 'insert_clip':
        insertClip(next, op, bounds);
        break;
      case 'duplicate_clips':
        duplicateClips(next, op.clips, op.at_ms, op.track, op.only ?? false);
        break;
      case 'add_track_fx':
      case 'remove_track_fx':
      case 'move_track_fx':
      case 'set_track_fx':
      case 'bypass_track_fx': {
        const i = findTrackIndex(next, op.track);
        if (i < 0) throw new Error(`no track matching "${op.track}"`);
        next.tracks[i] = applyFxOp(next.tracks[i], op);
        break;
      }
    }
    next = normalizeDoc(next);
  }
  return next;
};

/** Optimistic apply for the UI: an op the backend would refuse leaves the
 *  document as it was (the backend then reports the error). */
export const applyOpsLocal = (doc: Timeline, ops: TimelineOp[], bounds: SourceBounds = noBounds): Timeline => {
  try {
    return applyOpsStrict(doc, ops, bounds);
  } catch {
    return doc;
  }
};
