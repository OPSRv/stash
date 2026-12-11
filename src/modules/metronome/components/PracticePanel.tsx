import { Button } from '../../../shared/ui/Button';
import { SegmentedControl } from '../../../shared/ui/SegmentedControl';
import { Toggle } from '../../../shared/ui/Toggle';
import {
  TRAINER_BARS_MAX,
  TRAINER_BARS_MIN,
  TRAINER_STEP_MAX,
  TRAINER_STEP_MIN,
  type MetronomeState,
} from '../metronome.constants';
import { bpmRange } from '../rhythm';
import {
  formatClock,
  RAMP_SECONDS_MAX,
  RAMP_SECONDS_MIN,
  type GapConfig,
  type PracticeConfig,
  type RampConfig,
  type RandomMuteConfig,
} from '../session';
import { Stepper } from './Stepper';
import { nextSeconds } from './TimerPanel';
import { ToolField, ToolRow } from './ToolRow';

type Props = {
  state: MetronomeState;
  onPatch: (patch: Partial<MetronomeState>) => void;
};

const bars = (n: number) => (n === 1 ? 'bar' : 'bars');

/** Quick time intervals for the speed trainer (seconds). */
const QUICK_INTERVALS = [
  { sec: 30, label: '30 s' },
  { sec: 60, label: '1 min' },
  { sec: 120, label: '2 min' },
  { sec: 300, label: '5 min' },
] as const;

/** `4 bars` / `2:00`. */
export const rampEveryLabel = (r: RampConfig) =>
  r.every_unit === 'seconds' ? formatClock(r.every_seconds) : `${r.every_bars} ${bars(r.every_bars)}`;
/** `+5 / 4 bars`. */
export const rampStepLabel = (r: RampConfig) => `${r.direction === 'up' ? '+' : '−'}${r.step_bpm} / ${rampEveryLabel(r)}`;

/** Short status text for a tool — shared by the panel hints and the card's
 *  status chips so both always read the same. */
export const rampLabel = (r: RampConfig) =>
  `${r.direction === 'up' ? '↗' : '↘'} ${r.start_bpm !== null ? `${r.start_bpm} → ` : '→ '}${r.target_bpm} · ${rampStepLabel(r)}`;
export const gapLabel = (g: GapConfig) => `Gap ${g.on_bars}/${g.off_bars}`;
export const muteLabel = (m: RandomMuteConfig) => `Mute ${m.percent}%`;

/** A labelled inline switch inside a tool bay. */
const Switch = ({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }) => (
  <label className="metro-tool-switch">
    <Toggle checked={checked} onChange={onChange} label={label} />
    <span className="text-meta t-secondary">{label}</span>
  </label>
);

/** Setup → Practice: speed trainer, gap click and random mute. Each tool
 *  acts on whole bars, decided at the bar line. */
