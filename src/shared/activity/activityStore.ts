import { useEffect, useRef, useSyncExternalStore } from 'react';

/// "Active now" registry: one entry per long-running, user-started thing
/// (metronome ticking, light on, plugin FX engaged, …). Modules report from
/// whatever owns the running state; the popup shell renders the entries as
/// chips that jump back to the tool. Dependency-free and tiny on purpose —
/// it sits on the popup's cold-start path.

/** Where a chip jumps to: a popup tab id plus an optional section inside it
 *  (e.g. `{ tab: 'studio', section: 'metronome' }`). */
export type ActivityTarget = { tab: string; section?: string };

export type Activity = {
  /** Stable id — one entry per id. */
  id: string;
  /** What is running ("Metronome"). */
  label: string;
  /** One short live detail ("120 BPM · 4/4"). */
  detail?: string;
  /** `danger` for recording-type activities (red live dot). */
  tone?: 'accent' | 'danger';
  /** Epoch ms — the chip shows a ticking elapsed clock after `detail`. */
  since?: number;
  /** Epoch ms — the chip shows a ticking countdown after `detail`. */
  until?: number;
  target: ActivityTarget;
  /** Name of the place the chip opens when it differs from `label`
   *  ("Plugin FX" → "Recorder"); used in the accessible name. */
  destination?: string;
  /** Optional quick stop affordance on the chip. */
  stop?: { title: string; run: () => void };
};

const items = new Map<string, Activity>();
let snapshot: readonly Activity[] = [];
const listeners = new Set<() => void>();

const notify = () => {
  snapshot = Array.from(items.values());
  listeners.forEach((l) => l());
};

const sameActivity = (a: Activity, b: Activity) =>
  a.label === b.label &&
  a.detail === b.detail &&
  a.tone === b.tone &&
  a.since === b.since &&
  a.until === b.until &&
  a.target.tab === b.target.tab &&
  a.target.section === b.target.section &&
  a.destination === b.destination &&
  a.stop?.title === b.stop?.title &&
  a.stop?.run === b.stop?.run;

/** Add or update an entry. An unchanged entry is a no-op (no re-render);
 *  an updated one keeps its position in the strip. */
export const reportActivity = (activity: Activity): void => {
  const prev = items.get(activity.id);
  if (prev && sameActivity(prev, activity)) return;
  items.set(activity.id, activity);
  notify();
};

export const clearActivity = (id: string): void => {
  if (items.delete(id)) notify();
};

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};
const getSnapshot = () => snapshot;

/** Every running activity, in report order. */
export const useActivities = (): readonly Activity[] =>
  useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

/** Report `activity` while it is non-null; clears it when it turns null, its
 *  id changes or the calling component unmounts. The `stop.run` callback may
 *  change identity every render — the latest one is always called. */
export const useActivity = (activity: Activity | null): void => {
  const runRef = useRef<(() => void) | undefined>(activity?.stop?.run);
  runRef.current = activity?.stop?.run;
  // One stable wrapper per mount, so a fresh closure never re-reports.
  const stopRun = useRef(() => runRef.current?.()).current;

  const id = activity?.id ?? null;
  const t = activity?.target;
  const stopTitle = activity?.stop?.title;
  useEffect(() => {
    if (!activity) return;
    reportActivity({
      ...activity,
      stop: stopTitle !== undefined ? { title: stopTitle, run: stopRun } : undefined,
    });
    // Field-level deps: callers build a fresh object every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    id,
    activity?.label,
    activity?.detail,
    activity?.tone,
    activity?.since,
    activity?.until,
    t?.tab,
    t?.section,
    activity?.destination,
    stopTitle,
    stopRun,
  ]);

  useEffect(() => {
    if (id === null) return;
    return () => clearActivity(id);
  }, [id]);
};
