/**
 * Bar model of the metronome — pure, framework-free.
 *
 * A bar is `numerator / denominator` split into `grouping` (sizes in
 * denominator notes; all 1s for x/2 and x/4, e.g. 2+2+3 for 7/8). Each group
 * is one **beat card** = `{ level, figure }`. A figure is a rhythm inside the
 * card: a hit mask over 1–6 equal steps, stored either as a stable library
 * id (`eighths`, `triplet-rest-2`, …) or as a custom step pattern (`x-xx`).
 *
 * BPM convention: BPM counts the denominator note (♩ in x/4, ♪ in x/8, 16th
 * in x/16, half in x/2) — except in all-3 groupings (6/8, 9/8, 12/8, …) with
 * `bpm_unit: 'group'` (the default there), where it counts the dotted group
 * note (♩. = 3 eighths). `barDurationSec` is the single source of timing.
 *
 * Mirrored in Rust by `src-tauri/src/modules/metronome/rhythm.rs` — keep the
 * figure library and grouping rules in sync.
 */

export type BeatLevel = 'accent' | 'normal' | 'mute';
export const BEAT_LEVELS: readonly BeatLevel[] = ['accent', 'normal', 'mute'];

/** One beat card. `figure` is a library id or a custom `x`/`-` pattern. */
export type Beat = { level: BeatLevel; figure: string };

export type FigureDef = { id: string; label: string; pattern: string };

/** Built-in figure library. Ids are stable API (presets, agent surface). */
export const FIGURES: readonly FigureDef[] = [
  { id: 'quarter', label: 'Quarter', pattern: 'x' },
  { id: 'eighths', label: 'Eighths', pattern: 'xx' },
  { id: 'offbeat-eighth', label: 'Off-beat eighth', pattern: '-x' },
  { id: 'rest', label: 'Rest', pattern: '-' },
  { id: 'triplet', label: 'Triplet', pattern: 'xxx' },
  { id: 'triplet-rest-1', label: 'Triplet, first rest', pattern: '-xx' },
  { id: 'triplet-rest-2', label: 'Shuffle (triplet, middle rest)', pattern: 'x-x' },
  { id: 'triplet-rest-3', label: 'Triplet, last rest', pattern: 'xx-' },
  { id: 'sixteenths', label: 'Sixteenths', pattern: 'xxxx' },
  { id: 'sixteenth-offbeats', label: 'Sixteenth off-beats', pattern: '-x-x' },
  { id: 'two-sixteenths-eighth', label: 'Two sixteenths + eighth', pattern: 'xxx-' },
  { id: 'eighth-two-sixteenths', label: 'Eighth + two sixteenths', pattern: 'x-xx' },
  { id: 'dotted-eighth-sixteenth', label: 'Dotted eighth + sixteenth', pattern: 'x--x' },
  { id: 'sixteenth-dotted-eighth', label: 'Sixteenth + dotted eighth', pattern: 'xx--' },
  { id: 'sixteenth-eighth-sixteenth', label: 'Sixteenth, eighth, sixteenth', pattern: 'xx-x' },
  { id: 'sextuplet', label: 'Sextuplet', pattern: 'xxxxxx' },
];

/** Step counts a custom figure may use. */
export const CUSTOM_STEPS = [2, 3, 4, 6] as const;
export type CustomSteps = (typeof CUSTOM_STEPS)[number];
const PATTERN_LENGTHS = new Set([1, 2, 3, 4, 6]);

const BY_ID = new Map(FIGURES.map((f) => [f.id, f]));
const BY_PATTERN = new Map(FIGURES.map((f) => [f.pattern, f.id]));

/** The four "apply to all" figures behind the subdivision picker (and `sub=1..4`). */
export const SUBDIVISION_FIGURES = ['quarter', 'eighths', 'triplet', 'sixteenths'] as const;

/** Canonical figure string for any input (library id, case-insensitive, or a
 *  step pattern of `x`/`1` hits and `-`/`.`/`0`/`_` rests), or null when it
 *  is neither. Patterns equal to a library figure collapse to its id. */
