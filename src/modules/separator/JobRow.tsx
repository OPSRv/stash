import { IconButton } from '../../shared/ui/IconButton';
import { CloseIcon } from '../../shared/ui/icons';
import { ProgressBar } from '../../shared/ui/ProgressBar';
import { Spinner } from '../../shared/ui/Spinner';
import type { SeparatorJob } from './api';

type JobRowProps = {
  job: SeparatorJob;
  onCancel: (jobId: string) => void;
};

const PHASE_LABELS: Record<string, string> = {
  starting: 'Starting',
  queued: 'Queued',
  'loading demucs': 'Loading Demucs',
  'decoding audio': 'Decoding audio',
  separating: 'Separating stems',
  'stems written': 'Stems written',
  'loading beatnet': 'Loading BeatNet',
  'detecting tempo': 'Detecting BPM',
  done: 'Done',
};

/// In-flight split inside the Library card: list-row geometry (36 px
/// icon tile, two text lines) plus a progress bar under the text.
/// Cancel is hover-revealed like every other row action.
export function JobRow({ job, onCancel }: JobRowProps) {
  const percent = Math.round(job.progress * 100);
  const label = PHASE_LABELS[job.phase] ?? job.phase;
  return (
    <div
      data-testid={`job-${job.id}`}
      className="group mx-2 rounded-[var(--r-card-inner)] px-3 py-2.5 flex items-center gap-3.5 [background:var(--bg-hover)]"
    >
      <div
        className="w-9 h-9 rounded-xl shrink-0 flex items-center justify-center accent-fg [background:var(--accent-soft)]"
        aria-hidden
      >
        <Spinner size={14} />
      </div>
      <div className="flex-1 min-w-0">
        <div className="flex items-baseline gap-2">
          <span className="t-primary text-body truncate flex-1">{filename(job.input_path)}</span>
          <span className="t-secondary text-meta font-mono tabular-nums shrink-0">{percent}%</span>
        </div>
        <div className="t-tertiary text-meta truncate">{label}</div>
        <ProgressBar
          value={job.progress}
          size="sm"
          className="mt-1.5"
          ariaLabel={`${label} ${percent}%`}
        />
      </div>
      <div className="shrink-0 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity motion-reduce:transition-none">
        <IconButton title="Cancel" tone="danger" tooltipSide="left" onClick={() => onCancel(job.id)}>
          <CloseIcon size={13} />
        </IconButton>
      </div>
    </div>
  );
}

function filename(path: string): string {
  const i = path.lastIndexOf('/');
  return i < 0 ? path : path.slice(i + 1);
}
