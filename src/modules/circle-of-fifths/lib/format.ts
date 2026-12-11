/* Display formatting shared across the circle-of-fifths components. */

import { keySignature, spellPitch, type Key } from './theory';

/** ASCII accidentals → typographic glyphs for display ('F#' → 'F♯',
 * 'Bb' → 'B♭', 'bVII' → '♭VII'). Display-only — theory keeps ASCII. */
export const pretty = (label: string): string => label.replace(/#/g, '♯').replace(/b/g, '♭');

/** Full key name: "C major", "F♯ minor". */
export const keyLong = (key: Key): string =>
  `${pretty(spellPitch(key.tonic, key))} ${key.minor ? 'minor' : 'major'}`;

/** One line for the signature: "3♯: F♯ C♯ G♯", "2♭: B♭ E♭", or the C-major
 * empty case spelled out. */
export const signatureText = (key: Key): string => {
  const sig = keySignature(key);
  if (sig.sharps > 0) return `${sig.sharps}♯: ${sig.notes.map(pretty).join(' ')}`;
  if (sig.flats > 0) return `${sig.flats}♭: ${sig.notes.map(pretty).join(' ')}`;
  return 'No sharps or flats';
};