export const parseFigure = (raw: string): string | null => {
  const s = raw.trim().toLowerCase();
  if (BY_ID.has(s)) return s;
  if (!PATTERN_LENGTHS.has(s.length)) return null;
  let pattern = '';
  for (const c of s) {
    if (c === 'x' || c === '1') pattern += 'x';
    else if (c === '-' || c === '.' || c === '0' || c === '_') pattern += '-';
    else return null;
  }
  return BY_PATTERN.get(pattern) ?? pattern;
};

/** Unknown / malformed figures fall back to `quarter`. */
export const normalizeFigure = (raw: unknown): string =>
  (typeof raw === 'string' && parseFigure(raw)) || 'quarter';

export const figurePattern = (figure: string): string => {
  const canonical = BY_ID.has(figure) ? figure : parseFigure(figure);
  if (!canonical) return 'x';
  return BY_ID.get(canonical)?.pattern ?? canonical;
};

export const figureHits = (figure: string): boolean[] =>
  Array.from(figurePattern(figure), (c) => c === 'x');

/** Encode a hit mask back to its canonical figure string. */
export const figureFromHits = (hits: boolean[]): string =>
  parseFigure(hits.map((h) => (h ? 'x' : '-')).join('')) ?? 'quarter';

export const isLibraryFigure = (figure: string): boolean => BY_ID.has(figure);

export const figureLabel = (figure: string): string =>
  BY_ID.get(figure)?.label ?? `Custom ${figurePattern(figure)}`;

// ---------------------------------------------------------------- grouping

export const DENOMINATORS = [2, 4, 8, 16] as const;
export type Denominator = (typeof DENOMINATORS)[number];

/** x/8 and x/16 meters are counted in groups (6/8 = 3+3, 7/8 = 2+2+3). */
export const isGroupedMeter = (denominator: number): boolean =>
  denominator === 8 || denominator === 16;

export const GROUP_MIN = 1;
export const GROUP_MAX = 4;

export const defaultGrouping = (numerator: number, denominator: number): number[] => {
  const n = Math.max(1, Math.round(numerator));
  if (!isGroupedMeter(denominator)) return Array<number>(n).fill(1);
  if (n <= 3) return [n];
  if (n === 7) return [2, 2, 3];
  const threes = Math.floor(n / 3);
  const rem = n % 3;
  if (rem === 0) return Array<number>(threes).fill(3);
  if (rem === 2) return [...Array<number>(threes).fill(3), 2];
  return [...Array<number>(threes - 1).fill(3), 2, 2];
};

export const isValidGrouping = (grouping: unknown, numerator: number): grouping is number[] =>
  Array.isArray(grouping) &&
  grouping.length > 0 &&
  grouping.every((g) => Number.isInteger(g) && g >= GROUP_MIN && g <= GROUP_MAX) &&
  grouping.reduce((a: number, b: number) => a + b, 0) === numerator;

const sameGrouping = (a: readonly number[], b: readonly number[]) =>
  a.length === b.length && a.every((v, i) => v === b[i]);

const MAX_GROUPING_OPTIONS = 8;

/** Groupings offered in the setup sheet for a grouped meter: the default
 *  first, then every other split into 2s and 3s (fewest groups first),
 *  capped. Empty for simple meters. */
export const groupingOptions = (numerator: number, denominator: number): number[][] => {
  if (!isGroupedMeter(denominator)) return [];
  const def = defaultGrouping(numerator, denominator);
  const all: number[][] = [];
  const walk = (left: number, acc: number[]) => {
    if (all.length > 256) return;
    if (left === 0) {
      all.push(acc);
      return;
    }
    for (const part of [3, 2]) if (part <= left) walk(left - part, [...acc, part]);
  };
  walk(numerator, []);
  const rest = all
    .filter((g) => !sameGrouping(g, def))
    .sort((a, b) => a.length - b.length);
  return [def, ...rest].slice(0, MAX_GROUPING_OPTIONS);
};

export const formatGrouping = (grouping: readonly number[]): string => grouping.join('+');

/** `2+2+3` / `2,2,3` / `223` → [2,2,3]; null when malformed. */
export const parseGrouping = (raw: string): number[] | null => {
  const s = raw.trim();
  const parts = /[+,\s]/.test(s) ? s.split(/[+,\s]+/).filter(Boolean) : s.split('');
  const out = parts.map(Number);
  return out.length && out.every((n) => Number.isInteger(n) && n >= GROUP_MIN && n <= GROUP_MAX)
    ? out
    : null;
};

