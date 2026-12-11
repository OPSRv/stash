import { describe, expect, it } from 'vitest';
import { DEFAULT_STATE, normalizePreset, normalizeState } from './metronome.constants';
import {
  barDurationSec,
  bpmRange,
  buildBarEvents,
  clampBpmFor,
  convertBpmUnit,
  figureHits,
  noteBpm,
  retempo,
  tempoUnitGlyph,
  unitSec,
  notesPerBeat,
} from './rhythm';
import {
  activeDeck,
  applyClickMode,
  applyPractice,
  barRng,
  DEFAULT_PRACTICE,
  DEFAULT_TIMER,
  deckForLevel,
  figuresForGroup,
  formatClock,
  isGapBar,
  isResponseBar,
  nextTrainerBar,
  normalizePractice,
  normalizeRhythm,
  normalizeTimer,
  RAMP_SECONDS_MAX,
  RAMP_SECONDS_MIN,
  rampDone,
  rampFraction,
  rampStepDue,
  rampNextBpm,
  timerEndsAt,
} from './session';

const SIX_EIGHT = { numerator: 6, denominator: 8, grouping: [3, 3] };
const quarters = (n: number) => Array.from({ length: n }, (_, i) => ({ level: i ? 'normal' : 'accent', figure: 'quarter' }) as const);

describe('tempo unit', () => {
  it('6/8 at ♩. = 120 plays eighths 0.1667 s apart', () => {
    const bar = { ...SIX_EIGHT, bpm: 120, bpm_unit: 'group' as const };
    expect(notesPerBeat(bar)).toBe(3);
    expect(unitSec(bar.bpm, notesPerBeat(bar))).toBeCloseTo(1 / 6, 6);
    expect(barDurationSec(bar)).toBeCloseTo(1, 6);
    expect(noteBpm(bar)).toBe(360);
    expect(tempoUnitGlyph(bar)).toBe('♩.');
    expect(tempoUnitGlyph({ ...bar, bpm_unit: 'denominator' })).toBe('♪');
  });

  it('mixed groupings keep the denominator note with a raised range', () => {
    const seven = { numerator: 7, denominator: 8, grouping: [2, 2, 3], bpm_unit: 'group' as const };
    expect(notesPerBeat(seven)).toBe(1);
    expect(bpmRange(seven)).toEqual({ min: 40, max: 480 });
    expect(bpmRange({ numerator: 7, denominator: 16, grouping: [2, 2, 3] })).toEqual({ min: 40, max: 960 });
    expect(bpmRange({ ...SIX_EIGHT, bpm_unit: 'group' })).toEqual({ min: 40, max: 240 });
    expect(bpmRange({ ...SIX_EIGHT, bpm_unit: 'denominator' })).toEqual({ min: 40, max: 480 });
    expect(bpmRange({ numerator: 4, denominator: 4, grouping: [1, 1, 1, 1] })).toEqual({ min: 40, max: 240 });
    expect(clampBpmFor(seven, 999)).toBe(480);
  });

  it('switching unit keeps the audible tempo', () => {
    const bar = { ...SIX_EIGHT, bpm: 120, bpm_unit: 'group' as const };
    expect(convertBpmUnit(bar, 'denominator')).toBe(360);
    expect(convertBpmUnit({ ...bar, bpm: 360, bpm_unit: 'denominator' }, 'group')).toBe(120);
    // Same denominator: 7/8 ♪ = 360 → 6/8 counts ♩. = 120.
    expect(retempo({ numerator: 7, denominator: 8, grouping: [2, 2, 3], bpm: 360 }, { ...SIX_EIGHT, bpm: 360, bpm_unit: 'group' })).toBe(120);
    // Across denominators the number stays (clamped).
    expect(retempo({ ...bar }, { numerator: 4, denominator: 4, grouping: [1, 1, 1, 1], bpm: 120, bpm_unit: 'group' })).toBe(120);
  });

  it('a phase-1 state (no bpm_unit) keeps its audible tempo', () => {
    const s = normalizeState({ bpm: 300, ...SIX_EIGHT, beats: quarters(2).map((b) => ({ ...b, figure: 'triplet' })) });
    expect(s.bpm_unit).toBe('denominator');
    expect(s.bpm).toBe(300);
    expect(barDurationSec(s)).toBeCloseTo(6 * (60 / 300), 6);
    // A fresh default counts the dotted beat.
    expect(DEFAULT_STATE.bpm_unit).toBe('group');
    const p = normalizePreset({ id: 'a', name: 'A', bpm: 300, ...SIX_EIGHT });
    expect(p?.bpm_unit).toBe('denominator');
    expect(p?.timer).toBeNull();
  });
});

