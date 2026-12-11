/* Key panel: the selected key's scale notes, relative/parallel switches, mode + seventh-chord controls, and the seven
 * diatonic chord chips that feed the progression builder.
 *
 * Mode is a *view* setting: the chip grid always shows the selected key's
 * diatonic chords (major or natural minor — matching `diatonicChords`,
 * `romanNumeral` and the preset/transpose helpers, which are all
 * major/minor-based). The mode select only drives the circle's diatonic arc
 * (CircleSvg) and the fretboard scale view. Keeping harmony major/minor-only
 * avoids inventing modal roman-numeral spellings theory.ts doesn't support. */

import { Button } from '../../../shared/ui/Button';
import { Card } from '../../../shared/ui/Card';
import { Checkbox } from '../../../shared/ui/Checkbox';
import { Select, type SelectOption } from '../../../shared/ui/Select';
import { addChord } from '../lib/actions';
import { keyLong, pretty } from '../lib/format';
import {
  MODES,
  chordName,
  diatonicChords,
  parallelOf,
  relativeOf,
  romanNumeral,
  scaleOf,
  slotOfKey,
  type Key,
} from '../lib/theory';
import { setState, useStore, type ModeId } from '../store';

/** Switching keys also rotates the wheel, like a sector click would. */
const switchKey = (key: Key): void => setState({ key, rotation: slotOfKey(key) });

const MODE_OPTIONS: SelectOption<ModeId>[] = MODES.map((m) => ({ value: m.id, label: m.label }));

/** Key card: the selected key's scale, relative/parallel switches, mode +
 * seventh-chord controls, and the seven diatonic chord chips that feed the
 * progression builder. The key name itself is the circle card's hero. */
export const KeyPanel = () => {
  const key = useStore((s) => s.key);
  const mode = useStore((s) => s.mode);
  const seventh = useStore((s) => s.seventh);

  const chords = diatonicChords(key, seventh);

  return (
    <Card
      rounded="card"
      padding="lg"
      className="flex min-h-0 min-w-0 flex-col"
      ariaLabel="Key details"
      heading="Chords in key"
      subheading={scaleOf(key)
        .map((n) => pretty(n.label))
        .join('  ')}
      headerAction={
        <>
          <Button
            size="sm"
            variant="soft"
            title={`Switch to the relative key — ${keyLong(relativeOf(key))}`}
            onClick={() => switchKey(relativeOf(key))}
          >
            Relative
          </Button>
          <Button
            size="sm"
            variant="soft"
            title={`Switch to the parallel key — ${keyLong(parallelOf(key))}`}
            onClick={() => switchKey(parallelOf(key))}
          >
            Parallel
          </Button>
        </>
      }
    >
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto">
        <div className="flex shrink-0 items-center gap-2">
          <span className="text-meta t-tertiary">Mode</span>
          <Select
            size="sm"
            label="Mode"
            value={mode}
            onChange={(next) => setState({ mode: next })}
            options={MODE_OPTIONS}
          />
          <span className="ml-auto" />
          <Checkbox
            size="sm"
            checked={seventh}
            onChange={(next) => setState({ seventh: next })}
            label="7th chords"
          />
        </div>

        {/* Seven diatonic chords, 4 + 3. Click appends to the progression
            (with a quiet audition); hover drives the fretboard chord
            highlight. */}
        <div className="grid shrink-0 grid-cols-4 gap-2" role="group" aria-label="Diatonic chords">
          {chords.map((chord) => (
            <button
              key={chord.root}
              type="button"
              className="circle-chip ring-focus"
              onClick={() => addChord(chord)}
              onMouseEnter={() => setState({ hoveredChord: chord })}
              onMouseLeave={() => setState({ hoveredChord: null })}
              onFocus={() => setState({ hoveredChord: chord })}
              onBlur={() => setState({ hoveredChord: null })}
            >
              <span className="text-meta t-tertiary">{pretty(romanNumeral(chord, key))}</span>
              <span className="text-body font-medium t-primary truncate max-w-full">
                {pretty(chordName(chord))}
              </span>
            </button>
          ))}
        </div>
      </div>
    </Card>
  );
};
