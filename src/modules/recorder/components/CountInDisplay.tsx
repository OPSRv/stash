import type { CountInBeat } from '../hooks/useRecorderEngine';
import './liveBadges.css';

type Props = {
  /** Null while the inputs are still arming (before the first click). */
  beat: CountInBeat | null;
  /** `transport` — inline in the slim transport strip; `overlay` — big,
   *  centred over the camera preview. */
  variant: 'transport' | 'overlay';
};

/** "4 3 2 1" count-in readout. The downbeat of each bar is accented; each
 *  beat re-mounts (keyed) so the pop animation replays — static under
 *  reduced motion. Screen readers get the beat via the transport copy's live
 *  region. */
export const CountInDisplay = ({ beat, variant }: Props) => (
  <span
    className="recorder-countin"
    data-variant={variant}
    // Only the transport copy announces — the overlay mirrors it visually.
    {...(variant === 'transport'
      ? { role: 'status', 'aria-live': 'assertive' as const, 'aria-atomic': true }
      : { 'aria-hidden': true })}
  >
    {beat ? (
      <span
        key={beat.index}
        className="recorder-countin-num tabular-nums"
        data-downbeat={beat.downbeat || undefined}
        aria-label={`Count-in ${beat.remaining}`}
      >
        {beat.remaining}
      </span>
    ) : (
      <span className="recorder-countin-wait t-secondary text-meta" aria-label="Arming inputs">
        Ready…
      </span>
    )}
  </span>
);
