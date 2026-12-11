import type { BlockKey } from '../store/types';

/* Flat monochrome glyph per effect-block type — one stroke icon per slot
 * (gate, comp, drive, amp, cab, EQ, mod, delay, reverb, NAM). Replaces the
 * old per-model stompbox illustrations: colour comes from `currentColor`, so
 * the caller decides accent (on) vs muted (off). */

const PATHS: Record<BlockKey, string> = {
  // noise gate: signal that drops to a flat line
  nr: 'M3 12h3l2-5 2 10 2-7 1.5 2H21',
  // pre (comp / boost / wah): squeeze arrows towards a centre line
  pre: 'M4 12h16M8 5l4 4 4-4M8 19l4-4 4 4',
  // drive: clipped (squared-off) wave
  dst: 'M3 14l3-6h4l2 8h4l2-8h3',
  // NAM / SnapTone: capture cube
  ns: 'M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3zM4 7.5l8 4.5 8-4.5M12 12v9',
  // amp head: cabinet outline with a control row
  amp: 'M3 7h18v11H3zM3 11h18M7 9h.01M11 9h.01M15 9h.01',
  // cabinet: box with a speaker cone
  cab: 'M5 3h14v18H5zM12 9a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 6h.01',
  // EQ: three faders
  eq: 'M6 4v16M12 4v16M18 4v16M4 14h4M10 8h4M16 12h4',
  // modulation: sine wave
  mod: 'M3 12c2.5-6 5.5-6 7.5 0s5 6 7.5 0c.7-1.6 1.6-2.7 3-3',
  // delay: decaying repeats
  dly: 'M4 6v12M9.5 8v8M14.5 10v4M19 11v2',
  // reverb: widening arcs
  rvb: 'M9 8.5a5 5 0 0 1 0 7M12.5 5.5a9 9 0 0 1 0 13M16 3a12.5 12.5 0 0 1 0 18',
};

/** Human-readable role of each slot — the caption under the slot code. */
export const BLOCK_ROLE: Record<BlockKey, string> = {
  nr: 'Noise gate',
  pre: 'Pre effect',
  dst: 'Drive',
  ns: 'NAM capture',
  amp: 'Amp',
  cab: 'Cabinet',
  eq: 'Equalizer',
  mod: 'Modulation',
  dly: 'Delay',
  rvb: 'Reverb',
};

export const BlockGlyph =({ blockKey, size = 24 }: { blockKey: BlockKey; size?: number }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={1.8}
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d={PATHS[blockKey]} />
    {blockKey === 'rvb' && <circle cx="6" cy="12" r="1.4" fill="currentColor" stroke="none" />}
  </svg>
);
