/** Mirrors `src-tauri/src/modules/practice` (repo::Session, stats::*). */

export type PracticeRange = '7d' | '30d' | '12w';

export type PracticeKind = 'metronome' | 'recorder' | 'manual';

export type PracticeSession = {
  id: number;
  kind: PracticeKind;
  /** Unix seconds. */
  started_at: number;
  duration_sec: number;
  tz_offset_sec: number;
  /** Preset name, "Free practice · 4/4", a manual label, or '' (bare take). */
  exercise: string;
  bpm_start: number | null;
  bpm_end: number | null;
  bpm_max: number | null;
  meter: string | null;
  takes: number;
  note: string | null;
};

export type ExercisePoint = { date: string; bpm: number };

export type ExerciseStat = {
  name: string;
  sessions: number;
  total_sec: number;
  last_bpm: number | null;
  best_bpm: number | null;
  /** Last day's best minus first day's best in the range. */
  delta: number | null;
  last_played: number;
  points: ExercisePoint[];
};

export type PracticeBucket = {
  /** First local day, YYYY-MM-DD. */
  start: string;
  /** 1 (daily) or 7 (weekly). */
  days: number;
  sec: number;
  takes: number;
};

export type HeatDay = { date: string; sec: number };

export type PracticeDashboard = {
  today: string;
  range: PracticeRange;
  today_sec: number;
  week_sec: number;
  prev_week_sec: number;
  takes_week: number;
  total_sec: number;
  streak_current: number;
  streak_best: number;
  buckets: PracticeBucket[];
  exercises: ExerciseStat[];
  /** 12 weeks, Monday first, up to today. */
  heatmap: HeatDay[];
  recent: PracticeSession[];
};
