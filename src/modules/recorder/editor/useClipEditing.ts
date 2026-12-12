import { useCallback, useMemo, useRef, useState } from 'react';
import type { EditTool } from './useClipDrag';
import {
  clipAtMs,
  clipEnd,
  DEFAULT_AUDIO_FADE_MS,
  DEFAULT_VIDEO_FADE_MS,
  findClip,
  GAIN_DB_MAX,
  GAIN_DB_MIN,
  type Clip,
  type Timeline,
  type TimelineOp,
} from './timeline.types';

type Args = {
  doc: Timeline | null;
  /** Commit ops as one undo step. */
  edit: (ops: TimelineOp[]) => void;
  /** Current playhead (s). */
  now: () => number;
  seek: (t: number) => void;
};

/**
 * Clip selection, the edit tools and the keyboard's clip edits (razor at the
 * playhead, lift / ripple delete, ripple trim to the playhead, link / unlink,
 * lift / extract a marked range), clip level / fades (⌘D, ⌥↑ / ⌥↓) and
 * copy / paste (⌘C / ⌘V — an in-editor clipboard of clip ids, pasted at the
 * playhead on the same tracks). Every action is one undo step and goes
 * through the same ops the backend applies (`timeline_clips.rs`,
 * `timeline_tracks.rs`).
 */
