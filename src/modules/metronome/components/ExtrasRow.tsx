import { Button } from '../../../shared/ui/Button';
import { IconButton } from '../../../shared/ui/IconButton';
import { SetupRow } from './SetupRow';
import type { MetronomeState, Preset } from '../metronome.constants';
import { barSummary, commonFigure, figureLabel, notesPerBeat, tempoUnitGlyph } from '../rhythm';

type Props = {
  state: MetronomeState;
  onPatch: (patch: Partial<MetronomeState>) => void;
};

const newPresetId = () => `p_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;

const defaultPresetName = (s: MetronomeState): string => {
  const shared = commonFigure(s.beats);
  const rhythm = shared === null ? ' · mixed' : shared === 'quarter' ? '' : ` · ${figureLabel(shared).toLowerCase()}`;
  const unit = notesPerBeat(s) > 1 ? tempoUnitGlyph(s) : '';
  const extras = `${s.timer.enabled ? ' · timer' : ''}${s.practice.ramp.enabled ? ' · speed trainer' : ''}`;
  return `${unit ? `${unit}=` : ''}${s.bpm} · ${barSummary(s, s.bpm).split(' · ')[0]}${rhythm}${extras}`;
};

/** Setup → Presets: save the bar + tempo + sound, and the timer / practice
 *  setup when either is on (a preset without them leaves yours alone). */
export const ExtrasRow = ({ state, onPatch }: Props) => {
  const { presets } = state;

  const applyPreset = (p: Preset) => {
    onPatch({
      bpm: p.bpm,
      bpm_unit: p.bpm_unit,
      numerator: p.numerator,
      denominator: p.denominator,
      grouping: [...p.grouping],
      beats: p.beats.map((b) => ({ ...b })),
      sound: p.sound,
      ...(p.timer ? { timer: { ...p.timer } } : {}),
      ...(p.practice ? { practice: structuredClone(p.practice) } : {}),
    });
  };

  const practiceOn = (s: MetronomeState) =>
    s.practice.ramp.enabled || s.practice.gap.enabled || s.practice.random_mute.enabled;

  const saveCurrent = () => {
    const preset: Preset = {
      id: newPresetId(),
      name: defaultPresetName(state),
      bpm: state.bpm,
      bpm_unit: state.bpm_unit,
      numerator: state.numerator,
      denominator: state.denominator,
      grouping: [...state.grouping],
      beats: state.beats.map((b) => ({ ...b })),
      sound: state.sound,
      timer: state.timer.enabled ? { ...state.timer } : null,
      practice: practiceOn(state) ? structuredClone(state.practice) : null,
    };
    onPatch({ presets: [...presets, preset] });
  };

  const deletePreset = (id: string) => {
    onPatch({ presets: presets.filter((p) => p.id !== id) });
  };

  return (
    <>
      <SetupRow label="Presets">
        <div className="metro-presets" data-testid="presets-row">
          <Button variant="soft" tone="accent" size="sm" onClick={saveCurrent} data-testid="preset-save">
            + Save current
          </Button>
          <div className="metro-preset-list scroll-area" data-testid="preset-chips">
            {presets.map((p) => (
              <div key={p.id} className="metro-preset-chip group">
                <button
                  type="button"
                  className="metro-chip-apply text-meta t-primary ring-focus"
                  onClick={() => applyPreset(p)}
                  data-testid={`preset-chip-${p.id}`}
                >
                  {p.name}
                </button>
                <IconButton
                  onClick={() => deletePreset(p.id)}
                  title={`Delete preset ${p.name}`}
                  tone="danger"
                  size="sm"
                  tooltipSide="top"
                  data-testid={`preset-delete-${p.id}`}
                >
                  ×
                </IconButton>
              </div>
            ))}
            {!presets.length && <span className="text-meta t-tertiary">No presets yet</span>}
          </div>
        </div>
      </SetupRow>
    </>
  );
};
