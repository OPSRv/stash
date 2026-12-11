import { useRef } from 'react';
import { IconButton } from '../../../shared/ui/IconButton';
import { RangeSlider } from '../../../shared/ui/RangeSlider';
import { SpeakerIcon, SpeakerMutedIcon } from '../../../shared/ui/icons';

type Props = {
  /** 0–1. */
  value: number;
  onChange: (v: number) => void;
  /** Sheet variant: full tile width plus the recording hint. */
  wide?: boolean;
};

/** Restored when unmuting from zero with nothing remembered. */
const UNMUTE_FALLBACK = 0.7;

/** Master metronome level: speaker button (mute / restore the last level),
 *  slider and percent readout. One control for clicks, accents, ghost hits
 *  and the timer chime. */
export const MasterVolume = ({ value, onChange, wide = false }: Props) => {
  const lastRef = useRef(value > 0 ? value : UNMUTE_FALLBACK);
  if (value > 0) lastRef.current = value;
  const muted = value === 0;
  return (
    <div className="metro-master" data-wide={wide || undefined} data-testid={wide ? 'master-volume-sheet' : 'master-volume'}>
      <IconButton
        size="sm"
        title={muted ? 'Unmute metronome' : 'Mute metronome (also silences it in Recorder takes)'}
        active={muted}
        onClick={() => onChange(muted ? lastRef.current : 0)}
        tooltipSide="top"
      >
        {muted ? <SpeakerMutedIcon size={14} /> : <SpeakerIcon size={14} />}
      </IconButton>
      <RangeSlider
        value={value}
        onChange={onChange}
        min={0}
        max={1}
        step={0.01}
        label="Metronome volume"
        className="metro-master-slider"
      />
      <span className="metro-master-pct text-meta t-primary tabular-nums">{Math.round(value * 100)}%</span>
      {wide && (
        <span className="metro-master-hint text-meta t-tertiary">
          Overall level, before the Recorder mix — it also sets how loud the click is in takes.
        </span>
      )}
    </div>
  );
};
