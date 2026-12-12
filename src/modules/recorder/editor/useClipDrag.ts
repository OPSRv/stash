import { useEffect, useRef, useState, type PointerEvent, type RefObject } from 'react';
import type { TimelineView } from '../tracks.utils';
import { applyOpsLocal, type SourceBounds } from './clipOps';
import { SNAP_PX, snapDelta, snapTargets, snapTime } from './snap';
import { clipEnd, findClip, linkGroupOf, type ClipEdge, type Timeline, type TimelineOp } from './timeline.types';

export type EditTool = 'select' | 'razor';

/** A press that moves less than this is a click, not a drag (px). */
const DRAG_SLOP_PX = 3;

type Drag =
  | {
      kind: 'move';
      clipId: string;
      trackId: string;
      x0: number;
      base: Timeline;
      /** Clips that move (the pressed one's group + other selected groups). */
      moving: Set<string>;
      /** One clip per moving group, the pressed one first. */
      reps: string[];
      edges: number[];
      moved: boolean;
      ops: TimelineOp[];
    }
  | {
      kind: 'trim';
      clipId: string;
      edge: ClipEdge;
      x0: number;
      base: Timeline;
      group: Set<string>;
      edgeSec: number;
      moved: boolean;
      ops: TimelineOp[];
    }
  | {
      /** ⌥⌘-drag on a body: the material slides under the fixed clip frame. */
      kind: 'slip';
      clipId: string;
      x0: number;
      base: Timeline;
      moved: boolean;
      ops: TimelineOp[];
    }
  | {
      /** A fade handle: the fade's length follows the pointer. */
      kind: 'fade';
      clipId: string;
      side: 'in' | 'out';
      x0: number;
      base: Timeline;
      startMs: number;
      moved: boolean;
      ops: TimelineOp[];
    }
  | {
      /** Select-tool drag on empty lane space: a rubber band. */
      kind: 'marquee';
      x0: number;
      y0: number;
      /** ⇧ adds to the selection that was there. */
      base: ReadonlySet<string> | null;
      moved: boolean;
      /** The selection last reported (skips repeats). */
      last: string;
    };

/** The rubber band, in lane-area pixels. */
export type Marquee = { left: number; top: number; width: number; height: number };

/** A vertical line over the lanes: where a drag snapped, or where the razor
 *  would cut. */
export type Guide = { t: number; kind: 'snap' | 'razor' };

type Args = {
  doc: Timeline;
  bounds: SourceBounds;
  lanesRef: RefObject<HTMLDivElement | null>;
  view: TimelineView;
  width: number;
  tool: EditTool;
  snap: boolean;
  selection: ReadonlySet<string>;
  onSelect: (ids: Set<string>) => void;
  /** Commit one gesture (one undo step). */
  onEdit: (ops: TimelineOp[]) => void;
  /** Extra snap targets (playhead, markers) in seconds. */
  snapExtra: () => (number | null)[];
  /** The track under a pointer y (lane rows), for vertical moves. */
  trackAt: (clientY: number) => string | null;
  /** Tracks whose rows a pointer y-range crosses (the rubber band). */
  tracksIn: (y0: number, y1: number) => string[];
  /** A press on empty lane space that never moved. */
  onBackgroundClick: (clientX: number, shift: boolean) => void;
  locked: boolean;
};

/**
 * Clip interaction on the lanes: selection (click = the clip and its links,
 * ⌥ = that clip only, ⇧ = add / remove), move (drag the body — sideways,
 * or onto another track of the same kind), trim (drag an edge; ⌘ / Ctrl =
 * ripple), slip (⌥⌘-drag the body: the material slides under the fixed
 * clip frame, linked clips too), drag a fade handle (a clip's top corner)
 * and the razor (click = split). A drag previews locally on a copy
 * of the document (`preview`) with the backend's own rules (`clipOps`) and
 * commits ONE op batch on release. Snapping pulls edges to clip edges on
 * every track, the playhead, the timeline start and markers within 8 px.
 * A drag on empty space draws a rubber band that selects every clip it
 * touches (⇧ adds). Pointer moves render at most once per frame.
 */
