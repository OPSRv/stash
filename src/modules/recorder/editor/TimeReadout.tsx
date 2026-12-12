import { useEffect, useRef } from 'react';
import { formatPreciseTime } from '../recorder.utils';
import type { Playhead } from './playhead';

/** `m:ss.cs / m:ss.cs`, the current time written straight to the DOM. */
export const TimeReadout = ({ playhead, duration }: { playhead: Playhead; duration: number }) => {
  const ref = useRef<HTMLSpanElement | null>(null);
  useEffect(
    () =>
      playhead.subscribe((t) => {
        if (ref.current) ref.current.textContent = formatPreciseTime(t);
      }),
    [playhead],
  );
  return (
    <span className="ml-1 text-meta tabular-nums t-secondary">
      <span ref={ref} className="t-primary">
        {formatPreciseTime(playhead.get())}
      </span>{' '}
      / {formatPreciseTime(duration)}
    </span>
  );
};
