/** Inline-SVG rhythm glyph for any beat figure — engraved from the figure's
 *  step / hit data, not hand-drawn per figure: note heads, stems, beams with
 *  partial stubs, flags, dots, rests and a tuplet number. Every shape uses
 *  `currentColor`, so it inherits the host's text colour (and active /
 *  hover accent states). Sized by height; width follows the note count. */
import { memo } from 'react';
import { figureHits } from '../rhythm';

const EPS = 1e-6;
const log2 = (v: number) => Math.log(v) / Math.LN2;
/** `1/2^k` → k (whole = 0, quarter = 2, eighth = 3 …); null otherwise. */
const plainPower = (dur: number): number | null => {
  const k = -log2(dur);
  return Math.abs(k - Math.round(k)) < EPS ? Math.round(k) : null;
};

type Value = { power: number; dotted: boolean };

/** Plain or single-dotted note value for a duration (in whole notes). */
const noteValue = (dur: number): Value | null => {
  const plain = plainPower(dur);
  if (plain !== null) return { power: plain, dotted: false };
  const dotted = plainPower((dur * 2) / 3);
  return dotted !== null ? { power: dotted, dotted: true } : null;
};

export type GlyphToken = { rest: boolean } & Value;

export type GlyphLayout = { tokens: GlyphToken[]; tuplet: number | null };

/** Engrave a figure into note / rest tokens. Leading empty steps become a
 *  rest; every hit holds through the empty steps after it (the onset is all
 *  a click has), splitting into note + rests when the held length has no
 *  plain/dotted value. Steps that divide the card unevenly get a tuplet
 *  number (3 in the time of 2, 6 in the time of 4). */
export const layoutFigure = (figure: string, groupSize = 1, denominator = 4): GlyphLayout => {
  const hits = figureHits(figure);
  const steps = hits.length;
  let stepDur = groupSize / (steps * denominator);
  let tuplet: number | null = null;
  if (!noteValue(stepDur)) {
    const base = 2 ** Math.floor(log2(steps - EPS));
    stepDur = (stepDur * steps) / base;
    tuplet = steps;
  }
  const stepValue = noteValue(stepDur) ?? { power: Math.max(0, Math.round(-log2(stepDur))), dotted: false };
  const tokens: GlyphToken[] = [];
  const push = (rest: boolean, len: number) => {
    const v = noteValue(stepDur * len);
    if (v) {
      tokens.push({ rest, ...v });
      return;
    }
    tokens.push({ rest, ...stepValue });
    for (let i = 1; i < len; i++) tokens.push({ rest: true, ...stepValue });
  };
  const first = hits.indexOf(true);
  if (first === -1) {
    push(true, steps);
    return { tokens, tuplet };
  }
  if (first > 0) push(true, first);
  for (let i = first; i < steps; ) {
    let j = i + 1;
    while (j < steps && !hits[j]) j++;
    push(false, j - i);
    i = j;
  }
  return { tokens, tuplet };
};

// ---------------------------------------------------------------- drawing

const H = 24;
const HEAD_Y = 18;
const HEAD_RX = 3;
const HEAD_RY = 2.25;
const STEM_DX = 2.55;
const STEM_TOP = 6.5;
const BEAM_H = 2;
const BEAM_GAP = 3;
const PAD = 2;
const NOTE_W = 8;
const DOT_W = 2.6;

const beamsOf = (t: GlyphToken) => Math.min(3, Math.max(0, t.power - 2));

const RestShape = ({ x, power }: { x: number; power: number }) => {
  const cx = x + 3;
  if (power <= 0) return <rect x={cx - 3} y={9} width={6} height={2.4} fill="currentColor" />;
  if (power === 1) return <rect x={cx - 3} y={11.4} width={6} height={2.4} fill="currentColor" />;
  if (power === 2) {
    // Quarter rest — the classic zig-zag.
    return (
      <path
        d={`M${cx - 1} 7 L${cx + 2} 10.6 L${cx - 0.6} 13.4 L${cx + 2.2} 17 C${cx - 1.4} 15.6 ${cx - 2} 18.6 ${cx} 20.2`}
        fill="none"
        stroke="currentColor"
        strokeWidth={1.4}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    );
  }
  // 8th / 16th / 32nd rest: a slanted stem with one hook per flag.
  const hooks = Math.min(3, power - 2);
  const top = 9;
  return (
    <g fill="currentColor" stroke="currentColor" strokeLinecap="round">
      <line x1={cx + 2} y1={top} x2={cx - 0.6} y2={19} strokeWidth={1.2} />
      {Array.from({ length: hooks }, (_, i) => {
        const y = top + i * 3.4;
        const sx = cx + 2 - i * 0.85;
        return (
          <g key={i}>
            <circle cx={sx - 3.2} cy={y + 0.4} r={1.15} stroke="none" />
            <path d={`M${sx - 3.2} ${y + 1.4} Q${sx - 1} ${y + 2} ${sx} ${y}`} fill="none" strokeWidth={1.1} />
          </g>
        );
      })}
    </g>
  );
};

