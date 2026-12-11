import {
  type Beat,
  type BpmUnit,
  clampBpmFor,
  normalizeBar,
  SUBDIVISION_FIGURES,
} from './rhythm';
import {
  DEFAULT_PRACTICE,
  DEFAULT_RHYTHM,
  DEFAULT_TIMER,
  normalizePractice,
  normalizeRhythm,
  normalizeTimer,
  type PracticeConfig,
  type RhythmTrainerConfig,
  type TimerConfig,
} from './session';

export { DENOMINATORS, NUMERATOR_MAX, NUMERATOR_MIN, type Denominator } from './rhythm';

export const BPM_MIN = 40;
export const BPM_MAX = 240;

export type SoundId = 'click' | 'wood' | 'beep';

export type SoundPreset = {
  id: SoundId;
  label: string;
  /** Base oscillator frequency for non-accent beats. */
  baseHz: number;
  /** Higher frequency used on accented beats. */
  accentHz: number;
  /** Oscillator type. */
  type: OscillatorType;
  /** Decay envelope length in seconds. */
  decay: number;
};

export const SOUND_PRESETS: readonly SoundPreset[] = [
  { id: 'click', label: 'Click', baseHz: 1000, accentHz: 1500, type: 'sine', decay: 0.1 },
  { id: 'wood', label: 'Wood', baseHz: 600, accentHz: 900, type: 'triangle', decay: 0.12 },
  { id: 'beep', label: 'Beep', baseHz: 800, accentHz: 1200, type: 'square', decay: 0.08 },
];

export type TimeSignature = { numerator: number; denominator: number };

/** Common signatures offered as quick-picks. The numerator stepper can reach
 *  anything from 1..16, but these cover the 95% case. */
export const TIME_SIGNATURES: readonly TimeSignature[] = [
  { numerator: 2, denominator: 4 },
  { numerator: 3, denominator: 4 },
  { numerator: 4, denominator: 4 },
  { numerator: 5, denominator: 4 },
  { numerator: 6, denominator: 4 },
  { numerator: 3, denominator: 8 },
  { numerator: 5, denominator: 8 },
  { numerator: 6, denominator: 8 },
  { numerator: 7, denominator: 8 },
  { numerator: 9, denominator: 8 },
  { numerator: 12, denominator: 8 },
];

/** "Apply to all beats" shortcuts on the card (and keys 1–4 / `sub=1..4`). */
export const SUBDIVISIONS: readonly { value: 1 | 2 | 3 | 4; figure: string; title: string }[] = [
  { value: 1, figure: SUBDIVISION_FIGURES[0], title: 'Quarter' },
  { value: 2, figure: SUBDIVISION_FIGURES[1], title: 'Eighths' },
  { value: 3, figure: SUBDIVISION_FIGURES[2], title: 'Triplets' },
  { value: 4, figure: SUBDIVISION_FIGURES[3], title: 'Sixteenths' },
];

/** Italian tempo names — used as a small subtitle under the BPM. */
export const tempoName = (bpm: number): string => {
  if (bpm < 60) return 'Largo';
  if (bpm < 76) return 'Adagio';
  if (bpm < 108) return 'Andante';
  if (bpm < 120) return 'Moderato';
  if (bpm < 168) return 'Allegro';
  if (bpm < 200) return 'Vivace';
  return 'Presto';
};

export const TRAINER_STEP_MIN = 1;
export const TRAINER_STEP_MAX = 50;
export const TRAINER_BARS_MIN = 1;
export const TRAINER_BARS_MAX = 64;

/** A saved bar + tempo + sound (+ optional timer / practice setup). Old
 *  presets (`subdivision` + `beat_accents`, no unit) are migrated by
 *  `normalizePreset`. */
export type Preset = {
  id: string;
  name: string;
  bpm: number;
  bpm_unit: BpmUnit;
  numerator: number;
  denominator: number;
  grouping: number[];
  beats: Beat[];
  sound: SoundId;
  timer?: TimerConfig | null;
  practice?: PracticeConfig | null;
};