export const useClipDrag = ({
  doc,
  bounds,
  lanesRef,
  view,
  width,
  tool,
  snap,
  selection,
  onSelect,
  onEdit,
  snapExtra,
  trackAt,
  tracksIn,
  onBackgroundClick,
  locked,
}: Args) => {
  const drag = useRef<Drag | null>(null);
  const [preview, setPreviewNow] = useState<Timeline | null>(null);
  const [guide, setGuideNow] = useState<Guide | null>(null);
  const [marquee, setMarqueeNow] = useState<Marquee | null>(null);
  const [active, setActive] = useState<'move' | 'trim' | 'slip' | 'fade' | 'marquee' | null>(null);
  // ⌥⌘ held: the lanes show the slip cursor before the press.
  const [slipKeys, setSlipKeys] = useState(false);
  useEffect(() => {
    const on = (e: KeyboardEvent) => setSlipKeys(e.altKey && e.metaKey);
    const off = () => setSlipKeys(false);
    window.addEventListener('keydown', on);
    window.addEventListener('keyup', on);
    window.addEventListener('blur', off);
    return () => {
      window.removeEventListener('keydown', on);
      window.removeEventListener('keyup', on);
      window.removeEventListener('blur', off);
    };
  }, []);
  // Pointer moves only stage what to show; one animation frame renders it
  // (a 120 Hz trackpad never renders the lanes more than once per frame).
  const staged = useRef<{ preview?: Timeline | null; guide?: Guide | null; marquee?: Marquee | null }>({});
  const frame = useRef(0);
  const flush = () => {
    frame.current = 0;
    const s = staged.current;
    staged.current = {};
    if (s.preview !== undefined) setPreviewNow(s.preview);
    if (s.guide !== undefined) setGuideNow(s.guide);
    if (s.marquee !== undefined) setMarqueeNow(s.marquee);
  };
  const stage = (next: { preview?: Timeline | null; guide?: Guide | null; marquee?: Marquee | null }) => {
    Object.assign(staged.current, next);
    if (!frame.current) frame.current = requestAnimationFrame(flush);
  };
  const setPreview = (preview: Timeline | null) => stage({ preview });
  const setGuide = (guide: Guide | null) => stage({ guide });
  useEffect(() => () => cancelAnimationFrame(frame.current), []);
  /** Snap targets of the running drag (the document under it is fixed). */
  const targetsRef = useRef<number[] | null>(null);
  const targetsOf = (base: Timeline, exclude: ReadonlySet<string>) =>
    (targetsRef.current ??= snapTargets(base, exclude, snapExtra()));
  const pxPerSec = width > 0 && view.span > 0 ? width / view.span : 0;
  const threshold = pxPerSec > 0 ? SNAP_PX / pxPerSec : 0;

  const timeAt = (clientX: number) => {
    const el = lanesRef.current;
    if (!el || pxPerSec <= 0) return 0;
    const x = clientX - el.getBoundingClientRect().left;
    return Math.max(0, view.start + x / pxPerSec);
  };

  /** Razor target under the pointer (snapped). */
  const razorTime = (clientX: number, exclude: ReadonlySet<string> = new Set()) => {
    const t = timeAt(clientX);
    return snap ? snapTime(t, snapTargets(doc, exclude, snapExtra()), threshold) : { t, at: null };
  };

  /** The clip and its links (`only` = just the clip). */
  const idsOf = (clipId: string, only: boolean): string[] => {
    const hit = findClip(doc, clipId);
    if (!hit) return [];
    return only ? [clipId] : linkGroupOf(doc, hit.clip);
  };

  /** ⇧-click: add / remove the clip (and its links) from the selection. */
  const toggle = (clipId: string, only: boolean) => {
    const ids = idsOf(clipId, only);
    if (ids.length === 0) return;
    const next = new Set(selection);
    const on = ids.every((id) => next.has(id));
    for (const id of ids) {
      if (on) next.delete(id);
      else next.add(id);
    }
    onSelect(next);
  };

  const select = (clipId: string, e: PointerEvent<HTMLElement>) => {
    if (e.shiftKey) toggle(clipId, e.altKey);
    else if (!selection.has(clipId) || (e.altKey && selection.size > 1)) onSelect(new Set(idsOf(clipId, e.altKey)));
  };

  /** A press on a clip / edge of `trackId`. Returns false when it isn't
   *  a clip press (the lane treats it as empty space). */
  const onPress = (e: PointerEvent<HTMLElement>, trackId: string): boolean => {
    if (e.button !== 0) return false;
    const target = (e.target as HTMLElement).closest<HTMLElement>('[data-clip]');
    const clipId = target?.dataset.clip;
    if (!clipId) return false;
    const hit = findClip(doc, clipId);
    if (!hit) return false;
    e.preventDefault();
    e.stopPropagation();
    if (tool === 'razor') {
      if (locked) return true;
      const { t } = razorTime(e.clientX);
      const atMs = Math.round(t * 1000);
      // ⇧ = every track, ⌥ = this track only, else the clip and its links.
      const op: TimelineOp = e.shiftKey
        ? { op: 'split_at', at_ms: atMs }
        : e.altKey
          ? { op: 'split_at', at_ms: atMs, tracks: [trackId] }
          : { op: 'split_at', at_ms: atMs, clip: clipId };
      if (atMs > hit.clip.at_ms && atMs < clipEnd(hit.clip)) onEdit([op]);
      return true;
    }
    select(clipId, e);
    if (e.shiftKey) return true;
    if (locked) return true;
    const edge = (e.target as HTMLElement).dataset.edge as ClipEdge | undefined;
    const fade = (e.target as HTMLElement).dataset.fade as 'in' | 'out' | undefined;
    const base = doc;
    if (fade) {
      drag.current = {
        kind: 'fade',
        clipId,
        side: fade,
        x0: e.clientX,
        base,
        startMs: fade === 'in' ? hit.clip.fade_in_ms : hit.clip.fade_out_ms,
        moved: false,
        ops: [],
      };
    } else if (e.altKey && e.metaKey && !edge) {
      drag.current = { kind: 'slip', clipId, x0: e.clientX, base, moved: false, ops: [] };
    } else if (edge) {
      const group = new Set(linkGroupOf(base, hit.clip));
      drag.current = {
        kind: 'trim',
        clipId,
        edge,
        x0: e.clientX,
        base,
        group,
        edgeSec: (edge === 'start' ? hit.clip.at_ms : clipEnd(hit.clip)) / 1000,
        moved: false,
        ops: [],
      };
    } else {
      // Moving: the pressed clip's group, plus every other selected group
      // when the pressed clip was already part of the selection.
      const own = e.altKey ? [clipId] : linkGroupOf(base, hit.clip);
      const moving = new Set(own);
      const reps = [clipId];
      if (selection.has(clipId)) {
        for (const id of selection) {
          if (moving.has(id)) continue;
          const other = findClip(base, id);
          if (!other) continue;
          reps.push(id);
          for (const g of linkGroupOf(base, other.clip)) moving.add(g);
        }
      }
      drag.current = {
        kind: 'move',
        clipId,
        trackId,
        x0: e.clientX,
        base,
        moving,
        reps,
        edges: [hit.clip.at_ms / 1000, clipEnd(hit.clip) / 1000],
        moved: false,
        ops: [],
      };
    }
    e.currentTarget.setPointerCapture?.(e.pointerId);
    return true;
  };

  const onMove = (e: PointerEvent<HTMLElement>): boolean => {
    const d = drag.current;
    if (!d) {
      if (tool === 'razor' && pxPerSec > 0) {
        const r = razorTime(e.clientX);
        setGuide({ t: r.t, kind: 'razor' });
      }
      return false;
    }
    if (d.kind === 'marquee') {
      const el = lanesRef.current;
      if (!d.moved && Math.hypot(e.clientX - d.x0, e.clientY - d.y0) < DRAG_SLOP_PX) return true;
      if (!el) return true;
      d.moved = true;
      setActive('marquee');
      const r = el.getBoundingClientRect();
      const [x0, x1] = [d.x0, e.clientX].sort((a, b) => a - b);
      const [y0, y1] = [d.y0, e.clientY].sort((a, b) => a - b);
      stage({ marquee: { left: x0 - r.left, top: y0 - r.top, width: x1 - x0, height: y1 - y0 } });
      // Live selection: clips the band touches (whole link groups).
      const t0 = timeAt(x0);
      const t1 = timeAt(x1);
      const ids = new Set(d.base ?? []);
      const rows = new Set(tracksIn(y0, y1));
      for (const t of doc.tracks) {
        if (!rows.has(t.id)) continue;
        for (const c of t.clips) {
          if (c.at_ms / 1000 < t1 && clipEnd(c) / 1000 > t0) for (const id of linkGroupOf(doc, c)) ids.add(id);
        }
      }
      const key = [...ids].sort().join('|');
      if (key !== d.last) {
        d.last = key;
        onSelect(ids);
      }
      return true;
    }
    if (!d.moved && Math.abs(e.clientX - d.x0) < DRAG_SLOP_PX && d.kind !== 'move') return true;
    if (pxPerSec <= 0) return true;
    const raw = (e.clientX - d.x0) / pxPerSec;
    if (d.kind === 'fade') {
      d.moved = true;
      setActive('fade');
      const ms = Math.max(0, Math.round(d.startMs + (d.side === 'in' ? raw : -raw) * 1000));
      d.ops = [
        d.side === 'in'
          ? { op: 'set_clip', clip: d.clipId, fade_in_ms: ms }
          : { op: 'set_clip', clip: d.clipId, fade_out_ms: ms },
      ];
      setPreview(applyOpsLocal(d.base, d.ops, bounds));
      return true;
    }
    if (d.kind === 'slip') {
      d.moved = true;
      setActive('slip');
      // The material follows the pointer: dragging right shows earlier
      // material, so the source window moves the other way.
      d.ops = [{ op: 'slip_clip', clip: d.clipId, delta_ms: -Math.round(raw * 1000) }];
      setPreview(applyOpsLocal(d.base, d.ops, bounds));
      return true;
    }
    if (d.kind === 'trim') {
      d.moved = true;
      setActive('trim');
      let t = d.edgeSec + raw;
      let at: number | null = null;
      if (snap) ({ t, at } = snapTime(t, targetsOf(d.base, d.group), threshold));
      const op: TimelineOp = {
        op: 'trim_clip',
        clip: d.clipId,
        edge: d.edge,
        to_ms: Math.round(t * 1000),
        ripple: e.metaKey || e.ctrlKey,
      };
      d.ops = [op];
      setPreview(applyOpsLocal(d.base, d.ops, bounds));
      setGuide(at !== null ? { t: at, kind: 'snap' } : null);
      return true;
    }
    const dest = trackAt(e.clientY);
    const vertical = dest !== null && dest !== d.trackId && d.reps.length === 1;
    if (!d.moved && Math.abs(e.clientX - d.x0) < DRAG_SLOP_PX && !vertical) return true;
    d.moved = true;
    setActive('move');
    let delta = raw;
    let at: number | null = null;
    if (snap) ({ delta, at } = snapDelta(raw, d.edges, targetsOf(d.base, d.moving), threshold));
    const deltaMs = Math.round(delta * 1000);
    // Move later clips first when going right (and earlier first going
    // left) so a moving clip never overwrites one that moves after it.
    const starts = new Map(d.reps.map((id) => [id, findClip(d.base, id)?.clip.at_ms ?? 0]));
    const order = [...d.reps].sort((a, b) => ((starts.get(b) ?? 0) - (starts.get(a) ?? 0)) * (deltaMs >= 0 ? 1 : -1));
    const destKind = dest ? d.base.tracks.find((t) => t.id === dest)?.kind : undefined;
    const srcKind = d.base.tracks.find((t) => t.id === d.trackId)?.kind;
    d.ops = order.map((id) => ({
      op: 'move_clip' as const,
      clip: id,
      to_ms: (starts.get(id) ?? 0) + deltaMs,
      ...(vertical && id === d.clipId && destKind === srcKind && dest ? { track: dest } : {}),
    }));
    setPreview(applyOpsLocal(d.base, d.ops, bounds));
    setGuide(at !== null ? { t: at, kind: 'snap' } : null);
    return true;
  };

  const onUp = (e: PointerEvent<HTMLElement>): boolean => {
    const d = drag.current;
    if (!d) return false;
    drag.current = null;
    targetsRef.current = null;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
    setActive(null);
    // Drop what a pending frame would show, then clear at once.
    cancelAnimationFrame(frame.current);
    frame.current = 0;
    staged.current = {};
    setGuideNow(null);
    setPreviewNow(null);
    setMarqueeNow(null);
    if (d.kind === 'marquee') {
      if (!d.moved) onBackgroundClick(e.clientX, e.shiftKey);
    } else if (d.moved && d.ops.length > 0) onEdit(d.ops);
    return true;
  };

  /** A press on empty lane space: the Select tool starts a rubber band
   *  (a click without moving is the caller's — a seek). */
  const onEmptyPress = (e: PointerEvent<HTMLElement>): boolean => {
    if (e.button !== 0 || tool !== 'select') return false;
    e.preventDefault();
    drag.current = { kind: 'marquee', x0: e.clientX, y0: e.clientY, base: e.shiftKey ? new Set(selection) : null, moved: false, last: '' };
    e.currentTarget.setPointerCapture?.(e.pointerId);
    return true;
  };

  const onLeave = () => {
    if (!drag.current) setGuide(null);
  };

  return {
    preview,
    guide,
    marquee,
    active,
    slipKeys,
    onPress,
    onEmptyPress,
    onMove,
    onUp,
    onLeave,
    toggle,
    dragging: () => drag.current !== null,
  };
};
