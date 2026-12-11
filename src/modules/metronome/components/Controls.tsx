import { Button } from '../../../shared/ui/Button';
import { SegmentedControl, type SegmentOption } from '../../../shared/ui/SegmentedControl';
import { Select } from '../../../shared/ui/Select';
import {
  DENOMINATORS,
  NUMERATOR_MAX,
  NUMERATOR_MIN,
  SOUND_PRESETS,
  SUBDIVISIONS,
  TIME_SIGNATURES,
  type MetronomeState,
  type SoundId,
} from '../metronome.constants';
import { type Beat, canCountGroups, commonFigure, formatGrouping, groupingOptions, tempoUnitGlyph } from '../rhythm';
import { NoteGlyph } from './NoteGlyph';
import { SetupRow } from './SetupRow';
import { Stepper } from './Stepper';

interface ControlsProps {
  state: MetronomeState;
  onPatch: (patch: Partial<MetronomeState>) => void;
}

const denominatorOptions: SegmentOption[] = DENOMINATORS.map((d) => ({
  value: String(d),
  label: String(d),
  title: String(d),
}));

const subdivisionOptions: SegmentOption[] = SUBDIVISIONS.map((s) => ({
  value: s.figure,
  label: <NoteGlyph figure={s.figure} size={18} />,
  title: s.title,
}));

const soundOptions: SegmentOption[] = SOUND_PRESETS.map((p) => ({
  value: p.id,
  label: p.label,
  title: p.label,
}));

type SubdivisionPickerProps = {
  beats: readonly Beat[];
  /** Apply one figure to every beat card. */
  onApplyFigure: (figure: string) => void;
};

/** Subdivision pills — "apply to all beats" shortcuts surfaced on the card.
 *  Shows the shared figure when every card uses one of the four, otherwise
 *  nothing is selected (mixed bar). */
export const SubdivisionPicker = ({ beats, onApplyFigure }: SubdivisionPickerProps) => (
  <SegmentedControl
    ariaLabel="Subdivision (all beats)"
    size="sm"
    value={commonFigure(beats) ?? ''}
    onChange={onApplyFigure}
    options={subdivisionOptions}
  />
);

/** Sound pills — one tile of Setup → Sound. */
export const SoundRow = ({ sound, onPatch }: { sound: SoundId; onPatch: ControlsProps['onPatch'] }) => (
  <SetupRow label="Sound">
    <SegmentedControl
      ariaLabel="Sound"
      size="sm"
      value={sound}
      onChange={(v) => onPatch({ sound: v as SoundId })}
      options={soundOptions}
    />
  </SetupRow>
);

/** Signature · Grouping · Tempo unit — Setup → Meter. Returns a fragment so
 *  the rows stack under the sheet's panel. */
export const Controls = ({ state, onPatch }: ControlsProps) => {
  const groupings = groupingOptions(state.numerator, state.denominator);
  const currentGrouping = formatGrouping(state.grouping);
  const groupingChoices = groupings.map((g) => formatGrouping(g));
  if (groupings.length > 0 && !groupingChoices.includes(currentGrouping)) groupingChoices.push(currentGrouping);
  const setGrouping = (v: string) => onPatch({ grouping: v.split('+').map(Number) });
  const groupGlyph = tempoUnitGlyph({ ...state, bpm_unit: 'group' });
  const noteGlyph = tempoUnitGlyph({ ...state, bpm_unit: 'denominator' });

  return (
    <>
      <SetupRow label="Signature" align="start">
        <div className="metro-sig">
          <div className="metro-sig-free">
            <Stepper
              value={state.numerator}
              min={NUMERATOR_MIN}
              max={NUMERATOR_MAX}
              onChange={(v) => onPatch({ numerator: v })}
              decLabel="Decrease numerator"
              incLabel="Increase numerator"
              valueWidth={22}
            />
            <span className="text-body t-tertiary select-none" aria-hidden="true">
              /
            </span>
            <SegmentedControl
              ariaLabel="Denominator"
              size="sm"
              value={String(state.denominator)}
              onChange={(v) => onPatch({ denominator: Number(v) })}
              options={denominatorOptions}
            />
          </div>
          <div className="metro-sig-picks" role="group" aria-label="Common signatures">
            {TIME_SIGNATURES.map((sig) => {
              const on = sig.numerator === state.numerator && sig.denominator === state.denominator;
              const label = `${sig.numerator}/${sig.denominator}`;
              return (
                <Button
                  key={label}
                  size="xs"
                  variant={on ? 'soft' : 'ghost'}
                  tone={on ? 'accent' : 'neutral'}
                  aria-pressed={on}
                  onClick={() => onPatch({ numerator: sig.numerator, denominator: sig.denominator })}
                  className="tabular-nums"
                >
                  {label}
                </Button>
              );
            })}
          </div>
        </div>
      </SetupRow>

      {groupingChoices.length > 1 && (
        <SetupRow label="Grouping">
          {groupingChoices.length <= 4 ? (
            <SegmentedControl
              ariaLabel="Beat grouping"
              size="sm"
              value={currentGrouping}
              onChange={setGrouping}
              options={groupingChoices.map((g) => ({ value: g, label: g, title: g }))}
            />
          ) : (
            <Select
              label="Beat grouping"
              size="sm"
              placement="auto"
              value={currentGrouping}
              onChange={setGrouping}
              options={groupingChoices.map((g) => ({ value: g, label: g }))}
            />
          )}
        </SetupRow>
      )}

      {canCountGroups(state) && (
        <SetupRow label="Tempo">
          <SegmentedControl
            ariaLabel="BPM counts"
            size="sm"
            value={state.bpm_unit}
            onChange={(bpm_unit) => onPatch({ bpm_unit })}
            options={[
              { value: 'group', label: `${groupGlyph} beat`, title: `BPM counts the dotted beat (${groupGlyph})` },
              { value: 'denominator', label: `${noteGlyph} note`, title: `BPM counts every ${noteGlyph}` },
            ]}
          />
        </SetupRow>
      )}
    </>
  );
};