export type MetronomeState = {
  /** In `bpm_unit` (see `rhythm.ts` → BPM convention). */
  bpm: number;
  bpm_unit: BpmUnit;
  numerator: number;
  denominator: number;
  /** Group sizes in denominator notes (all 1s for x/2, x/4). */
  grouping: number[];
  /** One card per group — the single source of truth for the bar. */
  beats: Beat[];
  sound: SoundId;
  click_volume: number;
  accent_volume: number;
  /** Overall metronome level 0–1 (monitoring, never stored in presets).
   *  Sits before the backing bus, so it also sets the click level mixed
   *  into Recorder takes. */
  master_volume: number;
  timer: TimerConfig;
  practice: PracticeConfig;
  rhythm: RhythmTrainerConfig;
  presets: Preset[];
};

export const DEFAULT_STATE: MetronomeState = {
  bpm: 100,
  bpm_unit: 'group',
  numerator: 4,
  denominator: 4,
  grouping: [1, 1, 1, 1],
  beats: [
    { level: 'accent', figure: 'quarter' },
    { level: 'normal', figure: 'quarter' },
    { level: 'normal', figure: 'quarter' },
    { level: 'normal', figure: 'quarter' },
  ],
  sound: 'click',
  click_volume: 0.7,
  accent_volume: 0.9,
  master_volume: 1,
  timer: DEFAULT_TIMER,
  practice: DEFAULT_PRACTICE,
  rhythm: DEFAULT_RHYTHM,
  presets: [],
};

const clampNum = (v: unknown, lo: number, hi: number, fallback: number) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : fallback;

const asSound = (v: unknown): SoundId =>
  SOUND_PRESETS.some((p) => p.id === v) ? (v as SoundId) : DEFAULT_STATE.sound;

/** A file without `bpm_unit` predates it and counted the denominator note —
 *  keep that so its audible tempo is unchanged. */
const asUnit = (v: unknown): BpmUnit => (v === 'group' || v === 'denominator' ? v : 'denominator');

type Loose = Partial<Record<string, unknown>>;

const tempoOf = (p: Loose) => {
  const bar = normalizeBar(p);
  const bpm_unit = asUnit(p.bpm_unit);
  const bpm = clampBpmFor({ ...bar, bpm_unit }, typeof p.bpm === 'number' && Number.isFinite(p.bpm) ? p.bpm : DEFAULT_STATE.bpm);
  return { ...bar, bpm, bpm_unit };
};

/** Coerce a stored / remote preset (current or legacy shape); null when it
 *  has no id or name. */
export const normalizePreset = (raw: unknown): Preset | null => {
  if (!raw || typeof raw !== 'object') return null;
  const p = raw as Loose;
  if (typeof p.id !== 'string' || !p.id || typeof p.name !== 'string' || !p.name) return null;
  return {
    id: p.id,
    name: p.name,
    ...tempoOf(p),
    sound: asSound(p.sound),
    timer: p.timer ? normalizeTimer(p.timer) : null,
    practice: p.practice ? normalizePractice(p.practice) : null,
  };
};

/** Coerce whatever `metronome_get_state` returned (any app version) into a
 *  full, valid state. Missing fields take defaults; never throws. */
export const normalizeState = (raw: unknown): MetronomeState => {
  const s = (raw && typeof raw === 'object' ? raw : {}) as Loose;
  return {
    ...tempoOf(s),
    sound: asSound(s.sound),
    click_volume: clampNum(s.click_volume, 0, 1, DEFAULT_STATE.click_volume),
    accent_volume: clampNum(s.accent_volume, 0, 1, DEFAULT_STATE.accent_volume),
    master_volume: clampNum(s.master_volume, 0, 1, DEFAULT_STATE.master_volume),
    timer: normalizeTimer(s.timer),
    practice: normalizePractice(s.practice, s.trainer),
    rhythm: normalizeRhythm(s.rhythm),
    presets: Array.isArray(s.presets)
      ? s.presets.map(normalizePreset).filter((p): p is Preset => p !== null)
      : [],
  };
};
