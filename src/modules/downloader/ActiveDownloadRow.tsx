import { CloseIcon, PauseIcon, PlayIcon } from '../../shared/ui/icons';
import { IconButton } from '../../shared/ui/IconButton';
import { PlatformBadge } from './PlatformBadge';
import { formatBytes, type DownloadJob } from './api';
import { STATUS_LABELS } from './downloads.constants';

interface ActiveDownloadRowProps {
  job: DownloadJob;
  onCancel: () => void;
  onPause: () => void;
  onResume: () => void;
}

export const ActiveDownloadRow = ({
  job,
  onCancel,
  onPause,
  onResume,
}: ActiveDownloadRowProps) => {
  // Clamp to [0, 100] — yt-dlp occasionally emits progress values above 1
  // when a post-processing step bumps bytes_done past bytes_total, and a
  // "104%" readout under the play icon looks like a bug.
  const progressPct = Math.max(0, Math.min(100, Math.round(job.progress * 100)));
  const bytesLabel =
    job.bytes_done && job.bytes_total ? formatBytes(job.bytes_done) : null;
  const isPaused = job.status === 'paused';

  return (
    <div className="group flex items-center gap-4 @max-2xl:gap-3 p-3 rounded-[var(--r-card-inner)] [background:var(--bg-elev)]">
      <div className="w-20 h-[45px] rounded-[10px] shrink-0 overflow-hidden @max-2xl:hidden [background:var(--bg-hover)]">
        {job.thumbnail_url && (
          <img
            src={job.thumbnail_url}
            alt=""
            className="w-full h-full object-cover"
          />
        )}
      </div>
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2 mb-1">
          <PlatformBadge platform={job.platform} />
          <span className="t-primary text-body truncate font-medium">
            {job.title ?? job.url}
          </span>
        </div>
        <div className="h-1.5 rounded-full overflow-hidden [background:var(--bg-track)]">
          <div
            className={`h-full rounded-full ${
              job.status === 'active' ? 'prog-fill' : '[background:var(--fg-faint)]'
            }`}
            style={{ width: `${progressPct}%` }}
          />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-x-2 mt-1.5">
          <span className="min-w-0 truncate t-secondary text-meta font-mono">
            {progressPct}% · {bytesLabel ?? STATUS_LABELS[job.status]}
            {job.bytes_total ? ` / ${formatBytes(job.bytes_total)}` : ''}
          </span>
          <span className="t-tertiary text-meta">{STATUS_LABELS[job.status]}</span>
        </div>
      </div>
      <div className="shrink-0 flex items-center gap-1">
        <IconButton
          onClick={isPaused ? onResume : onPause}
          title={isPaused ? 'Resume (Space)' : 'Pause (Space)'}
          stopPropagation={false}
        >
          {isPaused ? <PlayIcon size={13} /> : <PauseIcon size={13} />}
        </IconButton>
        <IconButton
          onClick={onCancel}
          title="Cancel (⌫)"
          tone="danger"
          stopPropagation={false}
        >
          <CloseIcon size={13} />
        </IconButton>
      </div>
    </div>
  );
};
