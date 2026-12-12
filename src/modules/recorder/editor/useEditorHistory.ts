import { useCallback, useRef, useState } from 'react';

/** Undo depth. */
const UNDO_CAP = 100;
/** Changes with the same coalesce key closer than this are one undo step (a
 *  fader / lane / region drag fires dozens of changes). */
const COALESCE_MS = 700;

export type EditorHistory<S> = {
  /** Call BEFORE a change: remembers the current state. `coalesce` folds a
   *  continuous gesture into one step. */
  record: (coalesce?: string) => void;
  /** Remember an explicit earlier state (a change that already happened —
   *  e.g. a document edited by the assistant). */
  push: (snapshot: S) => void;
  undo: () => void;
  redo: () => void;
  /** Forget everything (a file rewrite made every snapshot stale). */
  clear: () => void;
  canUndo: boolean;
  canRedo: boolean;
};

/**
 * One undo / redo stack for everything the editor changes without rewriting
 * the file. Each step is a whole snapshot (`capture()`), restored with
 * `restore()`; steps equal to the current state are skipped, so recording
 * before a change that turns out to be a no-op costs nothing.
 */
export const useEditorHistory = <S,>(
  capture: () => S,
  restore: (s: S) => void,
  same: (a: S, b: S) => boolean,
): EditorHistory<S> => {
  const past = useRef<S[]>([]);
  const future = useRef<S[]>([]);
  const last = useRef<{ key: string; at: number } | null>(null);
  const [, setTick] = useState(0);
  const bump = () => setTick((t) => t + 1);
  const fns = useRef({ capture, restore, same });
  fns.current = { capture, restore, same };

  const push = useCallback((s: S) => {
    past.current = [...past.current, s].slice(-UNDO_CAP);
    future.current = [];
    bump();
  }, []);

  const record = useCallback(
    (coalesce?: string) => {
      const now = performance.now();
      const merge = coalesce !== undefined && last.current?.key === coalesce && now - last.current.at < COALESCE_MS;
      last.current = coalesce !== undefined ? { key: coalesce, at: now } : null;
      if (merge) {
        future.current = [];
        return;
      }
      const s = fns.current.capture();
      const top = past.current[past.current.length - 1];
      if (top !== undefined && fns.current.same(top, s)) {
        future.current = [];
        return;
      }
      push(s);
    },
    [push],
  );

  const step = useCallback((from: 'past' | 'future') => {
    const src = from === 'past' ? past : future;
    const dst = from === 'past' ? future : past;
    const cur = fns.current.capture();
    // Skip steps that would change nothing (a record before a no-op).
    let target: S | undefined;
    while (src.current.length > 0) {
      const s = src.current[src.current.length - 1];
      src.current = src.current.slice(0, -1);
      if (!fns.current.same(s, cur)) {
        target = s;
        break;
      }
    }
    last.current = null;
    if (target === undefined) {
      bump();
      return;
    }
    dst.current = [...dst.current, cur].slice(-UNDO_CAP);
    fns.current.restore(target);
    bump();
  }, []);

  const undo = useCallback(() => step('past'), [step]);
  const redo = useCallback(() => step('future'), [step]);
  const clear = useCallback(() => {
    past.current = [];
    future.current = [];
    last.current = null;
    bump();
  }, []);

  return {
    record,
    push,
    undo,
    redo,
    clear,
    canUndo: past.current.length > 0,
    canRedo: future.current.length > 0,
  };
};