export const useClipEditing = ({ doc, edit, now, seek }: Args) => {
  const [rawSelection, setSelection] = useState<Set<string>>(() => new Set());
  const [tool, setTool] = useState<EditTool>('select');
  const [snap, setSnap] = useState(true);

  // Only ids that still exist (an undo / an edit elsewhere may drop clips).
  const selection = useMemo(() => {
    if (!doc || rawSelection.size === 0) return rawSelection;
    const live = new Set<string>();
    for (const t of doc.tracks) for (const c of t.clips) if (rawSelection.has(c.id)) live.add(c.id);
    return live.size === rawSelection.size ? rawSelection : live;
  }, [doc, rawSelection]);

  const clear = useCallback(() => setSelection(new Set()), []);

  const selectAll = () => {
    if (!doc) return;
    setSelection(new Set(doc.tracks.flatMap((t) => t.clips.map((c) => c.id))));
  };

  /** Tracks of the selected clips (all tracks when nothing is selected). */
  const targetTracks = (): Timeline['tracks'] => {
    if (!doc) return [];
    if (selection.size === 0) return doc.tracks;
    return doc.tracks.filter((t) => t.clips.some((c) => selection.has(c.id)));
  };

  /** ⌘K: cut the selected clips' tracks at the playhead (every track with
   *  nothing selected); ⇧⌘K: every track. */
  const splitAtPlayhead = (all: boolean) => {
    if (!doc) return;
    const at = Math.round(now() * 1000);
    if (all || selection.size === 0) {
      edit([{ op: 'split_at', at_ms: at }]);
      return;
    }
    const tracks = targetTracks()
      .filter((t) => {
        const c = clipAtMs(t, at);
        return c !== null && c.at_ms < at && selection.has(c.id);
      })
      .map((t) => t.id);
    if (tracks.length > 0) edit([{ op: 'split_at', at_ms: at, tracks }]);
  };

  /** Delete / ⌫: lift (leave a gap); ⇧ / ⌥ Delete: ripple (close it). */
  const deleteSelection = (ripple: boolean) => {
    if (selection.size === 0) return;
    edit([{ op: 'delete_clips', clips: [...selection], ripple, only: true }]);
    clear();
  };

  /** Q / W: ripple-trim the clip under the playhead — its head up to the
   *  playhead (the rest closes up, the playhead lands on the edit) or its
   *  tail from it. One clip per link group (links trim together). */
  const rippleTrim = (edge: 'start' | 'end') => {
    if (!doc) return;
    const at = Math.round(now() * 1000);
    const seen = new Set<string>();
    const ops: TimelineOp[] = [];
    let landing = Infinity;
    for (const t of targetTracks()) {
      const c = clipAtMs(t, at);
      if (!c || c.at_ms >= at || clipEnd(c) <= at) continue;
      const key = c.link ?? c.id;
      if (seen.has(key)) continue;
      seen.add(key);
      ops.push({ op: 'trim_clip', clip: c.id, edge, to_ms: at, ripple: true });
      landing = Math.min(landing, c.at_ms);
    }
    if (ops.length === 0) return;
    edit(ops);
    if (edge === 'start' && Number.isFinite(landing)) seek(landing / 1000);
  };

  /** ⌘L: unlink the selection when it is one linked group, else link it. */
  const toggleLink = () => {
    if (!doc || selection.size === 0) return;
    const links = new Set([...selection].map((id) => findClip(doc, id)?.clip.link ?? null));
    const oneGroup = links.size === 1 && !links.has(null);
    if (oneGroup) edit([{ op: 'set_link', clips: [...selection], linked: false }]);
    else if (selection.size >= 2) edit([{ op: 'set_link', clips: [...selection], linked: true }]);
  };

  /** `;` lift / `'` extract the IN → OUT range on every track. */
  const cutRange = (range: { start: number; end: number }, ripple: boolean) => {
    const from = Math.round(range.start * 1000);
    const to = Math.round(range.end * 1000);
    if (to <= from) return;
    edit([{ op: 'delete_range', from_ms: from, to_ms: to, ripple }]);
    if (ripple) seek(range.start);
  };

  /** The clip the inspector edits: the one selected clip, or — when the
   *  selection is exactly one link group — its sound clip (the level lives
   *  there; fades then reach the whole group). */
  const inspected = useMemo((): { clip: Clip; linked: boolean } | null => {
    if (!doc || selection.size === 0) return null;
    const hits = [...selection].map((id) => findClip(doc, id)?.clip).filter((c): c is Clip => Boolean(c));
    if (hits.length === 1) return { clip: hits[0], linked: false };
    const link = hits[0]?.link;
    if (!link || !hits.every((c) => c.link === link)) return null;
    const group = doc.tracks.flatMap((t) => t.clips).filter((c) => c.link === link);
    if (group.length !== hits.length) return null;
    return { clip: hits.find((c) => c.stream === 'audio') ?? hits[0], linked: true };
  }, [doc, selection]);

  /** ⌘D: default fades (10 ms sound, 500 ms picture) on every selected clip. */
  const defaultFades = () => {
    if (!doc || selection.size === 0) return;
    const ops: TimelineOp[] = [];
    for (const id of selection) {
      const c = findClip(doc, id)?.clip;
      if (!c) continue;
      const d = c.stream === 'video' ? DEFAULT_VIDEO_FADE_MS : DEFAULT_AUDIO_FADE_MS;
      ops.push({ op: 'set_clip', clip: id, fade_in_ms: d, fade_out_ms: d });
    }
    if (ops.length) edit(ops);
  };

  /** ⌥↑ / ⌥↓: the selected sound clips' level ±1 dB. */
  const nudgeGain = (db: number) => {
    if (!doc) return;
    const ops: TimelineOp[] = [];
    for (const id of selection) {
      const c = findClip(doc, id)?.clip;
      if (!c || c.stream !== 'audio') continue;
      const from = c.gain_db <= GAIN_DB_MIN && db > 0 ? GAIN_DB_MIN : c.gain_db;
      ops.push({ op: 'set_clip', clip: id, gain_db: Math.min(GAIN_DB_MAX, Math.max(GAIN_DB_MIN, from + db)) });
    }
    if (ops.length) edit(ops);
  };

  const clipboard = useRef<string[]>([]);
  /** ⌘C: remember the selected clips. */
  const copy = () => {
    if (selection.size > 0) clipboard.current = [...selection];
  };
  /** ⌘V: copies of the remembered clips, the earliest at the playhead, each
   *  on its own track (overwrites; linked copies stay linked). */
  const paste = () => {
    if (!doc) return;
    const ids = clipboard.current.filter((id) => findClip(doc, id));
    if (ids.length === 0) return;
    edit([{ op: 'duplicate_clips', clips: ids, at_ms: Math.round(now() * 1000), only: true }]);
  };

  /** Copies of the selection right after its end (one undo step). */
  const duplicate = () => {
    if (!doc || selection.size === 0) return;
    const hits = [...selection].map((id) => findClip(doc, id)?.clip).filter((c): c is Clip => Boolean(c));
    if (hits.length === 0) return;
    const first = hits.reduce((a, b) => (b.at_ms < a.at_ms ? b : a));
    const last = Math.max(...hits.map(clipEnd));
    edit([{ op: 'duplicate_clips', clips: [first.id, ...hits.filter((c) => c !== first).map((c) => c.id)], at_ms: last, only: true }]);
  };

  /** Level back to 0 dB and no fades on every selected clip. */
  const resetClips = () => {
    if (!doc) return;
    const ops: TimelineOp[] = [];
    for (const id of selection) {
      const c = findClip(doc, id)?.clip;
      if (!c || (c.gain_db === 0 && c.fade_in_ms === 0 && c.fade_out_ms === 0)) continue;
      ops.push({ op: 'set_clip', clip: id, ...(c.stream === 'audio' ? { gain_db: 0 } : {}), fade_in_ms: 0, fade_out_ms: 0 });
    }
    if (ops.length) edit(ops);
  };

  return {
    selection,
    inspected,
    duplicate,
    resetClips,
    defaultFades,
    nudgeGain,
    copy,
    paste,
    canPaste: () => clipboard.current.length > 0,
    setSelection,
    clear,
    selectAll,
    tool,
    setTool,
    snap,
    toggleSnap: () => setSnap((s) => !s),
    splitAtPlayhead,
    deleteSelection,
    rippleTrim,
    toggleLink,
    cutRange,
  };
};