/** Default figure for a card spanning `size` denominator notes: one hit per note. */
export const defaultFigure = (size: number): string =>
  ({ 1: 'quarter', 2: 'eighths', 3: 'triplet', 4: 'sixteenths' } as Record<number, string>)[size] ??
  'quarter';

// ---------------------------------------------------------------- bar shape

export type BarSpec = {
  numerator: number;
  denominator: number;
  grouping: number[];
  beats: Beat[];
};

export const NUMERATOR_MIN = 1;
export const NUMERATOR_MAX = 16;

const isLevel = (v: unknown): v is BeatLevel => v === 'accent' || v === 'normal' || v === 'mute';

/** Re-fit `beats` onto `next` grouping. Kept cards keep their level/figure,
 *  except a card still on the default figure of its old size, which follows
 *  its new size (a 2-card turning into a 3-card goes eighths → triplet). New
 *  cards copy a figure every old card shared (same size), else the default. */
export const reshapeBeats = (
  beats: readonly Beat[],
  prevGrouping: readonly number[],
  next: readonly number[],
): Beat[] => {
  const shared =
    beats.length > 0 && beats.every((b) => b.figure === beats[0].figure) ? beats[0].figure : null;
  return next.map((size, i) => {
    const prev = beats[i];
    if (prev) {
      const oldSize = prevGrouping[i] ?? size;
      const figure = oldSize !== size && prev.figure === defaultFigure(oldSize) ? defaultFigure(size) : prev.figure;
      return { level: prev.level, figure };
    }
    const sameSizes = prevGrouping.length > 0 && prevGrouping.every((g) => g === size);
    return {
      level: i === 0 ? 'accent' : 'normal',
      figure: shared && sameSizes ? shared : defaultFigure(size),
    };
  });
};

const clampInt = (v: unknown, lo: number, hi: number, fallback: number) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, Math.round(v))) : fallback;

/** Legacy (pre-figure) bar: `subdivision` 1..4 + `beat_accents` per counted
 *  beat. Grouped meters fold the old per-eighth accents onto group starts and
 *  scale the subdivision across the group where a step count exists. */
const migrateLegacyBeats = (
  grouping: readonly number[],
  subdivision: unknown,
  accents: unknown,
): Beat[] => {
  const sub = clampInt(subdivision, 1, 4, 1);
  const acc = Array.isArray(accents) ? accents : [];
  let start = 0;
  return grouping.map((size, i) => {
    const steps = size * sub;
    const figure = PATTERN_LENGTHS.has(steps) ? figureFromHits(Array<boolean>(steps).fill(true)) : defaultFigure(size);
    const accent = acc.length ? acc[start] === true : i === 0;
    start += size;
    return { level: accent ? 'accent' : 'normal', figure };
  });
};

/** Coerce any persisted / remote bar (current or legacy shape) into a valid
 *  `BarSpec`. Never throws; unknown fields are ignored, unknown figures →
 *  `quarter`, an invalid grouping → the meter's default. */
export const normalizeBar = (raw: Partial<Record<string, unknown>>): BarSpec => {
  const numerator = clampInt(raw.numerator, NUMERATOR_MIN, NUMERATOR_MAX, 4);
  const denominator = (DENOMINATORS as readonly number[]).includes(raw.denominator as number)
    ? (raw.denominator as number)
    : 4;
  const grouping =
    isGroupedMeter(denominator) && isValidGrouping(raw.grouping, numerator)
      ? [...raw.grouping]
      : defaultGrouping(numerator, denominator);
  let beats: Beat[];
  if (Array.isArray(raw.beats) && raw.beats.length > 0) {
    const parsed = raw.beats.map((b: unknown) => {
      const o = (b && typeof b === 'object' ? b : {}) as { level?: unknown; figure?: unknown };
      return { level: isLevel(o.level) ? o.level : 'normal', figure: normalizeFigure(o.figure) } as Beat;
    });
    beats = parsed.length === grouping.length ? parsed : reshapeBeats(parsed, grouping, grouping);
  } else {
    beats = migrateLegacyBeats(grouping, raw.subdivision, raw.beat_accents);
  }
  return { numerator, denominator, grouping, beats };
};

