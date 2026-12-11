import { useEffect, useRef } from 'react';
import { Button } from '../../../shared/ui/Button';
import { IconButton } from '../../../shared/ui/IconButton';
import { CloseIcon, RefreshIcon } from '../../../shared/ui/icons';
import type { MetronomeState } from '../metronome.constants';
import { formatClock, type TimerConfig } from '../session';
import type { TimerProgress } from '../hooks/useMetronomeEngine';
import { gapLabel, muteLabel, rampLabel } from './PracticePanel';
import { rhythmLabel } from './RhythmPanel';

type Props = {
  state: MetronomeState;
  onPatch: (patch: Partial<MetronomeState>) => void;
  isPlaying: boolean;
  getTimerProgress: () => TimerProgress | null;
  onRestartTimer: () => void;
  /** Bumped on restart so a paused readout repaints. */
  timerNonce: number;
};

const RING_R = 7;
const RING_C = 2 * Math.PI * RING_R;
/** Readout refresh while playing — 4 Hz is plenty for m:ss. */
const PAINT_MS = 250;

export const timerText = (p: TimerProgress | null): string => {
  if (!p) return '';
  if (p.done) return 'Done';
  if (p.mode === 'bars') return `${p.remaining} ${p.remaining === 1 ? 'bar' : 'bars'} left`;
  return `${formatClock(p.remaining)} left`;
};

/** Countdown readout: text + progress ring painted straight into the DOM
 *  from the audio clock, so the card never re-renders per tick. */
const TimerChip = ({
  timer,
  isPlaying,
  getProgress,
  onRestart,
  onOff,
  nonce,
}: {
  timer: TimerConfig;
  isPlaying: boolean;
  getProgress: () => TimerProgress | null;
  onRestart: () => void;
  onOff: () => void;
  nonce: number;
}) => {
  const textRef = useRef<HTMLSpanElement | null>(null);
  const ringRef = useRef<SVGCircleElement | null>(null);

  useEffect(() => {
    const paint = () => {
      const p = getProgress();
      if (textRef.current) textRef.current.textContent = timerText(p);
      if (ringRef.current) ringRef.current.style.strokeDashoffset = String(RING_C * (1 - (p?.fraction ?? 0)));
    };
    paint();
    if (!isPlaying) return;
    const id = window.setInterval(paint, PAINT_MS);
    return () => window.clearInterval(id);
  }, [isPlaying, getProgress, timer, nonce]);

  return (
    <div className="metro-chip metro-chip--timer" data-testid="timer-chip">
      <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true" className="metro-ring">
        <circle cx="9" cy="9" r={RING_R} className="metro-ring-track" />
        <circle
          ref={ringRef}
          cx="9"
          cy="9"
          r={RING_R}
          className="metro-ring-fill"
          strokeDasharray={RING_C}
          strokeDashoffset={RING_C}
        />
      </svg>
      <span ref={textRef} className="text-meta t-primary tabular-nums" data-testid="timer-readout" />
      <IconButton size="sm" title="Restart timer" onClick={onRestart} tooltipSide="top">
        <RefreshIcon size={12} />
      </IconButton>
      <IconButton size="sm" title="Turn timer off" onClick={onOff} tooltipSide="top">
        <CloseIcon size={10} />
      </IconButton>
    </div>
  );
};

/** One chip per active tool; clicking it turns that tool off. */
const ToolChip = ({ label, what, onOff, testId }: { label: string; what: string; onOff: () => void; testId: string }) => (
  <Button
    size="xs"
    variant="soft"
    tone="accent"
    onClick={onOff}
    aria-label={`${label} — turn ${what} off`}
    className="metro-chip-btn tabular-nums"
    data-testid={testId}
  >
    {label}
    <CloseIcon size={9} />
  </Button>
);

/** The card's single slim status row: timer readout + one chip per active
 *  practice / rhythm tool. Renders nothing when every tool is off. */
export const StatusRow = ({ state, onPatch, isPlaying, getTimerProgress, onRestartTimer, timerNonce }: Props) => {
  const { timer, practice, rhythm } = state;
  const { ramp, gap, random_mute } = practice;
  if (!timer.enabled && !ramp.enabled && !gap.enabled && !random_mute.enabled && !rhythm.enabled) return null;
  const off = (p: Partial<typeof practice>) => onPatch({ practice: { ...practice, ...p } });
  return (
    <div className="metro-status" role="group" aria-label="Active practice tools" data-testid="metro-status">
      {timer.enabled && (
        <TimerChip
          timer={timer}
          isPlaying={isPlaying}
          getProgress={getTimerProgress}
          onRestart={onRestartTimer}
          onOff={() => onPatch({ timer: { ...timer, enabled: false } })}
          nonce={timerNonce}
        />
      )}
      {ramp.enabled && (
        <ToolChip label={rampLabel(ramp)} what="tempo ramp" onOff={() => off({ ramp: { ...ramp, enabled: false } })} testId="chip-ramp" />
      )}
      {gap.enabled && (
        <ToolChip label={gapLabel(gap)} what="gap click" onOff={() => off({ gap: { ...gap, enabled: false } })} testId="chip-gap" />
      )}
      {random_mute.enabled && (
        <ToolChip
          label={muteLabel(random_mute)}
          what="random mute"
          onOff={() => off({ random_mute: { ...random_mute, enabled: false } })}
          testId="chip-mute"
        />
      )}
      {rhythm.enabled && (
        <ToolChip
          label={rhythmLabel(rhythm)}
          what="flash cards"
          onOff={() => onPatch({ rhythm: { ...rhythm, enabled: false } })}
          testId="chip-rhythm"
        />
      )}
    </div>
  );
};
