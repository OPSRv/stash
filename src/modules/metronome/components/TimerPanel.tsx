import { Button } from '../../../shared/ui/Button';
import { SegmentedControl } from '../../../shared/ui/SegmentedControl';
import type { MetronomeState } from '../metronome.constants';
import {
  formatClock,
  TIMER_BARS_MAX,
  TIMER_BARS_MIN,
  TIMER_SECONDS_MAX,
  TIMER_SECONDS_MIN,
  type TimerConfig,
} from '../session';
import { Stepper } from './Stepper';
import { ToolField, ToolRow } from './ToolRow';

type Props = {
  timer: TimerConfig;
  onPatch: (patch: Partial<MetronomeState>) => void;
  /** Re-arm the countdown from zero. */
  onRestart: () => void;
};

const QUICK_MINUTES = [1, 3, 5, 10] as const;

/** ±10 s under a minute, ±30 s under ten, then whole minutes — snapped to
 *  the grid of the band the value moves through. */
const stepAt = (v: number) => (v < 60 ? 10 : v < 600 ? 30 : 60);
export const nextSeconds = (v: number, dir: 1 | -1): number => {
  if (dir > 0) {
    const step = stepAt(v);
    return Math.floor(v / step) * step + step;
  }
  const step = stepAt(v - 1);
  return Math.ceil(v / step) * step - step;
};

export const timerSummary = (t: TimerConfig): string =>
  t.mode === 'bars' ? `${t.bars} ${t.bars === 1 ? 'bar' : 'bars'}` : formatClock(t.seconds);

/** Setup → Timer: a countdown that starts with play, pauses with it and
 *  always ends on a bar line. */
export const TimerPanel = ({ timer, onPatch, onRestart }: Props) => {
  const set = (p: Partial<TimerConfig>) => onPatch({ timer: { ...timer, ...p } });
  return (
    <ToolRow
      label="Timer"
      enabled={timer.enabled}
      onToggle={(enabled) => set({ enabled })}
      toggleLabel="Countdown timer"
      hint={timer.enabled ? `Session of ${timerSummary(timer)}` : 'Practise for a set time or bars'}
      testId="timer-row"
    >
      <ToolField caption="Length">
        <SegmentedControl
          ariaLabel="Timer mode"
          size="sm"
          value={timer.mode}
          onChange={(mode) => set({ mode })}
          options={[
            { value: 'time', label: 'Time', title: 'Time' },
            { value: 'bars', label: 'Bars', title: 'Bars' },
          ]}
        />
      </ToolField>
      {timer.mode === 'time' ? (
        <ToolField caption="Duration">
          <div className="metro-tool-inline">
            <Stepper
              value={timer.seconds}
              min={TIMER_SECONDS_MIN}
              max={TIMER_SECONDS_MAX}
              next={nextSeconds}
              format={formatClock}
              onChange={(seconds) => set({ seconds })}
              decLabel="Shorter session"
              incLabel="Longer session"
              valueWidth={44}
              testId="timer-seconds"
            />
            <div className="metro-quick" role="group" aria-label="Quick durations">
              {QUICK_MINUTES.map((m) => {
                const on = timer.seconds === m * 60;
                return (
                  <Button
                    key={m}
                    size="xs"
                    variant={on ? 'soft' : 'ghost'}
                    tone={on ? 'accent' : 'neutral'}
                    aria-pressed={on}
                    onClick={() => set({ seconds: m * 60 })}
                  >
                    {m} min
                  </Button>
                );
              })}
            </div>
          </div>
        </ToolField>
      ) : (
        <ToolField caption="Bars">
          <Stepper
            value={timer.bars}
            min={TIMER_BARS_MIN}
            max={TIMER_BARS_MAX}
            onChange={(bars) => set({ bars })}
            decLabel="Fewer bars"
            incLabel="More bars"
            valueWidth={32}
            testId="timer-bars"
          />
        </ToolField>
      )}
      <ToolField caption="At the end">
        <SegmentedControl
          ariaLabel="When the timer ends"
          size="sm"
          value={timer.on_end}
          onChange={(on_end) => set({ on_end })}
          options={[
            { value: 'stop', label: 'Chime + stop', title: 'Chime and stop' },
            { value: 'chime', label: 'Chime only', title: 'Chime and keep playing' },
          ]}
        />
      </ToolField>
      <div className="metro-tool-foot">
        <span className="text-meta t-tertiary">
          {timer.mode === 'time'
            ? 'Ends on the first bar line after the time is up.'
            : 'Ends exactly on the last bar line.'}
        </span>
        <Button size="xs" variant="soft" tone="neutral" onClick={onRestart} data-testid="timer-restart">
          Restart
        </Button>
      </div>
    </ToolRow>
  );
};