/** Apply a partial bar edit to `prev`: a new numerator/denominator resets the
 *  grouping to the meter default (unless one is given) and re-fits beats. */
export const patchBar = (prev: BarSpec, p: Partial<BarSpec>): BarSpec => {
  const numerator = p.numerator ?? prev.numerator;
  const denominator = p.denominator ?? prev.denominator;
  const meterChanged = numerator !== prev.numerator || denominator !== prev.denominator;
  let grouping: number[];
  if (p.grouping && isGroupedMeter(denominator) && isValidGrouping(p.grouping, numerator)) grouping = [...p.grouping];
  else if (meterChanged || (p.grouping && !isGroupedMeter(denominator))) grouping = defaultGrouping(numerator, denominator);
  else grouping = prev.grouping;
  // Switching between simple and grouped meters changes what a card spans
  // (one note → a group), so cards restart from their size's default figure.
  const source =
    isGroupedMeter(denominator) !== isGroupedMeter(prev.denominator)
      ? prev.beats.map((b, i) => ({ level: b.level, figure: defaultFigure(prev.grouping[i] ?? 1) }))
      : prev.beats;
  const beats =
    p.beats && p.beats.length === grouping.length
      ? p.beats.map((b) => ({ level: b.level, figure: normalizeFigure(b.figure) }))
      : reshapeBeats(p.beats ?? source, prev.grouping, grouping);
  return { numerator, denominator, grouping, beats };
};

/** Shared figure when every card uses the same one, else null ("Mixed"). */
export const commonFigure = (beats: readonly Beat[]): string | null =>
  beats.length > 0 && beats.every((b) => b.figure === beats[0].figure) ? beats[0].figure : null;

/** Next level on a card tap: normal → accent → mute → normal. A plain beat
 *  still becomes accented in one tap, as with the old accent dots. */
export const nextLevel = (level: BeatLevel): BeatLevel =>
  level === 'normal' ? 'accent' : level === 'accent' ? 'mute' : 'normal';

/** `levels=` / `accents=` alphabet: accent `1 x > a`, normal `0 . - n o`, mute `m _`. */
export const levelChar = (level: BeatLevel): string =>
  level === 'accent' ? 'x' : level === 'mute' ? 'm' : '.';

// ---------------------------------------------------------------- timing

/** What BPM counts: the written denominator note, or (all-3 groupings only)
 *  the dotted group note. */
export type BpmUnit = 'denominator' | 'group';

type UnitBar = { denominator: number; grouping: readonly number[]; bpm_unit?: BpmUnit; numerator?: number };

/** True when this meter can count dotted groups (6/8, 9/8, 12/8, 6/16 …). */
export const canCountGroups = (bar: Pick<UnitBar, 'denominator' | 'grouping'>): boolean =>
  isGroupedMeter(bar.denominator) && bar.grouping.length > 0 && bar.grouping.every((g) => g === 3);

/** Denominator notes per counted BPM beat: 3 when counting dotted groups. */
export const notesPerBeat = (bar: UnitBar): number =>
  canCountGroups(bar) && (bar.bpm_unit ?? 'group') === 'group' ? 3 : 1;

export const BPM_FLOOR = 40;

/** Allowed BPM for a meter + unit: 40–240 for counted beats, raised to
 *  40–480 (x/8) and 40–960 (x/16) when BPM counts the short note. */
export const bpmRange = (bar: UnitBar): { min: number; max: number } => {
  if (notesPerBeat(bar) > 1 || !isGroupedMeter(bar.denominator)) return { min: BPM_FLOOR, max: 240 };
  return { min: BPM_FLOOR, max: bar.denominator === 16 ? 960 : 480 };
};

export const clampBpmFor = (bar: UnitBar, bpm: number): number => {
  const { min, max } = bpmRange(bar);
  return Math.max(min, Math.min(max, Math.round(bpm)));
};

/** Seconds per denominator note at `bpm` (BPM in the bar's unit). */
export const unitSec = (bpm: number, perBeat = 1): number => 60 / bpm / perBeat;

