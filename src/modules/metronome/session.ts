/**
 * Practice session logic — pure, applied by the engine once per bar at bar
 * build time, so every tool is bar-synchronous and testable:
 *
 *  - countdown timer (`timerEndsAt`),
 *  - practice tools: speed trainer / tempo ramp (`rampNextBpm`, driven on the
 *    main thread; steps every N bars or every N seconds, always on a bar line),
 *    gap click and random mute (`applyPractice` on the bar's event list),
 *  - rhythm trainer / flash cards (`nextTrainerBar`, `applyClickMode`).
 *
 * Mirrored in Rust by `src-tauri/src/modules/metronome/session.rs` (config
 * shapes, defaults, clamps, deck levels).
 */
import { type BarEvent, type Beat, FIGURES, figureHits } from './rhythm';

// ---------------------------------------------------------------- config

export type TimerMode = 'time' | 'bars';
export type TimerEnd = 'stop' | 'chime';
export type TimerConfig = {
  enabled: boolean;
  mode: TimerMode;
  /** Session length in seconds (time mode), 10 s – 120 min. */
  seconds: number;
  /** Session length in bars (bars mode), 1–999. */
  bars: number;
  on_end: TimerEnd;
};

export const TIMER_SECONDS_MIN = 10;
export const TIMER_SECONDS_MAX = 120 * 60;
export const TIMER_BARS_MIN = 1;
export const TIMER_BARS_MAX = 999;

export const DEFAULT_TIMER: TimerConfig = { enabled: false, mode: 'time', seconds: 300, bars: 32, on_end: 'stop' };

export type RampUnit = 'bars' | 'seconds';
export type RampConfig = {
  enabled: boolean;
  direction: 'up' | 'down';
  step_bpm: number;
  /** Step interval unit. Time steps still land on the next bar line. */
  every_unit: RampUnit;
  every_bars: number;
  /** Interval in seconds (`every_unit: 'seconds'`), 5 s – 30 min. */
  every_seconds: number;
  target_bpm: number;
  /** BPM to jump to on play; null = start from the current tempo. */
  start_bpm: number | null;
  /** What to do once the target has been held for one more step. */
  at_target: 'keep' | 'stop';
};

export const RAMP_SECONDS_MIN = 5;
export const RAMP_SECONDS_MAX = 30 * 60;

export type GapConfig = { enabled: boolean; on_bars: number; off_bars: number; keep_downbeat: boolean };
export type RandomMuteConfig = { enabled: boolean; percent: number; allow_downbeat: boolean };
export type PracticeConfig = { ramp: RampConfig; gap: GapConfig; random_mute: RandomMuteConfig };

export const DEFAULT_PRACTICE: PracticeConfig = {
  ramp: {
    enabled: false,
    direction: 'up',
    step_bpm: 4,
    every_unit: 'bars',
    every_bars: 4,
    every_seconds: 60,
    target_bpm: 160,
    start_bpm: null,
    at_target: 'keep',
  },
  gap: { enabled: false, on_bars: 2, off_bars: 2, keep_downbeat: false },
  random_mute: { enabled: false, percent: 30, allow_downbeat: false },
};

export type RhythmClick = 'full' | 'beats' | 'downbeat';
export type RhythmTrainerConfig = {
  enabled: boolean;
  /** Deck difficulty 1–4; 0 = custom `deck`. */
  level: number;
  /** Figures in play (used when `level` is 0). */
  deck: string[];
  every_bars: number;
  click: RhythmClick;
  /** Bar A plays the figures (listen), bar B the pulse only (your turn). */
  call_response: boolean;
};

export const RHYTHM_EVERY = [1, 2, 4, 8] as const;

/** Cumulative difficulty decks, like the rings of a physical flash-card set. */
export const DECK_LEVELS: readonly (readonly string[])[] = [
  ['quarter', 'eighths', 'rest'],
  ['offbeat-eighth', 'sixteenths', 'two-sixteenths-eighth', 'eighth-two-sixteenths'],
  ['dotted-eighth-sixteenth', 'sixteenth-dotted-eighth', 'sixteenth-eighth-sixteenth', 'sixteenth-offbeats'],
  ['triplet', 'triplet-rest-1', 'triplet-rest-2', 'triplet-rest-3', 'sextuplet'],
];

