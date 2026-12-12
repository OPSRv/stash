/** Persisted Studio layout: split ratio + which sections are open.
 *  Stored as one JSON object under `stash:studio:layout`. Keys missing from
 *  an older saved object fall back to their defaults. */

export const STUDIO_TOOL_IDS = ['recorder', 'metronome', 'tuner', 'drums', 'circle', 'light', 'journal'] as const;

export type StudioToolId = (typeof STUDIO_TOOL_IDS)[number];

export type StudioLayout = {
  /** Width of the Recorder column, percent of the Studio width. */
  ratio: number;
  open: Record<StudioToolId, boolean>;
};

export const STUDIO_LAYOUT_KEY = 'stash:studio:layout';
export const RATIO_MIN = 35;
export const RATIO_MAX = 75;

export const DEFAULT_LAYOUT: StudioLayout = {
  ratio: 55,
  open: {
    recorder: true,
    metronome: true,
    tuner: false,
    drums: false,
    circle: false,
    light: false,
    journal: false,
  },
};

const clampRatio = (v: number) => Math.max(RATIO_MIN, Math.min(RATIO_MAX, v));

export const loadLayout = (): StudioLayout => {
  try {
    const raw = localStorage.getItem(STUDIO_LAYOUT_KEY);
    if (!raw) return DEFAULT_LAYOUT;
    const parsed = JSON.parse(raw) as Partial<StudioLayout> | null;
    const ratio =
      typeof parsed?.ratio === 'number' && Number.isFinite(parsed.ratio)
        ? clampRatio(parsed.ratio)
        : DEFAULT_LAYOUT.ratio;
    const open = { ...DEFAULT_LAYOUT.open };
    for (const id of Object.keys(open) as StudioToolId[]) {
      const v = parsed?.open?.[id];
      if (typeof v === 'boolean') open[id] = v;
    }
    return { ratio, open };
  } catch {
    return DEFAULT_LAYOUT;
  }
};

export const saveLayout = (layout: StudioLayout) => {
  try {
    localStorage.setItem(STUDIO_LAYOUT_KEY, JSON.stringify(layout));
  } catch {
    // Storage full / unavailable — layout just won't persist.
  }
};