describe('countdown timer', () => {
  const bars = { ...DEFAULT_TIMER, enabled: true, mode: 'bars' as const, bars: 4 };
  const time = { ...DEFAULT_TIMER, enabled: true, mode: 'time' as const, seconds: 10 };

  it('bars mode ends exactly after N bars', () => {
    expect(timerEndsAt(bars, 3, 99)).toBe(false);
    expect(timerEndsAt(bars, 4, 0)).toBe(true);
  });

  it('time mode ends at the first bar line at or after the time', () => {
    // 2.4 s bars: lines at 9.6 (not yet) and 12.0 (ends).
    expect(timerEndsAt(time, 4, 9.6)).toBe(false);
    expect(timerEndsAt(time, 5, 12)).toBe(true);
    expect(timerEndsAt({ ...time, enabled: false }, 99, 999)).toBe(false);
  });

  it('formats and normalises', () => {
    expect(formatClock(222)).toBe('3:42');
    expect(formatClock(3600)).toBe('1:00:00');
    expect(formatClock(-3)).toBe('0:00');
    expect(normalizeTimer({ seconds: 3, bars: 5000, mode: 'x', on_end: 'chime' })).toEqual({
      ...DEFAULT_TIMER,
      seconds: 10,
      bars: 999,
      on_end: 'chime',
    });
  });
});

describe('speed trainer (tempo ramp)', () => {
  const up = { ...DEFAULT_PRACTICE.ramp, enabled: true, step_bpm: 5, every_bars: 2, target_bpm: 110 };
  const bars = (n: number) => ({ bars: n, sec: n * 2 });

  it('steps up every N bars and stops at the target', () => {
    expect(rampNextBpm(up, bars(1), 100, 240)).toBeNull();
    expect(rampNextBpm(up, bars(2), 100, 240)).toBe(105);
    expect(rampNextBpm(up, bars(2), 108, 240)).toBe(110);
    expect(rampNextBpm(up, bars(2), 110, 240)).toBeNull();
    expect(rampDone(up, bars(2), 110, 240)).toBe(false);
    expect(rampDone({ ...up, at_target: 'stop' }, bars(2), 110, 240)).toBe(true);
    expect(rampDone({ ...up, at_target: 'stop' }, bars(1), 110, 240)).toBe(false);
  });

  it('steps down to the target', () => {
    const down = { ...up, direction: 'down' as const, target_bpm: 90 };
    expect(rampNextBpm(down, bars(2), 100, 240)).toBe(95);
    expect(rampNextBpm(down, bars(2), 92, 240)).toBe(90);
    expect(rampNextBpm(down, bars(2), 90, 240)).toBeNull();
  });

  it('time interval: steps at the first bar line at/after N seconds, ignoring bars', () => {
    const timed = { ...up, every_unit: 'seconds' as const, every_seconds: 30, every_bars: 1 };
    expect(rampStepDue(timed, { bars: 14, sec: 28 })).toBe(false);
    expect(rampNextBpm(timed, { bars: 14, sec: 28 }, 100, 240)).toBeNull();
    expect(rampStepDue(timed, { bars: 15, sec: 30 })).toBe(true);
    expect(rampNextBpm(timed, { bars: 15, sec: 31.4 }, 100, 240)).toBe(105);
    expect(rampDone({ ...timed, at_target: 'stop' }, { bars: 2, sec: 29.9 }, 110, 240)).toBe(false);
    expect(rampDone({ ...timed, at_target: 'stop' }, { bars: 16, sec: 32 }, 110, 240)).toBe(true);
  });

  it('bars interval never fires at the run start', () => {
    expect(rampStepDue(up, { bars: 0, sec: 0 })).toBe(false);
  });

  it('progress runs from start to target in the ramp direction', () => {
    expect(rampFraction(up, 100, 100, 240)).toBe(0);
    expect(rampFraction(up, 100, 105, 240)).toBe(0.5);
    expect(rampFraction(up, 100, 110, 240)).toBe(1);
    expect(rampFraction(up, 120, 120, 240)).toBe(1);
    expect(rampFraction({ ...up, direction: 'down', target_bpm: 80 }, 100, 90, 240)).toBe(0.5);
  });

  it('normalises the interval unit and seconds; legacy states load as bars', () => {
    const p = normalizePractice({ ramp: { enabled: true, every_unit: 'seconds', every_seconds: 1 } });
    expect(p.ramp).toMatchObject({ every_unit: 'seconds', every_seconds: RAMP_SECONDS_MIN });
    expect(normalizePractice({ ramp: { every_seconds: 99999 } }).ramp.every_seconds).toBe(RAMP_SECONDS_MAX);
    expect(normalizePractice({ ramp: { every_unit: 'minutes' } }).ramp.every_unit).toBe('bars');
    const legacy = normalizePractice({ ramp: { enabled: true, step_bpm: 5, every_bars: 2, target_bpm: 140, start_bpm: 100 } });
    expect(legacy.ramp).toMatchObject({ every_unit: 'bars', every_bars: 2, every_seconds: 60, start_bpm: 100 });
  });

  it('loads the legacy trainer as an upward ramp', () => {
    const p = normalizePractice(undefined, { enabled: true, step_bpm: 3, every_bars: 8, target_bpm: 140 });
    expect(p.ramp).toMatchObject({ enabled: true, direction: 'up', step_bpm: 3, every_bars: 8, target_bpm: 140, start_bpm: null });
    expect(normalizeState({ trainer: { enabled: true, step_bpm: 3 } }).practice.ramp.step_bpm).toBe(3);
  });
});

