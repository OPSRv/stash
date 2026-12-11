import { useState } from 'react';
import { RangeSlider } from '../../../shared/ui/RangeSlider';
import { SegmentedControl } from '../../../shared/ui/SegmentedControl';
import type { MetronomeState } from '../metronome.constants';
import { Controls, SoundRow } from './Controls';
import { MasterVolume } from './MasterVolume';
import { ExtrasRow } from './ExtrasRow';
import { PracticePanel } from './PracticePanel';
import { RhythmPanel } from './RhythmPanel';
import { SetupRow } from './SetupRow';
import { TimerPanel } from './TimerPanel';

export type SetupTab = 'meter' | 'sound' | 'timer' | 'practice' | 'rhythm' | 'presets';

const TABS: { value: SetupTab; label: string; title: string }[] = [
  { value: 'meter', label: 'Meter', title: 'Meter' },
  { value: 'sound', label: 'Sound', title: 'Sound' },
  { value: 'timer', label: 'Timer', title: 'Timer' },
  { value: 'practice', label: 'Practice', title: 'Practice' },
  { value: 'rhythm', label: 'Rhythm', title: 'Rhythm' },
  { value: 'presets', label: 'Presets', title: 'Presets' },
];

type Props = {
  state: MetronomeState;
  onPatch: (patch: Partial<MetronomeState>) => void;
  onRestartTimer: () => void;
};

const Level = ({
  label,
  value,
  onChange,
  testId,
}: {
  label: string;
  value: number;
  onChange: (v: number) => void;
  testId: string;
}) => (
  <div className="metro-level">
    <span className="text-meta t-secondary">{label}</span>
    <RangeSlider value={value} onChange={onChange} min={0} max={1} step={0.01} label={label} data-testid={testId} />
    <span className="text-meta t-primary tabular-nums text-right">{Math.round(value * 100)}%</span>
  </div>
);

/** The setup sheet's body: a tab strip over one panel at a time, so even
 *  the busiest panel stays short enough to read without hunting. */
export const SetupSheet = ({ state, onPatch, onRestartTimer }: Props) => {
  const [tab, setTab] = useState<SetupTab>('meter');
  return (
    <>
      <SegmentedControl
        ariaLabel="Setup section"
        size="sm"
        value={tab}
        onChange={setTab}
        options={TABS}
        className="metro-setup-tabs"
      />
      <div className="metro-setup-body scroll-area" data-testid={`setup-panel-${tab}`}>
        {tab === 'meter' && <Controls state={state} onPatch={onPatch} />}
        {tab === 'sound' && (
          <>
            <SoundRow sound={state.sound} onPatch={onPatch} />
            <SetupRow label="Master">
              <MasterVolume value={state.master_volume} onChange={(v) => onPatch({ master_volume: v })} wide />
            </SetupRow>
            <SetupRow label="Balance">
              <div className="metro-levels">
                <Level label="Click" value={state.click_volume} onChange={(v) => onPatch({ click_volume: v })} testId="vol-click" />
                <Level label="Accent" value={state.accent_volume} onChange={(v) => onPatch({ accent_volume: v })} testId="vol-accent" />
              </div>
            </SetupRow>
          </>
        )}
        {tab === 'timer' && <TimerPanel timer={state.timer} onPatch={onPatch} onRestart={onRestartTimer} />}
        {tab === 'practice' && <PracticePanel state={state} onPatch={onPatch} />}
        {tab === 'rhythm' && <RhythmPanel state={state} onPatch={onPatch} />}
        {tab === 'presets' && <ExtrasRow state={state} onPatch={onPatch} />}
      </div>
    </>
  );
};
