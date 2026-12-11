/** Dev-only journal data for the plain-Vite build (no Tauri IPC) — see
 *  `api.ts`. Never imported in production. */
import { addDays, isoDay, parseDay } from './format';
import type {
  ExerciseStat,
  PracticeBucket,
  PracticeDashboard,
  PracticeRange,
  PracticeSession,
} from './types';

const firstDay = (today: Date, range: PracticeRange): Date => {
  if (range === '7d') return addDays(today, -6);
  if (range === '30d') return addDays(today, -29);
  const monday = addDays(today, -((today.getDay() + 6) % 7));
  return addDays(monday, -77);
};

const buckets = (today: Date, range: PracticeRange, secOf: (iso: string) => number, takesOf: (iso: string) => number) => {
  const out: PracticeBucket[] = [];
  const start = firstDay(today, range);
  const step = range === '12w' ? 7 : 1;
  for (let d = start; d <= today; d = addDays(d, step)) {
    let sec = 0;
    let takes = 0;
    for (let i = 0; i < step; i++) {
      const iso = isoDay(addDays(d, i));
      sec += secOf(iso);
      takes += takesOf(iso);
    }
    out.push({ start: isoDay(d), days: step, sec, takes });
  }
  return out;
};

const heatmap = (today: Date, secOf: (iso: string) => number) => {
  const monday = addDays(today, -((today.getDay() + 6) % 7));
  const out = [];
  for (let d = addDays(monday, -77); d <= today; d = addDays(d, 1)) out.push({ date: isoDay(d), sec: secOf(isoDay(d)) });
  return out;
};

export const emptyDashboard = (range: PracticeRange): PracticeDashboard => {
  const today = parseDay(isoDay(new Date()));
  return {
    today: isoDay(today),
    range,
    today_sec: 0,
    week_sec: 0,
    prev_week_sec: 0,
    takes_week: 0,
    total_sec: 0,
    streak_current: 0,
    streak_best: 0,
    buckets: buckets(today, range, () => 0, () => 0),
    exercises: [],
    heatmap: heatmap(today, () => 0),
    recent: [],
  };
};

/** Deterministic pseudo-random in [0, 1) per key. */
const rand = (key: string) => {
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619);
  return ((h >>> 0) % 10_000) / 10_000;
};

export const demoDashboard = (range: PracticeRange): PracticeDashboard => {
  const today = parseDay(isoDay(new Date()));
  const secOf = (iso: string) => {
    const back = Math.round((today.getTime() - parseDay(iso).getTime()) / 86_400_000);
    if (back < 0 || back > 120) return 0;
    if (back <= 5) return Math.round(900 + rand(iso) * 2400);
    return rand(iso) < 0.3 ? 0 : Math.round(300 + rand(`${iso}m`) * 3300);
  };
  const takesOf = (iso: string) => (secOf(iso) > 0 && rand(`${iso}t`) > 0.55 ? Math.ceil(rand(`${iso}k`) * 4) : 0);
  const days = (n: number) => Array.from({ length: n }, (_, i) => isoDay(addDays(today, i - n + 1)));
  const sum = (list: string[], f: (iso: string) => number) => list.reduce((a, iso) => a + f(iso), 0);
  const monday = addDays(today, -((today.getDay() + 6) % 7));
  const thisWeek = days(((today.getDay() + 6) % 7) + 1);
  const prevWeek = Array.from({ length: 7 }, (_, i) => isoDay(addDays(monday, i - 7)));

  const rangeDays = range === '7d' ? 7 : range === '30d' ? 30 : 84;
  const ex = (name: string, from: number, to: number, everyNth: number, totalMin: number): ExerciseStat => {
    const pts = days(rangeDays)
      .filter((_, i) => i % everyNth === 0 || i === rangeDays - 1)
      .map((date, i, all) => ({
        date,
        bpm: Math.round(from + ((to - from) * i) / Math.max(1, all.length - 1) + (rand(date + name) - 0.5) * 4),
      }));
    const last = pts[pts.length - 1]?.bpm ?? to;
    return {
      name,
      sessions: pts.length,
      total_sec: totalMin * 60,
      last_bpm: last,
      best_bpm: Math.max(...pts.map((p) => p.bpm)),
      delta: pts.length > 1 ? last - pts[0].bpm : null,
      last_played: Math.floor(Date.now() / 1000) - pts.length * 600,
      points: pts,
    };
  };
  const exercises = [
    ex('Alternate picking 16ths', 96, 124, 2, 210),
    ex('Legato triplets', 80, 92, 3, 95),
    ex('Odd-time riff (7/8)', 110, 108, 4, 60),
    ex('Free practice · 4/4', 120, 120, 5, 40),
  ];
  const now = Math.floor(Date.now() / 1000);
  const recent: PracticeSession[] = [
    { kind: 'metronome', ago: 1_800, dur: 1_260, ex: exercises[0].name, b: [118, 124] },
    { kind: 'recorder', ago: 2_000, dur: 94, ex: exercises[0].name, b: null },
    { kind: 'metronome', ago: 30_000, dur: 900, ex: exercises[1].name, b: [88, 92] },
    { kind: 'manual', ago: 90_000, dur: 1_200, ex: 'Scales away from the desk', b: [100, 100] },
    { kind: 'metronome', ago: 100_000, dur: 640, ex: exercises[2].name, b: [104, 108] },
    { kind: 'recorder', ago: 101_000, dur: 210, ex: '', b: null },
  ].map((r, i) => ({
    id: 100 - i,
    kind: r.kind as PracticeSession['kind'],
    started_at: now - r.ago,
    duration_sec: r.dur,
    tz_offset_sec: 0,
    exercise: r.ex,
    bpm_start: r.b?.[0] ?? null,
    bpm_end: r.b?.[1] ?? null,
    bpm_max: r.b?.[1] ?? null,
    meter: r.kind === 'metronome' ? '4/4' : null,
    takes: r.kind === 'recorder' ? 1 : 0,
    note: null,
  }));

  return {
    today: isoDay(today),
    range,
    today_sec: secOf(isoDay(today)),
    week_sec: sum(thisWeek, secOf),
    prev_week_sec: sum(prevWeek, secOf),
    takes_week: sum(thisWeek, takesOf),
    total_sec: sum(days(120), secOf),
    streak_current: 6,
    streak_best: 14,
    buckets: buckets(today, range, secOf, takesOf),
    exercises,
    heatmap: heatmap(today, secOf),
    recent,
  };
};