describe('applyPractice', () => {
  const bar = buildBarEvents({ grouping: [1, 1, 1, 1], beats: quarters(4).map((b) => ({ ...b, figure: 'eighths' })) }).events;
  const gap = { ...DEFAULT_PRACTICE.gap, enabled: true, on_bars: 2, off_bars: 2 };

  it('gap click silences the off bars and keeps the events', () => {
    expect([0, 1, 2, 3, 4, 5].map((i) => isGapBar(gap, i))).toEqual([false, false, true, true, false, false]);
    const on = applyPractice(bar, { gap, random_mute: DEFAULT_PRACTICE.random_mute }, 1, () => 0);
    expect(on.silent).toBe(false);
    expect(on.events.filter((e) => e.kind !== 'rest')).toHaveLength(8);
    const off = applyPractice(bar, { gap, random_mute: DEFAULT_PRACTICE.random_mute }, 2, () => 0);
    expect(off.silent).toBe(true);
    expect(off.events).toHaveLength(8); // cards still animate
    expect(off.events.every((e) => e.kind === 'rest')).toBe(true);
    const kept = applyPractice(bar, { gap: { ...gap, keep_downbeat: true }, random_mute: DEFAULT_PRACTICE.random_mute }, 2, () => 0);
    expect(kept.events.filter((e) => e.kind !== 'rest').map((e) => [e.beat, e.step])).toEqual([[0, 0]]);
  });

  it('random mute is deterministic per seed + bar and spares the downbeat', () => {
    const rm = { enabled: true, percent: 50, allow_downbeat: false };
    const run = (seed: number, i: number) => applyPractice(bar, { gap: DEFAULT_PRACTICE.gap, random_mute: rm }, i, barRng(seed, i)).mutedBeats;
    const a = Array.from({ length: 32 }, (_, i) => run(42, i));
    const b = Array.from({ length: 32 }, (_, i) => run(42, i));
    expect(a).toEqual(b);
    expect(a.flat()).not.toContain(0);
    const total = a.flat().length;
    expect(total).toBeGreaterThan(20); // ≈ 32 bars × 3 beats × 50 %
    expect(total).toBeLessThan(76);
    expect(Array.from({ length: 32 }, (_, i) => run(7, i))).not.toEqual(a);
    // Muted beats lose every hit; others are untouched.
    const out = applyPractice(bar, { gap: DEFAULT_PRACTICE.gap, random_mute: rm }, 3, barRng(42, 3));
    for (const e of out.events) {
      if (out.mutedBeats.includes(e.beat)) expect(e.kind).toBe('rest');
      else expect(e.kind).not.toBe('rest');
    }
    const all = applyPractice(bar, { gap: DEFAULT_PRACTICE.gap, random_mute: { ...rm, percent: 100, allow_downbeat: true } }, 0, barRng(1, 0));
    expect(all.mutedBeats).toEqual([0, 1, 2, 3]);
  });
});

