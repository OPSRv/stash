import { IconButton } from '../../shared/ui/IconButton';
import { Row } from '../../shared/ui/Row';
import { CloseIcon, FolderIcon, WaveformIcon } from '../../shared/ui/icons';
import { formatDuration } from '../../shared/format/duration';
import { revealFile } from '../../shared/util/revealFile';
import { stemColor, type SeparatorJob } from './api';

type HistoryRowProps = {
  job: SeparatorJob;
  active: boolean;
  onSelect: () => void;
  /** Asks the shell to remove the job (the shell owns the confirm). */
  onRemove: () => void;
};

/// One finished / failed / cancelled split in the Library card. Clicking
/// opens it in the detail card; Finder + remove are hover-revealed.
export function HistoryRow({ job, active, onSelect, onRemove }: HistoryRowProps) {
  const stems = Object.keys(job.result?.stems ?? {});
  const failed = job.status === 'failed';
  const cancelled = job.status === 'cancelled';

  const summary: string[] = [];
  if (failed) summary.push('Failed');
  else if (cancelled) summary.push('Cancelled');
  if (job.result?.bpm != null) summary.push(`BPM ${job.result.bpm.toFixed(1)}`);
  if (job.result?.duration_sec != null) {
    const d = formatDuration(job.result.duration_sec, { empty: '' });
    if (d) summary.push(d);
  }
  if (stems.length > 0) summary.push(`${stems.length} stems`);

  return (
    <div data-testid={`done-${job.id}`}>
      <Row
        active={active}
        stackActions
        onSelect={onSelect}
        icon={<WaveformIcon size={16} />}
        iconTint={failed ? 'var(--color-danger-bg)' : 'var(--accent-soft)'}
        iconColor={failed ? 'var(--color-danger-fg)' : 'rgb(var(--stash-accent-rgb))'}
        primary={filename(job.input_path)}
        secondary={summary.join(' · ') || job.result?.model || job.model}
        actions={
          <>
            {job.result?.stems_dir && (
              <IconButton
                title="Open folder"
                tooltipSide="left"
                onClick={() => void revealFile(job.result!.stems_dir!)}
              >
                <FolderIcon size={14} />
              </IconButton>
            )}
            <IconButton
              title="Remove from history"
              tone="danger"
              tooltipSide="left"
              onClick={onRemove}
            >
              <CloseIcon size={12} />
            </IconButton>
          </>
        }
        meta={
          stems.length > 0 ? (
            <div className="flex items-center gap-1" aria-hidden>
              {stems.map((name) => (
                <span
                  key={name}
                  className="w-2 h-2 rounded-full"
                  style={{ background: `rgb(${stemColor(name)})` }}
                />
              ))}
            </div>
          ) : undefined
        }
      />
    </div>
  );
}

function filename(path: string): string {
  const i = path.lastIndexOf('/');
  return i < 0 ? path : path.slice(i + 1);
}