type Props = {
  figure: string;
  /** Card length in denominator notes (3 for a 6/8 group). */
  groupSize?: number;
  denominator?: number;
  /** Rendered height in px; width follows the figure. */
  size?: number;
  className?: string;
};

export const NoteGlyph = memo(({ figure, groupSize = 1, denominator = 4, size = 22, className }: Props) => {
  const { tokens, tuplet } = layoutFigure(figure, groupSize, denominator);
  // x of every token's head (or rest box).
  const xs: number[] = [];
  let x = PAD;
  for (const t of tokens) {
    xs.push(x);
    x += NOTE_W + (t.dotted ? DOT_W : 0);
  }
  const width = Math.max(H * 0.75, x + PAD - 1);
  const headX = (i: number) => xs[i] + HEAD_RX;
  const stemX = (i: number) => headX(i) + STEM_DX;

  // Runs of consecutive beamable notes (eighths and shorter) share beams;
  // a run of one gets flags instead.
  const runs: number[][] = [];
  let cur: number[] = [];
  tokens.forEach((t, i) => {
    if (!t.rest && beamsOf(t) > 0) cur.push(i);
    else {
      if (cur.length) runs.push(cur);
      cur = [];
    }
  });
  if (cur.length) runs.push(cur);
  const flagged = new Set(runs.filter((r) => r.length === 1).map((r) => r[0]));

  const beams: { x1: number; x2: number; level: number }[] = [];
  for (const run of runs) {
    if (run.length < 2) continue;
    const maxLevel = Math.max(...run.map((i) => beamsOf(tokens[i])));
    for (let level = 0; level < maxLevel; level++) {
      let k = 0;
      while (k < run.length) {
        if (beamsOf(tokens[run[k]]) <= level) {
          k++;
          continue;
        }
        let end = k;
        while (end + 1 < run.length && beamsOf(tokens[run[end + 1]]) > level) end++;
        if (end > k) {
          beams.push({ x1: stemX(run[k]) - 0.6, x2: stemX(run[end]) + 0.6, level });
        } else {
          // Lone deeper note inside a beamed run → partial beam (stub),
          // pointing into the run.
          const sx = stemX(run[k]);
          const left = k === run.length - 1;
          beams.push({ x1: left ? sx - 3.6 : sx - 0.6, x2: left ? sx + 0.6 : sx + 3.6, level });
        }
        k = end + 1;
      }
    }
  }

  return (
    <svg
      width={(size * width) / H}
      height={size}
      viewBox={`0 0 ${width} ${H}`}
      aria-hidden="true"
      className={className}
      style={{ display: 'block', maxWidth: '100%', height: 'auto' }}
    >
      {tuplet !== null && (
        <text
          x={width / 2}
          y={4.6}
          textAnchor="middle"
          fontSize={5.6}
          fontWeight={700}
          fill="currentColor"
        >
          {tuplet}
        </text>
      )}
      {tokens.map((t, i) => {
        if (t.rest) {
          return (
            <g key={i}>
              <RestShape x={xs[i]} power={t.power} />
              {t.dotted && <circle cx={xs[i] + 7.6} cy={12} r={0.95} fill="currentColor" />}
            </g>
          );
        }
        const hx = headX(i);
        const hollow = t.power <= 1;
        return (
          <g key={i}>
            <ellipse
              cx={hx}
              cy={HEAD_Y}
              rx={hollow ? HEAD_RX - 0.4 : HEAD_RX}
              ry={hollow ? HEAD_RY - 0.4 : HEAD_RY}
              transform={`rotate(-24 ${hx} ${HEAD_Y})`}
              fill={hollow ? 'none' : 'currentColor'}
              stroke={hollow ? 'currentColor' : 'none'}
              strokeWidth={hollow ? 1.1 : 0}
            />
            {t.power >= 1 && (
              <line
                x1={stemX(i)}
                y1={HEAD_Y - 0.8}
                x2={stemX(i)}
                y2={STEM_TOP}
                stroke="currentColor"
                strokeWidth={1.25}
                strokeLinecap="round"
              />
            )}
            {t.dotted && <circle cx={hx + HEAD_RX + 2.2} cy={HEAD_Y - 0.6} r={0.95} fill="currentColor" />}
            {flagged.has(i) &&
              Array.from({ length: beamsOf(t) }, (_, f) => (
                <path
                  key={f}
                  d={`M${stemX(i)} ${STEM_TOP + f * BEAM_GAP} q3.6 2.2 2.6 6.4`}
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={1.2}
                  strokeLinecap="round"
                />
              ))}
          </g>
        );
      })}
      {beams.map((b, i) => (
        <rect
          key={`b${i}`}
          x={b.x1}
          y={STEM_TOP + b.level * BEAM_GAP}
          width={b.x2 - b.x1}
          height={BEAM_H}
          rx={0.6}
          fill="currentColor"
        />
      ))}
    </svg>
  );
});
NoteGlyph.displayName = 'NoteGlyph';
