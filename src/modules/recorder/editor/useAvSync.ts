import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { recorderAutosync, recorderSetAvOffset } from '../api';
import { AV_OFFSET_LIMIT_MS, type Recording } from '../recorder.constants';
import { rememberCameraAvOffset } from '../recorder.utils';
import { formatOffsetBadge } from '../tracks.utils';

/** How long an auto-sync hint stays in the tracks toolbar (ms). */
const HINT_MS = 6000;
/** Auto-sync glide of the audio lane into place (ms). */
const AUTO_GLIDE_MS = 320;

const clampOffset = (ms: number) => Math.min(AV_OFFSET_LIMIT_MS, Math.max(-AV_OFFSET_LIMIT_MS, Math.round(ms)));

const prefersReducedMotion = (): boolean =>
  typeof window !== 'undefined' && (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false);

export type Resume = { t: number; play: boolean };

type Args = {
  rec: Recording;
  /** Stop the transport and say where it was (to resume after the reload). */
  hold: () => Resume;
  /** Where to land once the rewritten file reloads. */
  resumeRef: RefObject<Resume | null>;
  isCurrent: (id: string) => boolean;
  onEdited: (updated: Recording) => void;
  /** Another destructive edit is running. */
  blocked: boolean;
  /** Undo hook: called before every change of the pending offset. */
  record: (coalesce?: string) => void;
};

/** The A/V-sync calibrator: a pending offset previewed live, nudged / dragged
 *  / typed / found by auto-sync, then applied losslessly to the file (and
 *  remembered for the camera). */
export const useAvSync = ({ rec, hold, resumeRef, isCurrent, onEdited, blocked, record }: Args) => {
  const applied = rec.av_offset_ms;
  const [pending, setPending] = useState(applied);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [autoBusy, setAutoBusy] = useState(false);
  const [hint, setHint] = useState<string | null>(null);

  const [shownId, setShownId] = useState(rec.id);
  if (shownId !== rec.id) {
    setShownId(rec.id);
    setPending(rec.av_offset_ms);
    setError(null);
    setHint(null);
  }

  const pendingRef = useRef(pending);
  pendingRef.current = pending;
  const glideRef = useRef<number | null>(null);
  const stopGlide = () => {
    if (glideRef.current !== null) cancelAnimationFrame(glideRef.current);
    glideRef.current = null;
  };
  useEffect(() => stopGlide, []);

  /** Set the pending offset without an undo step (undo / redo restoring it). */
  const restore = useCallback((ms: number) => {
    stopGlide();
    setPending(clampOffset(ms));
    setError(null);
  }, []);

  /** Any user change of the pending offset (drag, keys, typed value) — one
   *  undo step per gesture. */
  const change = useCallback(
    (ms: number) => {
      record('pending');
      restore(ms);
    },
    [record, restore],
  );

  const nudge = useCallback((ms: number) => change(pendingRef.current + ms), [change]);

  /** Ease the audio lane into `target` — instant with reduced motion. */
  const glideTo = useCallback((target: number) => {
    stopGlide();
    const from = pendingRef.current;
    if (from === target || prefersReducedMotion()) {
      setPending(target);
      return;
    }
    const t0 = performance.now();
    const step = (now: number) => {
      const k = Math.min(1, (now - t0) / AUTO_GLIDE_MS);
      const eased = 1 - (1 - k) ** 3;
      setPending(Math.round(from + (target - from) * eased));
      glideRef.current = k < 1 ? requestAnimationFrame(step) : null;
    };
    glideRef.current = requestAnimationFrame(step);
  }, []);

  const cancel = useCallback(() => change(applied), [change, applied]);

  useEffect(() => {
    if (!hint) return;
    const t = window.setTimeout(() => setHint(null), HINT_MS);
    return () => window.clearTimeout(t);
  }, [hint]);

  const autoSync = async () => {
    if (!rec.has_video || !rec.has_reference || autoBusy || busy || blocked) return;
    const id = rec.id;
    setAutoBusy(true);
    setHint(null);
    try {
      const found = await recorderAutosync(id);
      if (!isCurrent(id)) return;
      if (!found.confident) {
        setHint('Couldn’t find a sync point — clap once at the start of the take');
      } else if (found.offset_ms === pendingRef.current) {
        setHint('Already in sync');
      } else {
        setError(null);
        record();
        glideTo(found.offset_ms);
        setHint(`Found ${formatOffsetBadge(found.offset_ms)} — Apply to keep it`);
      }
    } catch (e) {
      if (isCurrent(id)) setHint(`Auto-sync failed: ${String(e)}`);
    } finally {
      setAutoBusy(false);
    }
  };

  const apply = async () => {
    if (pending === applied || busy) return;
    stopGlide();
    const id = rec.id;
    const target = pending;
    setBusy(true);
    setError(null);
    try {
      const updated = await recorderSetAvOffset(id, target);
      // Future takes from this camera come out pre-corrected.
      rememberCameraAvOffset(updated.camera ?? rec.camera, updated.av_offset_ms);
      if (isCurrent(id)) {
        resumeRef.current = hold();
        setPending(updated.av_offset_ms);
      }
      onEdited(updated);
    } catch (e) {
      if (isCurrent(id)) setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  return { applied, pending, change, restore, nudge, cancel, autoSync, apply, busy, error, autoBusy, hint };
};
