import { describe, expect, it } from 'vitest';
import {
  barDurationSec,
  buildBarEvents,
  defaultGrouping,
  FIGURES,
  figureHits,
  groupingOptions,
  normalizeBar,
  parseFigure,
  parseGrouping,
  patchBar,
  reshapeBeats,
  type Beat,
} from './rhythm';
import { layoutFigure } from './components/NoteGlyph';
import { normalizePreset, normalizeState } from './metronome.constants';

const q = (level: Beat['level'] = 'normal', figure = 'quarter'): Beat => ({ level, figure });

describe('figures', () => {
  it('parses ids, patterns and canonicalises library patterns', () => {
    expect(parseFigure('Eighths')).toBe('eighths');
    expect(parseFigure('x-x')).toBe('triplet-rest-2');
    expect(parseFigure('1.11')).toBe('eighth-two-sixteenths');
    expect(parseFigure('x-x--x')).toBe('x-x--x');
    expect(parseFigure('xxxxx')).toBeNull();
    expect(parseFigure('swing')).toBeNull();
    expect(figureHits('rest')).toEqual([false]);
  });

  it('library ids and patterns are unique', () => {
    expect(new Set(FIGURES.map((f) => f.id)).size).toBe(FIGURES.length);
    expect(new Set(FIGURES.map((f) => f.pattern)).size).toBe(FIGURES.length);
  });
});

describe('grouping', () => {
  it('defaults compound and odd meters', () => {
    expect(defaultGrouping(6, 8)).toEqual([3, 3]);
    expect(defaultGrouping(7, 8)).toEqual([2, 2, 3]);
    expect(defaultGrouping(5, 8)).toEqual([3, 2]);
    expect(defaultGrouping(12, 8)).toEqual([3, 3, 3, 3]);
    expect(defaultGrouping(3, 8)).toEqual([3]);
    expect(defaultGrouping(4, 4)).toEqual([1, 1, 1, 1]);
  });

  it('offers the default first and every 2/3 split', () => {
    expect(groupingOptions(7, 8)).toEqual([
      [2, 2, 3],
      [3, 2, 2],
      [2, 3, 2],
    ]);
    expect(groupingOptions(5, 8)).toEqual([
      [3, 2],
      [2, 3],
    ]);
    expect(groupingOptions(4, 4)).toEqual([]);
    expect(parseGrouping('2+2+3')).toEqual([2, 2, 3]);
    expect(parseGrouping('9')).toBeNull();
  });
});

describe('bar events', () => {
  it('flattens a mixed 4/4 bar with levels and ghosts', () => {
    const { events, units } = buildBarEvents({
      grouping: [1, 1, 1, 1],
      beats: [q('accent', 'eighths'), q('normal', 'x-xx'), q('mute', 'triplet'), q('normal', 'offbeat-eighth')],
    });
    expect(units).toBe(4);
    expect(events.map((e) => [e.offset, e.kind])).toEqual([
      [0, 'accent'],
      [0.5, 'ghost'],
      [1, 'normal'],
      [1.25, 'rest'],
      [1.5, 'ghost'],
      [1.75, 'ghost'],
      [2, 'rest'],
      [2 + 1 / 3, 'rest'],
      [2 + 2 / 3, 'rest'],
      [3, 'rest'],
      [3.5, 'normal'],
    ]);
  });

  it('spreads a group figure over the whole group (7/8 = 2+2+3)', () => {
    const bar = normalizeBar({ numerator: 7, denominator: 8 });
    const { events, units } = buildBarEvents(bar);
    expect(units).toBe(7);
    expect(events.map((e) => e.offset)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(events.filter((e) => e.step === 0).map((e) => e.offset)).toEqual([0, 2, 4]);
    expect(events[0].kind).toBe('accent');
  });

  it('bar duration counts the denominator note', () => {
    expect(barDurationSec({ bpm: 120, numerator: 4 })).toBeCloseTo(2);
    expect(barDurationSec({ bpm: 180, numerator: 6 })).toBeCloseTo(2);
    expect(barDurationSec({ bpm: 60, numerator: 7 })).toBeCloseTo(7);
  });
});

describe('migration & reshape', () => {
  it('migrates the legacy subdivision + accents shape', () => {
    const bar = normalizeBar({ numerator: 3, denominator: 4, subdivision: 2, beat_accents: [true, false, true] });
    expect(bar.beats).toEqual([q('accent', 'eighths'), q('normal', 'eighths'), q('accent', 'eighths')]);
    const six = normalizeBar({ numerator: 6, denominator: 8, subdivision: 2, beat_accents: [true, false, false, true, false, false] });
    expect(six.grouping).toEqual([3, 3]);
    expect(six.beats).toEqual([q('accent', 'sextuplet'), q('accent', 'sextuplet')]);
  });

  it('never throws on junk and keeps unknown figures as quarter', () => {
    const s = normalizeState({ bpm: 'fast', beats: [{ level: 'loud', figure: 'nope' }], numerator: 1 });
    expect(s.bpm).toBe(100);
    expect(s.beats).toEqual([q('normal', 'quarter')]);
    expect(normalizeState(null).beats).toHaveLength(4);
  });

  it('migrates old presets and round-trips new ones', () => {
    const old = normalizePreset({
      id: 'a',
      name: 'Old',
      bpm: 90,
      numerator: 4,
      denominator: 4,
      subdivision: 3,
      sound: 'wood',
      beat_accents: [true, false, false, false],
    });
    expect(old?.beats[0]).toEqual(q('accent', 'triplet'));
    expect(normalizePreset(JSON.parse(JSON.stringify(old)))).toEqual(old);
    expect(normalizePreset({ id: '', name: 'x' })).toBeNull();
  });

  it('re-fits cards when the meter or grouping changes', () => {
    const four = normalizeBar({ numerator: 4, denominator: 4 });
    const eighths = { ...four, beats: four.beats.map((b) => ({ ...b, figure: 'eighths' })) };
    const five = patchBar(eighths, { numerator: 5 });
    expect(five.beats[4]).toEqual(q('normal', 'eighths'));
    const seven = patchBar(eighths, { numerator: 7, denominator: 8 });
    expect(seven.grouping).toEqual([2, 2, 3]);
    expect(seven.beats.map((b) => b.figure)).toEqual(['eighths', 'eighths', 'triplet']);
    // Regrouping follows default figures but keeps a custom one.
    const custom = { ...seven, beats: [seven.beats[0], q('normal', 'x-'), seven.beats[2]] };
    expect(patchBar(custom, { grouping: [3, 2, 2] }).beats.map((b) => b.figure)).toEqual(['triplet', 'x-', 'eighths']);
    expect(reshapeBeats([], [], [1, 1])).toEqual([q('accent'), q('normal')]);
  });
});

describe('glyph layout', () => {
  it('engraves dotted values, holds and tuplets', () => {
    const v = (f: string, g?: number, d?: number) =>
      layoutFigure(f, g, d).tokens.map((t) => `${t.rest ? 'r' : 'n'}${t.power}${t.dotted ? '.' : ''}`);
    expect(v('dotted-eighth-sixteenth')).toEqual(['n3.', 'n4']);
    expect(v('offbeat-eighth')).toEqual(['r3', 'n3']);
    expect(v('triplet-rest-2')).toEqual(['n2', 'n3']);
    expect(layoutFigure('triplet').tuplet).toBe(3);
    expect(layoutFigure('triplet', 3, 8).tuplet).toBeNull();
    expect(v('quarter', 3, 8)).toEqual(['n2.']);
    expect(v('quarter', 1, 2)).toEqual(['n1']);
  });
});
