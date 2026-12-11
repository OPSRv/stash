import type { TunerReading } from '../hooks/useTunerReading';
import type { Tuning } from '../tuner.constants';

/* One pill per string of the selected tuning, lowest → highest (the order
 * they sit under your picking hand when you look down at the guitar). The
 * string being tuned — the nearest one in auto mode, or the tapped one —
 * lights up; it fills lime once that string reads in tune. Tapping a pill
 * locks the target (and plays its reference tone, if enabled); tapping the
 * locked pill again returns to auto. */

type Props = {
  tuning: Tuning;
  reading: TunerReading;
  lockedIdx: number | null;
  onPick: (idx: number) => void;
};

export const StringStrip = ({ tuning, reading, lockedIdx, onPick }: Props) => {
  const n = tuning.strings.length;
  const heard = reading.phase === 'live' || reading.phase === 'stale';
  return (
    <div className="tuner-strings" role="group" aria-label="Strings">
      {tuning.strings.map((s, i) => {
        const letter = s.name.replace(/-?\d+$/, '').replace('#', '♯');
        const octave = s.name.match(/-?\d+$/)?.[0] ?? '';
        const locked = lockedIdx === i;
        const target = heard && reading.stringIdx === i;
        const tuned = target && reading.zone === 'in';
        // Guitar convention: string 1 is the highest.
        const number = n - i;
        return (
          <button
            key={`${s.midi}-${i}`}
            type="button"
            className="tuner-string"
            aria-pressed={locked}
            aria-label={`String ${number}, ${letter}${octave}${locked ? ', locked target' : ''}`}
            data-target={target || undefined}
            data-tuned={tuned || undefined}
            data-locked={locked || undefined}
            onClick={() => onPick(i)}
          >
            <span className="tuner-string__num tabular-nums" aria-hidden="true">
              {number}
            </span>
            <span className="tuner-string__note" aria-hidden="true">
              {letter}
              <span className="tuner-string__oct">{octave}</span>
            </span>
          </button>
        );
      })}
    </div>
  );
};
