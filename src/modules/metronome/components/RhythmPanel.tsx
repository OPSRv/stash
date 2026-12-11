import { SegmentedControl } from '../../../shared/ui/SegmentedControl';
import { Toggle } from '../../../shared/ui/Toggle';
import type { MetronomeState } from '../metronome.constants';
import { FIGURES, isGroupedMeter } from '../rhythm';
import {
  activeDeck,
  DECK_LEVELS,
  RHYTHM_EVERY,
  type RhythmClick,
  type RhythmTrainerConfig,
} from '../session';
import { NoteGlyph } from './NoteGlyph';
import { ToolField, ToolRow } from './ToolRow';

type Props = {
  state: MetronomeState;
  onPatch: (patch: Partial<MetronomeState>) => void;
};

export const rhythmLabel = (r: RhythmTrainerConfig) =>
  `Cards · ${r.level ? `level ${r.level}` : 'custom'} · ${r.every_bars} ${r.every_bars === 1 ? 'bar' : 'bars'}`;

const LEVEL_OPTIONS = [
  ...DECK_LEVELS.map((_, i) => ({ value: String(i + 1), label: String(i + 1), title: `Level ${i + 1}` })),
  { value: '0', label: 'Custom', title: 'Custom deck' },
];

const CLICK_OPTIONS: { value: RhythmClick; label: string; title: string }[] = [
  { value: 'full', label: 'Full', title: 'Click every note of the figure' },
  { value: 'beats', label: 'Beats', title: 'Click the beats only' },
  { value: 'downbeat', label: 'Downbeat', title: 'Click beat 1 only' },
];

/** Setup → Rhythm: flash-card trainer. Deals random figures from a deck onto
 *  the beat cards every few bars; your own figures come back when it's off. */
export const RhythmPanel = ({ state, onPatch }: Props) => {
  const r = state.rhythm;
  const deck = new Set(activeDeck(r));
  const set = (p: Partial<RhythmTrainerConfig>) => onPatch({ rhythm: { ...r, ...p } });

  /** Toggling a tile turns the deck into a custom one (never empty). */
  const toggleFigure = (id: string) => {
    const next = new Set(deck);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    if (!next.size) return;
    set({ level: 0, deck: FIGURES.map((f) => f.id).filter((f) => next.has(f)) });
  };

  return (
    <ToolRow
      label="Flash cards"
      enabled={r.enabled}
      onToggle={(enabled) => set({ enabled })}
      toggleLabel="Rhythm flash cards"
      hint={r.enabled ? rhythmLabel(r) : 'Read random rhythms off the cards'}
      testId="rhythm-row"
    >
      <ToolField caption="Deck">
        <SegmentedControl
          ariaLabel="Deck level"
          size="sm"
          value={String(r.level)}
          onChange={(v) => set({ level: Number(v) })}
          options={LEVEL_OPTIONS}
        />
      </ToolField>
      <div className="metro-deck" role="group" aria-label="Figures in the deck">
        {FIGURES.map((f) => {
          const on = deck.has(f.id);
          return (
            <button
              key={f.id}
              type="button"
              className="metro-figure-tile metro-deck-tile ring-focus"
              data-on={on || undefined}
              aria-pressed={on}
              aria-label={f.label}
              onClick={() => toggleFigure(f.id)}
              data-testid={`deck-${f.id}`}
            >
              <NoteGlyph figure={f.id} size={18} />
            </button>
          );
        })}
      </div>
      <ToolField caption="Change every">
        <SegmentedControl
          ariaLabel="Change every"
          size="sm"
          value={String(r.every_bars)}
          onChange={(v) => set({ every_bars: Number(v) })}
          options={RHYTHM_EVERY.map((n) => ({ value: String(n), label: `${n}`, title: `${n} ${n === 1 ? 'bar' : 'bars'}` }))}
        />
      </ToolField>
      <ToolField caption="Click">
        <SegmentedControl
          ariaLabel="Trainer click"
          size="sm"
          value={r.click}
          onChange={(click) => set({ click })}
          options={CLICK_OPTIONS}
        />
      </ToolField>
      <label className="metro-tool-switch">
        <Toggle checked={r.call_response} onChange={(call_response) => set({ call_response })} label="Call and response" />
        <span className="text-meta t-secondary">Call &amp; response — listen, then play it back over the pulse</span>
      </label>
      {isGroupedMeter(state.denominator) && (
        <p className="metro-tool-note text-meta t-tertiary">
          Groups of 3 use figures that split into 3 or 6 (triplets read as eighths / sixteenths); groups of 2 use
          plain binary figures.
        </p>
      )}
    </ToolRow>
  );
};
