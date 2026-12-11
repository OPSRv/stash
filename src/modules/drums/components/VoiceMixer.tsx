/* Per-voice mixer: one row per voice (mute + level), laid out with the same
 * row rhythm as the StepGrid next to it so each fader sits beside its lane. */

import { memo } from 'react';
import { IconButton } from '../../../shared/ui/IconButton';
import { RangeSlider } from '../../../shared/ui/RangeSlider';
import { SpeakerIcon, SpeakerMutedIcon } from '../../../shared/ui/icons';
import { VOICE_LABELS, VOICES, type DrumVoice, type DrumsState, type VoiceMix } from '../lib/model';

type Props = {
  mix: DrumsState['mix'];
  onMix: (voice: DrumVoice, patch: Partial<VoiceMix>) => void;
};

/* Narrow hosts (container tiers): the mixer card sits under the pattern
 * instead of beside it, so the strips no longer line up with their lanes —
 * each strip then shows its voice name, two strips per row while they fit. */
export const VoiceMixer = ({ mix, onMix }: Props) => (
  <div
    role="group"
    aria-label="Voice levels"
    className="flex min-h-0 flex-1 flex-col gap-1.5 @max-2xl:grid @max-2xl:grid-cols-2 @max-2xl:gap-x-6 @max-2xl:gap-y-2 @max-md:grid-cols-1"
  >
    {VOICES.map((voice) => (
      <VoiceStrip key={voice} voice={voice} mix={mix[voice]} onMix={onMix} />
    ))}
  </div>
);

type StripProps = {
  voice: DrumVoice;
  mix: VoiceMix;
  onMix: (voice: DrumVoice, patch: Partial<VoiceMix>) => void;
};

/** Mute + level for one voice. Memoised — only re-renders when its own
 *  voice's mix changes. */
const VoiceStrip = memo(({ voice, mix, onMix }: StripProps) => (
  <div
    className={`flex min-h-0 flex-1 items-center gap-2 ${mix.muted ? 'opacity-60' : ''}`}
    data-muted={mix.muted || undefined}
  >
    <span className="hidden w-16 shrink-0 truncate text-meta t-secondary @max-2xl:block" aria-hidden>
      {VOICE_LABELS[voice]}
    </span>
    <IconButton
      title={mix.muted ? `Unmute ${VOICE_LABELS[voice]}` : `Mute ${VOICE_LABELS[voice]}`}
      active={!mix.muted}
      onClick={() => onMix(voice, { muted: !mix.muted })}
    >
      {mix.muted ? <SpeakerMutedIcon /> : <SpeakerIcon />}
    </IconButton>
    <RangeSlider
      className="min-w-0 flex-1"
      value={Math.round(mix.volume * 100)}
      onChange={(v) => onMix(voice, { volume: v / 100 })}
      label={`${VOICE_LABELS[voice]} volume`}
      disabled={mix.muted}
    />
    <span className="w-9 shrink-0 text-right t-secondary text-meta tabular-nums">
      {Math.round(mix.volume * 100)}%
    </span>
  </div>
));
VoiceStrip.displayName = 'VoiceStrip';