export const deckForLevel = (level: number): string[] =>
  DECK_LEVELS.slice(0, Math.max(1, Math.min(DECK_LEVELS.length, level))).flat();

export const DEFAULT_RHYTHM: RhythmTrainerConfig = {
  enabled: false,
  level: 1,
  deck: deckForLevel(1),
  every_bars: 2,
  click: 'full',
  call_response: false,
};

/** The deck actually in play (level preset or custom list). */
export const activeDeck = (cfg: Pick<RhythmTrainerConfig, 'level' | 'deck'>): string[] =>
  cfg.level >= 1 ? deckForLevel(cfg.level) : cfg.deck.length ? cfg.deck : deckForLevel(1);

// ---------------------------------------------------------------- normalise

type Loose = Partial<Record<string, unknown>>;
const obj = (v: unknown): Loose => (v && typeof v === 'object' ? (v as Loose) : {});
const num = (v: unknown, lo: number, hi: number, d: number) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, Math.round(v))) : d;
const bool = (v: unknown, d: boolean) => (typeof v === 'boolean' ? v : d);
const oneOf = <T extends string>(v: unknown, opts: readonly T[], d: T): T =>
  opts.includes(v as T) ? (v as T) : d;
const FIGURE_IDS = new Set(FIGURES.map((f) => f.id));

export const normalizeTimer = (raw: unknown): TimerConfig => {
  const t = obj(raw);
  const d = DEFAULT_TIMER;
  return {
    enabled: bool(t.enabled, d.enabled),
    mode: oneOf(t.mode, ['time', 'bars'] as const, d.mode),
    seconds: num(t.seconds, TIMER_SECONDS_MIN, TIMER_SECONDS_MAX, d.seconds),
    bars: num(t.bars, TIMER_BARS_MIN, TIMER_BARS_MAX, d.bars),
    on_end: oneOf(t.on_end, ['stop', 'chime'] as const, d.on_end),
  };
};

/** Accepts the current shape or the legacy `trainer` (tempo ramp up). */
export const normalizePractice = (raw: unknown, legacyTrainer?: unknown): PracticeConfig => {
  const p = obj(raw);
  const r = obj(p.ramp ?? legacyTrainer);
  const g = obj(p.gap);
  const m = obj(p.random_mute);
  const d = DEFAULT_PRACTICE;
  return {
    ramp: {
      enabled: bool(r.enabled, d.ramp.enabled),
      direction: oneOf(r.direction, ['up', 'down'] as const, d.ramp.direction),
      step_bpm: num(r.step_bpm, 1, 50, d.ramp.step_bpm),
      every_unit: oneOf(r.every_unit, ['bars', 'seconds'] as const, d.ramp.every_unit),
      every_bars: num(r.every_bars, 1, 64, d.ramp.every_bars),
      every_seconds: num(r.every_seconds, RAMP_SECONDS_MIN, RAMP_SECONDS_MAX, d.ramp.every_seconds),
      target_bpm: num(r.target_bpm, 40, 960, d.ramp.target_bpm),
      start_bpm: typeof r.start_bpm === 'number' ? num(r.start_bpm, 40, 960, 100) : null,
      at_target: oneOf(r.at_target, ['keep', 'stop'] as const, d.ramp.at_target),
    },
    gap: {
      enabled: bool(g.enabled, d.gap.enabled),
      on_bars: num(g.on_bars, 1, 16, d.gap.on_bars),
      off_bars: num(g.off_bars, 1, 16, d.gap.off_bars),
      keep_downbeat: bool(g.keep_downbeat, d.gap.keep_downbeat),
    },
    random_mute: {
      enabled: bool(m.enabled, d.random_mute.enabled),
      percent: num(m.percent, 0, 100, d.random_mute.percent),
      allow_downbeat: bool(m.allow_downbeat, d.random_mute.allow_downbeat),
    },
  };
};

export const normalizeRhythm = (raw: unknown): RhythmTrainerConfig => {
  const r = obj(raw);
  const d = DEFAULT_RHYTHM;
  const deck = Array.isArray(r.deck) ? r.deck.filter((f): f is string => typeof f === 'string' && FIGURE_IDS.has(f)) : [];
  return {
    enabled: bool(r.enabled, d.enabled),
    level: num(r.level, 0, DECK_LEVELS.length, d.level),
    deck: deck.length ? [...new Set(deck)] : d.deck,
    every_bars: (RHYTHM_EVERY as readonly unknown[]).includes(r.every_bars) ? (r.every_bars as number) : d.every_bars,
    click: oneOf(r.click, ['full', 'beats', 'downbeat'] as const, d.click),
    call_response: bool(r.call_response, d.call_response),
  };
};