describe('rhythm trainer', () => {
  it('builds cumulative decks', () => {
    expect(deckForLevel(1)).toEqual(['quarter', 'eighths', 'rest']);
    expect(deckForLevel(2)).toHaveLength(7);
    expect(deckForLevel(4)).toContain('sextuplet');
    expect(activeDeck({ level: 0, deck: ['triplet'] })).toEqual(['triplet']);
    expect(normalizeRhythm({ level: 9, deck: ['nope'], every_bars: 3 })).toMatchObject({ level: 4, every_bars: 2 });
  });

  it('only deals figures that fit the group size', () => {
    const deck = deckForLevel(4);
    for (const f of figuresForGroup(deck, 3)) expect([1, 3, 6]).toContain(figureHits(f).length);
    for (const f of figuresForGroup(deck, 2)) expect([1, 2, 4]).toContain(figureHits(f).length);
    expect(figuresForGroup(deck, 1)).toEqual(deck);
  });

  it('never repeats the identical bar and keeps the bar length', () => {
    const rng = barRng(5, 0);
    let prev: string[] | null = null;
    for (let i = 0; i < 200; i++) {
      const bar = nextTrainerBar(deckForLevel(2), prev, rng, [1, 1, 1, 1]);
      expect(bar).toHaveLength(4);
      if (prev) expect(bar).not.toEqual(prev);
      prev = bar;
    }
    // A one-figure deck can only repeat.
    expect(nextTrainerBar(['quarter'], ['quarter'], rng, [1])).toEqual(['quarter']);
  });

  it('click modes keep the grid and sound only the pulse', () => {
    const beats = [
      { level: 'accent' as const, figure: 'sixteenths' },
      { level: 'normal' as const, figure: 'rest' },
      { level: 'mute' as const, figure: 'quarter' },
    ];
    const ev = buildBarEvents({ grouping: [1, 1, 1], beats }).events;
    const pulse = applyClickMode(ev, beats, 'beats');
    expect(pulse).toHaveLength(ev.length);
    expect(pulse.filter((e) => e.kind !== 'rest').map((e) => [e.beat, e.kind])).toEqual([
      [0, 'accent'],
      [1, 'normal'],
    ]);
    const down = applyClickMode(ev, beats, 'downbeat');
    expect(down.filter((e) => e.kind !== 'rest').map((e) => e.beat)).toEqual([0]);
    expect(applyClickMode(ev, beats, 'full')).toBe(ev);
  });

  it('call & response alternates listen / your-turn periods', () => {
    const cfg = { every_bars: 2, call_response: true };
    expect([0, 1, 2, 3, 4].map((i) => isResponseBar(cfg, i))).toEqual([false, false, true, true, false]);
    expect(isResponseBar({ ...cfg, call_response: false }, 3)).toBe(false);
  });
});

describe('master volume', () => {
  it('defaults to today’s loudness, clamps, and never rides in presets', () => {
    expect(normalizeState({}).master_volume).toBe(1);
    expect(normalizeState({ master_volume: 3 }).master_volume).toBe(1);
    expect(normalizeState({ master_volume: 0.4 }).master_volume).toBe(0.4);
    expect(normalizePreset({ id: 'a', name: 'A', master_volume: 0.2 })).not.toHaveProperty('master_volume');
  });
});