export const PracticePanel = ({ state, onPatch }: Props) => {
  const { ramp, gap, random_mute } = state.practice;
  const range = bpmRange(state);
  const set = (p: Partial<PracticeConfig>) => onPatch({ practice: { ...state.practice, ...p } });
  const setRamp = (p: Partial<RampConfig>) => set({ ramp: { ...ramp, ...p } });
  const setGap = (p: Partial<GapConfig>) => set({ gap: { ...gap, ...p } });
  const setMute = (p: Partial<RandomMuteConfig>) => set({ random_mute: { ...random_mute, ...p } });

  return (
    <>
      <ToolRow
        label="Speed trainer"
        enabled={ramp.enabled}
        onToggle={(enabled) => setRamp({ enabled })}
        toggleLabel="Speed trainer"
        hint={ramp.enabled ? rampLabel(ramp) : 'Step the tempo up (or down) as you play'}
        testId="trainer-row"
      >
        <ToolField caption="Direction">
          <SegmentedControl
            ariaLabel="Speed trainer direction"
            size="sm"
            value={ramp.direction}
            onChange={(direction) => setRamp({ direction })}
            options={[
              { value: 'up', label: 'Up', title: 'Speed up' },
              { value: 'down', label: 'Down', title: 'Slow down' },
            ]}
          />
        </ToolField>
        <ToolField caption="Start at">
          <div className="metro-tool-inline">
            <SegmentedControl
              ariaLabel="Speed trainer start"
              size="sm"
              value={ramp.start_bpm === null ? 'current' : 'set'}
              onChange={(v) => setRamp({ start_bpm: v === 'current' ? null : state.bpm })}
              options={[
                { value: 'current', label: 'Current', title: 'Start from the current tempo' },
                { value: 'set', label: 'Fixed', title: 'Jump to a fixed tempo on play' },
              ]}
            />
            {ramp.start_bpm !== null && (
              <Stepper
                value={ramp.start_bpm}
                min={range.min}
                max={range.max}
                onChange={(start_bpm) => setRamp({ start_bpm })}
                decLabel="Decrease start tempo"
                incLabel="Increase start tempo"
                suffix="bpm"
                valueWidth={30}
                testId="ramp-start"
              />
            )}
          </div>
        </ToolField>
        <ToolField caption="Target">
          <Stepper
            value={ramp.target_bpm}
            min={range.min}
            max={range.max}
            onChange={(target_bpm) => setRamp({ target_bpm })}
            decLabel="Decrease Target"
            incLabel="Increase Target"
            suffix="bpm"
            valueWidth={30}
            testId="trainer-target"
          />
        </ToolField>
        <ToolField caption="Step">
          <Stepper
            value={ramp.step_bpm}
            min={TRAINER_STEP_MIN}
            max={TRAINER_STEP_MAX}
            onChange={(step_bpm) => setRamp({ step_bpm })}
            decLabel="Decrease Step"
            incLabel="Increase Step"
            suffix="bpm"
            testId="trainer-step"
          />
        </ToolField>
        <ToolField caption="Every">
          <div className="metro-tool-inline">
            <SegmentedControl
              ariaLabel="Step interval unit"
              size="sm"
              value={ramp.every_unit}
              onChange={(every_unit) => setRamp({ every_unit })}
              options={[
                { value: 'bars', label: 'Bars', title: 'Step every few bars' },
                { value: 'seconds', label: 'Time', title: 'Step every few seconds or minutes (on the next bar line)' },
              ]}
            />
            {ramp.every_unit === 'bars' ? (
              <Stepper
                value={ramp.every_bars}
                min={TRAINER_BARS_MIN}
                max={TRAINER_BARS_MAX}
                onChange={(every_bars) => setRamp({ every_bars })}
                decLabel="Decrease Every"
                incLabel="Increase Every"
                suffix={bars(ramp.every_bars)}
                testId="trainer-bars"
              />
            ) : (
              <>
                <Stepper
                  value={ramp.every_seconds}
                  min={RAMP_SECONDS_MIN}
                  max={RAMP_SECONDS_MAX}
                  next={nextSeconds}
                  format={formatClock}
                  onChange={(every_seconds) => setRamp({ every_seconds })}
                  decLabel="Shorter interval"
                  incLabel="Longer interval"
                  valueWidth={40}
                  testId="trainer-seconds"
                />
                <div className="metro-quick" role="group" aria-label="Quick intervals">
                  {QUICK_INTERVALS.map(({ sec, label }) => {
                    const on = ramp.every_seconds === sec;
                    return (
                      <Button
                        key={sec}
                        size="xs"
                        variant={on ? 'soft' : 'ghost'}
                        tone={on ? 'accent' : 'neutral'}
                        aria-pressed={on}
                        onClick={() => setRamp({ every_seconds: sec })}
                      >
                        {label}
                      </Button>
                    );
                  })}
                </div>
              </>
            )}
          </div>
        </ToolField>
        <ToolField caption="At target">
          <SegmentedControl
            ariaLabel="At the target tempo"
            size="sm"
            value={ramp.at_target}
            onChange={(at_target) => setRamp({ at_target })}
            options={[
              { value: 'keep', label: 'Keep playing', title: 'Keep playing at the target' },
              { value: 'stop', label: 'Stop', title: 'Stop after one more step at the target' },
            ]}
          />
        </ToolField>
        {ramp.every_unit === 'seconds' && (
          <div className="metro-tool-foot">
            <span className="text-meta t-tertiary">Each step lands on the first bar line after the time is up.</span>
          </div>
        )}
      </ToolRow>

      <ToolRow
        label="Gap click"
        enabled={gap.enabled}
        onToggle={(enabled) => setGap({ enabled })}
        toggleLabel="Gap click"
        hint={
          gap.enabled
            ? `${gap.on_bars} ${bars(gap.on_bars)} on, ${gap.off_bars} silent`
            : 'Drop the click for a few bars — keep time yourself'
        }
        testId="gap-row"
      >
        <ToolField caption="Click">
          <Stepper
            value={gap.on_bars}
            min={1}
            max={16}
            onChange={(on_bars) => setGap({ on_bars })}
            decLabel="Fewer click bars"
            incLabel="More click bars"
            suffix={bars(gap.on_bars)}
            testId="gap-on"
          />
        </ToolField>
        <ToolField caption="Silent">
          <Stepper
            value={gap.off_bars}
            min={1}
            max={16}
            onChange={(off_bars) => setGap({ off_bars })}
            decLabel="Fewer silent bars"
            incLabel="More silent bars"
            suffix={bars(gap.off_bars)}
            testId="gap-off"
          />
        </ToolField>
        <Switch label="Keep downbeat" checked={gap.keep_downbeat} onChange={(keep_downbeat) => setGap({ keep_downbeat })} />
      </ToolRow>

      <ToolRow
        label="Random mute"
        enabled={random_mute.enabled}
        onToggle={(enabled) => setMute({ enabled })}
        toggleLabel="Random mute"
        hint={random_mute.enabled ? `${random_mute.percent}% of beats drop out` : 'Randomly drop beats to test your time'}
        testId="mute-row"
      >
        <ToolField caption="Chance">
          <Stepper
            value={random_mute.percent}
            min={0}
            max={100}
            step={5}
            onChange={(percent) => setMute({ percent })}
            decLabel="Lower mute chance"
            incLabel="Higher mute chance"
            suffix="%"
            testId="mute-percent"
          />
        </ToolField>
        <Switch
          label="Downbeat too"
          checked={random_mute.allow_downbeat}
          onChange={(allow_downbeat) => setMute({ allow_downbeat })}
        />
      </ToolRow>
    </>
  );
};