// ---------------------------------------------------------------- rng

/** Small seeded PRNG (mulberry32) → [0, 1). */
export const mulberry32 = (seed: number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

/** Per-bar stream: the same session seed + bar index always draws the same. */
export const barRng = (seed: number, barIndex: number) =>
  mulberry32(Math.imul(seed ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(barIndex + 1, 0xc2b2ae35));

// ---------------------------------------------------------------- timer

/** Does the bar starting now end the session? Checked at each bar line, so a
 *  session always ends ON a bar line: bars mode after exactly `bars` bars,
 *  time mode at the first bar line at/after `seconds`. */
export const timerEndsAt = (t: TimerConfig, barsDone: number, elapsedSec: number): boolean => {
  if (!t.enabled) return false;
  return t.mode === 'bars' ? barsDone >= t.bars : elapsedSec >= t.seconds - 1e-6;
};

/** `3:42` / `1:05:00`. */
export const formatClock = (sec: number): string => {
  const s = Math.max(0, Math.ceil(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const mm = h ? String(m).padStart(2, '0') : String(m);
  return `${h ? `${h}:` : ''}${mm}:${String(r).padStart(2, '0')}`;
};

// ---------------------------------------------------------------- ramp

/** How long the speed trainer has run since its last step (or since play),
 *  measured at a bar line: whole bars and audio seconds. */
export type RampClock = { bars: number; sec: number };

/** Is a step due at this bar line? Bars mode: exactly every N bars. Time
 *  mode: the first bar line at/after N seconds — so the tempo never changes
 *  mid-bar. The caller restarts its clock whenever a step is due. */
export const rampStepDue = (ramp: RampConfig, since: RampClock): boolean =>
  ramp.every_unit === 'seconds'
    ? since.sec >= ramp.every_seconds - 1e-6
    : since.bars > 0 && since.bars >= ramp.every_bars;

/** Effective target BPM inside the meter's range. */
export const rampTarget = (ramp: RampConfig, max: number) => Math.max(40, Math.min(max, ramp.target_bpm));

/** Next BPM at a due step, or null for no change. At the target it returns
 *  null (`at_target: keep`); `rampDone` tells the caller to stop. */
export const rampNextBpm = (ramp: RampConfig, since: RampClock, bpm: number, max: number): number | null => {
  if (!ramp.enabled || !rampStepDue(ramp, since)) return null;
  const target = rampTarget(ramp, max);
  if (ramp.direction === 'up') return bpm >= target ? null : Math.min(target, bpm + ramp.step_bpm);
  return bpm <= target ? null : Math.max(target, bpm - ramp.step_bpm);
};

/** At a due step with the target already reached and `at_target: stop`. */
export const rampDone = (ramp: RampConfig, since: RampClock, bpm: number, max: number): boolean =>
  ramp.enabled &&
  ramp.at_target === 'stop' &&
  rampStepDue(ramp, since) &&
  rampNextBpm(ramp, since, bpm, max) === null;

/** 0 → 1 of the way from `from` to the target (1 when there is no way to go
 *  in the ramp's direction). */
export const rampFraction = (ramp: RampConfig, from: number, bpm: number, max: number): number => {
  const span = rampTarget(ramp, max) - from;
  const sign = ramp.direction === 'up' ? 1 : -1;
  if (span * sign <= 0) return 1;
  return Math.max(0, Math.min(1, (bpm - from) / span));
};

// ---------------------------------------------------------------- practice

/** Is bar `barIndex` (0-based from play) one of the gap's silent bars? */
export const isGapBar = (gap: GapConfig, barIndex: number): boolean =>
  gap.enabled && barIndex % (gap.on_bars + gap.off_bars) >= gap.on_bars;

/** Gap click + random mute as a pure transform of one bar's events. Muted
 *  hits become `rest` (they still exist, so cards keep animating and bar
 *  counting stays intact). Random mute drops whole beats; one rng draw per
 *  beat in order, so a seed + bar index is fully reproducible. */
export const applyPractice = (
  events: BarEvent[],
  practice: Pick<PracticeConfig, 'gap' | 'random_mute'>,
  barIndex: number,
  rng: () => number,
): { events: BarEvent[]; silent: boolean; mutedBeats: number[] } => {
  const silent = isGapBar(practice.gap, barIndex);
  const beats = events.length ? events[events.length - 1].beat + 1 : 0;
  const muted = new Set<number>();
  const rm = practice.random_mute;
  if (rm.enabled && rm.percent > 0) {
    for (let b = 0; b < beats; b++) {
      const roll = rng();
      if (b === 0 && !rm.allow_downbeat) continue;
      if (roll < rm.percent / 100) muted.add(b);
    }
  }
  const out = events.map((e) => {
    if (e.kind === 'rest') return e;
    if (muted.has(e.beat)) return { ...e, kind: 'rest' as const };
    if (silent) {
      const keep = practice.gap.keep_downbeat && e.beat === 0 && e.kind !== 'ghost';
      return keep ? e : { ...e, kind: 'rest' as const };
    }
    return e;
  });
  return { events: out, silent, mutedBeats: [...muted] };
};

// ---------------------------------------------------------------- rhythm trainer

/** Figures playable in a card of `size` denominator notes. A 1-note card
 *  (x/2, x/4) takes the whole deck; a 3-group (6/8 …) only figures whose
 *  steps divide evenly into its three notes (1, 3 or 6 steps — the triplet
 *  family reads as plain eighths/sixteenths there); 2- and 4-groups only
 *  binary figures (1, 2 or 4 steps). Empty → the size's default. */
export const figuresForGroup = (deck: readonly string[], size: number): string[] => {
  if (size === 1) return [...deck];
  const ok = size === 3 ? [1, 3, 6] : [1, 2, 4];
  return deck.filter((f) => ok.includes(figureHits(f).length));
};

const DEFAULTS_BY_SIZE: Record<number, string> = { 1: 'quarter', 2: 'eighths', 3: 'triplet', 4: 'sixteenths' };

/** Deal the next flash-card bar: one random deck figure per card, never the
 *  identical bar twice in a row when the deck allows another. */
export const nextTrainerBar = (
  deck: readonly string[],
  prev: readonly string[] | null,
  rng: () => number,
  grouping: readonly number[],
): string[] => {
  const pools = grouping.map((size) => {
    const pool = figuresForGroup(deck, size);
    return pool.length ? pool : [DEFAULTS_BY_SIZE[size] ?? 'quarter'];
  });
  const deal = () => pools.map((pool) => pool[Math.floor(rng() * pool.length)]);
  const variety = pools.some((p) => p.length > 1);
  let bar = deal();
  for (let i = 0; variety && prev && i < 8 && bar.join() === prev.join(); i++) bar = deal();
  return bar;
};

/** Trainer click modes on a built bar: `beats` sounds only each card's first
 *  step (the pulse, even under a rest figure), `downbeat` only beat 1. Rests
 *  stay so the cells still light; muted cards stay silent. */
export const applyClickMode = (events: BarEvent[], beats: readonly Beat[], mode: RhythmClick): BarEvent[] => {
  if (mode === 'full') return events;
  return events.map((e) => {
    const level = beats[e.beat]?.level ?? 'normal';
    const pulse = e.step === 0 && level !== 'mute' && (mode === 'beats' || e.beat === 0);
    if (!pulse) return e.kind === 'rest' ? e : { ...e, kind: 'rest' as const };
    return { ...e, kind: level === 'accent' ? 'accent' : 'normal' };
  });
};

/** Bars a trainer card set stays up: `every`, doubled for call & response. */
export const trainerPeriod = (cfg: Pick<RhythmTrainerConfig, 'every_bars' | 'call_response'>): number =>
  cfg.every_bars * (cfg.call_response ? 2 : 1);

/** Call & response: second half of each period is the "your turn" bar(s). */
export const isResponseBar = (cfg: Pick<RhythmTrainerConfig, 'every_bars' | 'call_response'>, barIndex: number): boolean =>
  cfg.call_response && barIndex % trainerPeriod(cfg) >= cfg.every_bars;