/** BPM of the denominator note — what the count-in / session tempo use. */
export const noteBpm = (bar: UnitBar & { bpm: number }): number => bar.bpm * notesPerBeat(bar);

/** Exact bar length — used by the engine, the session tempo and count-in. */
export const barDurationSec = (bar: Partial<UnitBar> & { bpm: number; numerator: number }): number =>
  bar.numerator *
  unitSec(bar.bpm, bar.denominator && bar.grouping ? notesPerBeat(bar as UnitBar) : 1);

/** Switch the BPM unit keeping the audible tempo (♩.=120 ⇄ ♪=360). */
export const convertBpmUnit = (bar: UnitBar & { bpm: number }, next: BpmUnit): number => {
  const from = notesPerBeat(bar);
  const to = notesPerBeat({ ...bar, bpm_unit: next });
  return clampBpmFor({ ...bar, bpm_unit: next }, (bar.bpm * from) / to);
};

export type BarEventKind = 'accent' | 'normal' | 'ghost' | 'rest';

/** One grid step of the bar. `offset` is in denominator notes from the
 *  downbeat; rests are kept so the playhead can light every cell. */
export type BarEvent = {
  offset: number;
  beat: number;
  step: number;
  kind: BarEventKind;
};

export type BarEvents = { events: BarEvent[]; units: number };

/** Flatten a bar into its step events. First hit of a card plays at the
 *  card's level (accent / normal), later hits are `ghost` (reduced level);
 *  a muted card is all rests but still occupies its time. */
export const buildBarEvents = (bar: Pick<BarSpec, 'grouping' | 'beats'>): BarEvents => {
  const events: BarEvent[] = [];
  let offset = 0;
  bar.grouping.forEach((size, beat) => {
    const card = bar.beats[beat] ?? { level: 'normal', figure: 'quarter' };
    const hits = figureHits(card.figure);
    const stepUnits = size / hits.length;
    let first = true;
    hits.forEach((hit, step) => {
      let kind: BarEventKind = 'rest';
      if (hit && card.level !== 'mute') {
        kind = first ? (card.level === 'accent' ? 'accent' : 'normal') : 'ghost';
        first = false;
      }
      events.push({ offset: offset + step * stepUnits, beat, step, kind });
    });
    offset += size;
  });
  return { events, units: offset };
};

const NOTE_GLYPHS: Record<number, string> = { 2: '𝅗𝅥', 4: '♩', 8: '♪', 16: '𝅘𝅥𝅯' };

/** The note BPM counts, as a glyph: `♩.` / `♪.` when counting dotted groups. */
export const tempoUnitGlyph = (bar: UnitBar): string => {
  if (notesPerBeat(bar) === 3) return bar.denominator === 16 ? '♪.' : '♩.';
  return NOTE_GLYPHS[bar.denominator] ?? '♩';
};

/** Card summary line, e.g. `6/8 · ♩. = 120` or `7/8 (2+2+3) · ♪ = 180`. */
export const barSummary = (bar: Pick<BarSpec, 'numerator' | 'denominator' | 'grouping'> & { bpm_unit?: BpmUnit }, bpm: number): string => {
  let s = `${bar.numerator}/${bar.denominator}`;
  if (isGroupedMeter(bar.denominator) && bar.grouping.length > 1 && !canCountGroups(bar)) {
    s += ` (${formatGrouping(bar.grouping)})`;
  }
  if (bar.denominator !== 4 || notesPerBeat(bar) > 1) s += ` · ${tempoUnitGlyph(bar)} = ${bpm}`;
  return s;
};

/** BPM after a meter / unit change. Within one denominator a unit switch
 *  keeps the audible note rate (6/8 ♩. = 120 ⇄ ♪ = 360, 7/8 ♪ = 360 → 6/8
 *  ♩. = 120); across denominators the number is kept. Always clamped to the
 *  new meter's range. */
export const retempo = (prev: UnitBar & { bpm: number }, next: UnitBar & { bpm: number }): number => {
  let bpm = next.bpm;
  if (prev.denominator === next.denominator) {
    const a = notesPerBeat(prev);
    const b = notesPerBeat(next);
    if (a !== b) bpm = (next.bpm * a) / b;
  }
  return clampBpmFor(next, bpm);
};
