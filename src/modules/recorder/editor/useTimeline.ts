import { useCallback, useEffect, useRef, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import {
  recorderTimelineApply,
  recorderTimelineGet,
  recorderTimelinePut,
  recorderTimelineReset,
} from '../api';
import { applyOpsLocal, type SourceBounds } from './clipOps';
import { sameTimeline, type MediaItem, type Timeline, type TimelineOp, type TimelineView } from './timeline.types';

/** Source lengths from the media pool, for clamping trims locally. */
export const boundsOf =
  (media: MediaItem[]): SourceBounds =>
  (s) =>
    media.find((m) => m.kind === s.kind && ((s.kind !== 'backing' && s.kind !== 'media') || m.id === s.id))?.duration_ms ??
    null;

type Job = { kind: 'ops'; ops: TimelineOp[] } | { kind: 'put'; doc: Timeline };

/** Retries of one job answered "stale timeline" before giving up on it. */
const MAX_STALE_RETRIES = 3;

/** `base` with the queued jobs replayed on top, in order. */
const replay = (base: Timeline, jobs: readonly Job[], media: MediaItem[]): Timeline =>
  jobs.reduce((d, j) => (j.kind === 'put' ? j.doc : applyOpsLocal(d, j.ops, boundsOf(media))), base);

export type TimelineApi = {
  /** Null until the first fetch lands. */
  view: TimelineView | null;
  error: string | null;
  /** Edit (optimistic). Returns the document before the edit, or null when
   *  the edit changed nothing. */
  apply: (ops: TimelineOp[]) => Timeline | null;
  /** Replace the whole document (undo / redo). */
  put: (doc: Timeline) => void;
  reset: () => Promise<void>;
  reload: () => void;
};

/**
 * The take's timeline document, kept in step with the backend.
 *
 * Edits apply locally at once and go out in order through one queue (each
 * based on the last revision it acknowledged — a burst of fader moves is
 * merged into one request). A "stale timeline" answer (someone else — the
 * assistant, an old surface — edited meanwhile) refetches and replays the
 * rejected edit and what is still queued on top. An external change whose
 * event lands while our own edits are in flight is fetched once the queue
 * drains. Undo / redo live in the editor (`useEditorHistory`) and
 * come back here as whole documents (`put`). `onExternal(prev)` hands over
 * a document for the undo stack when one changed elsewhere: the state before
 * that change, or — when it raced our edits — the state between it and ours.
 */
export const useTimeline = (id: string, onExternal: (prev: Timeline) => void): TimelineApi => {
  const [view, setView] = useState<TimelineView | null>(null);
  const [error, setError] = useState<string | null>(null);

  const viewRef = useRef<TimelineView | null>(null);
  viewRef.current = view;
  const idRef = useRef(id);
  /** Last revision the backend acknowledged. */
  const revRef = useRef<number | null>(null);
  const queue = useRef<Job[]>([]);
  const busy = useRef(false);
  /** Highest revision an event announced while the queue was busy. */
  const missedRev = useRef(-1);
  const externalRef = useRef(onExternal);
  externalRef.current = onExternal;

  const adopt = useCallback((v: TimelineView) => {
    revRef.current = v.rev;
    viewRef.current = v;
    setView(v);
  }, []);

  const fetchNow = useCallback(async () => {
    const want = idRef.current;
    try {
      const v = await recorderTimelineGet(want);
      if (idRef.current !== want) return;
      setError(null);
      adopt(v);
    } catch (e) {
      if (idRef.current === want) setError(String(e));
    }
  }, [adopt]);

  // A different take: start over.
  useEffect(() => {
    idRef.current = id;
    revRef.current = null;
    queue.current = [];
    missedRev.current = -1;
    viewRef.current = null;
    setView(null);
    void fetchNow();
  }, [id, fetchNow]);

  const pump = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    const take = idRef.current;
    let stale = 0;
    try {
      while (queue.current.length > 0 && idRef.current === take) {
        // Merge consecutive op batches: set-style ops are idempotent in order.
        const job = queue.current.shift() as Job;
        const ops: TimelineOp[] | null = job.kind === 'ops' ? [...job.ops] : null;
        while (ops && queue.current[0]?.kind === 'ops') {
          ops.push(...(queue.current.shift() as { ops: TimelineOp[] }).ops);
        }
        const sent: Job = ops !== null ? { kind: 'ops', ops } : job;
        try {
          const v =
            ops !== null
              ? await recorderTimelineApply(take, ops, revRef.current)
              : await recorderTimelinePut(take, (job as { doc: Timeline }).doc, revRef.current);
          if (idRef.current !== take) return;
          revRef.current = v.rev;
          // Later local edits are still queued — keep showing them.
          if (queue.current.length === 0) {
            viewRef.current = v;
            setView(v);
          } else setView((cur) => (cur ? { ...v, doc: cur.doc } : v));
          setError(null);
          stale = 0;
        } catch (e) {
          if (idRef.current !== take) return;
          const msg = String(e);
          if (msg.includes('stale timeline') && stale < MAX_STALE_RETRIES) {
            // Somebody else edited: take theirs and send the rejected edit
            // again on top (then whatever is still queued).
            stale += 1;
            queue.current.unshift(sent);
            try {
              const fresh = await recorderTimelineGet(take);
              if (idRef.current !== take) return;
              revRef.current = fresh.rev;
              const v = { ...fresh, doc: replay(fresh.doc, queue.current, fresh.media) };
              viewRef.current = v;
              setView(v);
              // Their edit landed before ours: it becomes its own undo step
              // under ours, so ⌘Z takes back only our edit (the snapshot
              // recorded for it predates theirs and would revert both).
              externalRef.current(fresh.doc);
            } catch (e2) {
              setError(String(e2));
              queue.current = [];
            }
          } else {
            setError(msg);
            queue.current = [];
            await fetchNow();
          }
        }
      }
    } finally {
      busy.current = false;
    }
    // An external edit announced mid-flight that our acks didn't cover.
    if (idRef.current === take && queue.current.length === 0 && missedRev.current > (revRef.current ?? -1)) {
      missedRev.current = -1;
      const before = viewRef.current?.doc;
      await fetchNow();
      const after = viewRef.current?.doc;
      if (before && after && !sameTimeline(before, after)) externalRef.current(before);
    }
  }, [fetchNow]);

  const apply = useCallback(
    (ops: TimelineOp[]): Timeline | null => {
      const cur = viewRef.current;
      if (!cur || ops.length === 0) return null;
      const next = applyOpsLocal(cur.doc, ops, boundsOf(cur.media));
      if (sameTimeline(next, cur.doc)) return null;
      const v = { ...cur, doc: next, stored: true };
      viewRef.current = v;
      setView(v);
      queue.current.push({ kind: 'ops', ops });
      void pump();
      return cur.doc;
    },
    [pump],
  );

  const put = useCallback(
    (doc: Timeline) => {
      const cur = viewRef.current;
      if (!cur || sameTimeline(cur.doc, doc)) return;
      const v = { ...cur, doc, stored: true };
      viewRef.current = v;
      setView(v);
      queue.current.push({ kind: 'put', doc });
      void pump();
    },
    [pump],
  );

  const reset = useCallback(async () => {
    const take = idRef.current;
    queue.current = [];
    try {
      const v = await recorderTimelineReset(take);
      if (idRef.current !== take) return;
      adopt(v);
    } catch (e) {
      setError(String(e));
    }
  }, [adopt]);

  // Documents changed elsewhere (assistant, lane edits, A/V shift / trim).
  useEffect(() => {
    let alive = true;
    let un: (() => void) | undefined;
    void listen<TimelineView>('recorder:timeline', (e) => {
      const v = e.payload;
      if (!alive || v.recording_id !== idRef.current) return;
      // Our own writes come back as events too — the queue settles those;
      // anything newer is fetched once it drains (see `pump`).
      if (busy.current || queue.current.length > 0) {
        missedRev.current = Math.max(missedRev.current, v.rev);
        return;
      }
      if (!v.stored) {
        // Default document: positions need a probe the event skipped.
        void fetchNow();
        return;
      }
      const cur = viewRef.current;
      if (cur && sameTimeline(cur.doc, v.doc)) {
        revRef.current = v.rev;
        return;
      }
      if (cur) externalRef.current(cur.doc);
      adopt(v);
    }).then((fn) => {
      if (alive) un = fn;
      else fn();
    });
    return () => {
      alive = false;
      un?.();
    };
  }, [adopt, fetchNow]);

  return { view, error, apply, put, reset, reload: () => void fetchNow() };
};
