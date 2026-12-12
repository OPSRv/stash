import { memo } from 'react';
import { IconButton } from './IconButton';
import { StopCircleIcon } from './icons';

export type ActivityChipTone = 'accent' | 'danger';

type ActivityChipProps = {
  /** What is running ("Metronome"). */
  label: string;
  /** One short live detail ("120 BPM · 4/4"). */
  detail?: string;
  /** Live-dot colour: `accent` (default) or `danger` for recording. */
  tone?: ActivityChipTone;
  /** Name of the place the chip opens, for the accessible name. Defaults to
   *  `label` ("… — go to Metronome"). */
  destination?: string;
  onOpen: () => void;
  /** Optional quick stop: a small round button after the body. */
  stop?: { title: string; onClick: () => void };
};

/// Compact "running now" pill: a pulsing live dot, the activity name and one
/// short detail. The body is a button that jumps to the tool; an optional
/// stop button sits beside it (siblings, never nested buttons). Translucent
/// `--bg-pane` surface like the now-playing bars, `--bg-elev` on hover. The
/// dot only pulses when motion is allowed.
export const ActivityChip = memo(
  ({ label, detail, tone = 'accent', destination, onOpen, stop }: ActivityChipProps) => (
    <div className="inline-flex h-8 shrink-0 items-center rounded-full [background:var(--bg-pane)]">
      <button
        type="button"
        onClick={onOpen}
        aria-label={`${label} running${detail ? `, ${detail}` : ''} — go to ${destination ?? label}`}
        className={`ring-focus hit-slop inline-flex h-full min-w-0 items-center gap-2 rounded-full pl-3 select-none transition-colors motion-reduce:transition-none hover:[background:var(--bg-elev)] ${stop ? 'pr-2' : 'pr-3'}`}
      >
        <span
          aria-hidden
          className="size-1.5 shrink-0 rounded-full animate-pulse motion-reduce:animate-none"
          style={{ background: tone === 'danger' ? 'var(--danger)' : 'var(--stash-accent)' }}
        />
        <span className="t-primary text-meta font-medium whitespace-nowrap">{label}</span>
        {detail && (
          <span className="t-tertiary text-meta whitespace-nowrap tabular-nums">{detail}</span>
        )}
      </button>
      {stop && (
        <span className="pr-0.5">
          <IconButton size="sm" title={stop.title} onClick={stop.onClick}>
            <StopCircleIcon />
          </IconButton>
        </span>
      )}
    </div>
  ),
);

ActivityChip.displayName = 'ActivityChip';
