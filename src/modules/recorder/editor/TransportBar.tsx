import { Button } from '../../../shared/ui/Button';
import { IconButton } from '../../../shared/ui/IconButton';
import { RangeSlider } from '../../../shared/ui/RangeSlider';
import { SegmentedControl } from '../../../shared/ui/SegmentedControl';
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  FlipHorizontalIcon,
  FullscreenIcon,
  PauseIcon,
  PlayIcon,
  RepeatIcon,
  SpeakerIcon,
  SpeakerMutedIcon,
} from '../../../shared/ui/icons';
import type { Playhead } from './playhead';
import { TimeReadout } from './TimeReadout';

export type Speed = '0.5' | '0.75' | '1';

const SPEED_OPTIONS = [
  { value: '0.5', label: '0.5×', title: 'Half speed (pitch kept)' },
  { value: '0.75', label: '0.75×', title: 'Three-quarter speed (pitch kept)' },
  { value: '1', label: '1×', title: 'Normal speed' },
] as const;

type Props = {
  playing: boolean;
  onToggle: () => void;
  onStep: (dir: 1 | -1) => void;
  onSkip: (sec: number) => void;
  playhead: Playhead;
  duration: number;
  loop: boolean;
  hasRegion: boolean;
  onLoop: () => void;
  speed: Speed;
  onSpeed: (s: Speed) => void;
  muted: boolean;
  onMute: () => void;
  volume: number;
  onVolume: (v: number) => void;
  isVideo: boolean;
  mirror: boolean;
  onMirror: () => void;
  onFullscreen: () => void;
  onHelp: () => void;
};

/** The editor's transport row: play / frame step / ±5 s, the time readout,
 *  loop, practice speed, monitor level, mirror, fullscreen and help. */
export const TransportBar = ({
  playing,
  onToggle,
  onStep,
  onSkip,
  playhead,
  duration,
  loop,
  hasRegion,
  onLoop,
  speed,
  onSpeed,
  muted,
  onMute,
  volume,
  onVolume,
  isVideo,
  mirror,
  onMirror,
  onFullscreen,
  onHelp,
}: Props) => (
  <div className="take-transport flex h-10 shrink-0 items-center gap-1.5 max-md:h-auto max-md:flex-wrap max-md:gap-y-2">
    <IconButton size="lg" onClick={onToggle} title={playing ? 'Pause (Space)' : 'Play (Space)'} tooltipSide="top">
      {playing ? <PauseIcon size={16} /> : <PlayIcon size={16} />}
    </IconButton>
    <IconButton onClick={() => onStep(-1)} title="Previous frame (← / ,)" tooltipSide="top">
      <ChevronLeftIcon size={14} />
    </IconButton>
    <IconButton onClick={() => onStep(1)} title="Next frame (→ / .)" tooltipSide="top">
      <ChevronRightIcon size={14} />
    </IconButton>
    <Button size="sm" onClick={() => onSkip(-5)} aria-label="Back 5 seconds" title="Back 5 s">
      −5s
    </Button>
    <Button size="sm" onClick={() => onSkip(5)} aria-label="Forward 5 seconds" title="Forward 5 s">
      +5s
    </Button>
    <TimeReadout playhead={playhead} duration={duration} />

    <div className="ml-auto flex items-center gap-1 max-md:flex-wrap max-md:justify-end max-md:gap-y-2">
      <IconButton
        onClick={onLoop}
        active={loop}
        title={hasRegion ? 'Loop in → out (⇧L)' : 'Loop the whole edit (⇧L)'}
        tooltipSide="top"
      >
        <RepeatIcon size={14} />
      </IconButton>
      <SegmentedControl size="sm" ariaLabel="Playback speed" options={SPEED_OPTIONS} value={speed} onChange={onSpeed} />
      <IconButton
        onClick={onMute}
        active={muted}
        title={muted ? 'Unmute the monitor (M)' : 'Mute the monitor (M)'}
        tooltipSide="top"
      >
        {muted ? <SpeakerMutedIcon size={14} /> : <SpeakerIcon size={14} />}
      </IconButton>
      <RangeSlider
        className="w-20 shrink-0"
        label="Monitor volume (not rendered)"
        min={0}
        max={1}
        step={0.05}
        value={volume}
        onChange={onVolume}
      />
      {isVideo && (
        <>
          <IconButton onClick={onMirror} active={mirror} title={mirror ? 'Show as recorded' : 'Mirror (selfie view)'} tooltipSide="top">
            <FlipHorizontalIcon size={14} />
          </IconButton>
          <IconButton onClick={onFullscreen} title="Fullscreen (F)" tooltipSide="top">
            <FullscreenIcon size={14} />
          </IconButton>
        </>
      )}
      <IconButton onClick={onHelp} title="Keyboard shortcuts (?)" tooltipSide="top">
        <span className="text-body font-medium leading-none" aria-hidden>
          ?
        </span>
      </IconButton>
    </div>
  </div>
);
