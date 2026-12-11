import { useState } from 'react';
import { AudioPlayer } from '../../shared/ui/AudioPlayer';
import { ConfirmDialog } from '../../shared/ui/ConfirmDialog';
import { CardHeader } from '../../shared/ui/Card';
import { EmptyState } from '../../shared/ui/EmptyState';
import { IconButton } from '../../shared/ui/IconButton';
import { CloseIcon, FolderIcon, TrashIcon, WaveformIcon } from '../../shared/ui/icons';
import { useToast } from '../../shared/ui/Toast';
import { revealFile } from '../../shared/util/revealFile';
import { formatDuration } from '../../shared/format/duration';
import { buildAudioEmbed } from '../notes/audioEmbed';
import { STEM_LABELS, deleteStem, extractChords, extractMidi, type ChordSegment, type SeparatorJob } from './api';
import { StemMixer } from './StemMixer';

type CompletedRowProps = {
  job: SeparatorJob;
  /** Asks the parent to remove the job — the shell owns the confirm
   *  dialog so the Library row and this header share one flow. */
  onRemove: (jobId: string) => void;
};

/// Detail view of one finished split, rendered as the body of the
/// "Split details" card: header (file + actions), a tempo tile next to
/// the source player, then the stem mixer. Only the selected job is
/// mounted, so the per-stem audio graph stays off-heap for the rest.
export function CompletedRow({ job, onRemove }: CompletedRowProps) {
  const { toast } = useToast();
  const [midiBusy, setMidiBusy] = useState<string | null>(null);
  // Pending per-stem delete — when set, a confirm dialog is shown.
  // Cleared on confirm (after the backend drops the file) or cancel.
  const [stemDelete, setStemDelete] = useState<{
    name: string;
    path: string;
  } | null>(null);
  // Lazily-computed chord track. Cached in localStorage per job so a
  // 10–30 s detection only runs once per song. `null` = not requested
  // yet, `[]` = ran but produced nothing, otherwise the segments.
  const chordKey = `stash:separator:chords:${job.id}`;
  const [chords, setChords] = useState<ChordSegment[] | null>(() => {
    try {
      const raw = localStorage.getItem(chordKey);
      return raw ? (JSON.parse(raw) as ChordSegment[]) : null;
    } catch {
      return null;
    }
  });
  const [chordsBusy, setChordsBusy] = useState(false);

  const runChordDetection = async () => {
    if (chordsBusy) return;
    setChordsBusy(true);
    try {
      const segments = await extractChords(job.input_path);
      setChords(segments);
      try {
        localStorage.setItem(chordKey, JSON.stringify(segments));
      } catch {
        // Quota — chords are pure UX sugar, fine to lose.
      }
    } catch (e) {
      toast({
        title: 'Chord detection failed',
        description: String(e),
        variant: 'error',
      });
    } finally {
      setChordsBusy(false);
    }
  };

  // Audio → MIDI for one stem via the basic-pitch helper in the
  // separator venv. Drops the resulting .mid next to the source stem,
  // reveals it in Finder, and surfaces a toast so the user knows
  // where to drag it from.
  const extractStemMidi = async (path: string, stemName: string) => {
    setMidiBusy(stemName);
    try {
      const midi = await extractMidi(path);
      toast({
        title: 'MIDI ready',
        description: midi,
        variant: 'success',
      });
      try {
        await revealFile(midi);
      } catch {
        // reveal-in-Finder is a convenience; the toast already says
        // where the file is.
      }
    } catch (e) {
      toast({
        title: 'MIDI extraction failed',
        description: String(e),
        variant: 'error',
      });
    } finally {
      setMidiBusy(null);
    }
  };
  const stems = job.result?.stems ?? {};
  const stemEntries = Object.entries(stems);

  const failed = job.status === 'failed';
  const cancelled = job.status === 'cancelled';
  // Legacy jobs reconstructed from disk don't preserve the original
  // input path — `input_path` then holds just the folder name and the
  // `<audio>` element would 404. Skip the source player in that case;
  // the stem players still work because their paths are absolute.
  const hasSource = !failed && job.input_path.startsWith('/');

  const copyPath = async (path: string) => {
    try {
      await navigator.clipboard.writeText(path);
      toast({
        title: 'Path copied',
        description: filename(path),
        variant: 'success',
      });
    } catch (e) {
      toast({
        title: 'Could not copy',
        description: String(e),
        variant: 'error',
      });
    }
  };

  /// Copy a markdown audio embed (`![label](<path>)`) for the stem.
  /// `buildAudioEmbed` wraps paths with spaces/parens in `<…>` so the
  /// CommonMark parser keeps the URL intact when pasted into a note —
  /// a plain `path` would break on the spaces in `Stash Stems/...`.
  const copyEmbed = async (path: string, stem: string) => {
    const label = STEM_LABELS[stem] ?? stem;
    const md = buildAudioEmbed(path, label);
    try {
      await navigator.clipboard.writeText(md);
      toast({
        title: 'Markdown embed copied',
        description: 'Paste into a note to get an inline audio player.',
        variant: 'success',
      });
    } catch (e) {
      toast({
        title: 'Could not copy',
        description: String(e),
        variant: 'error',
      });
    }
  };

  const duration =
    job.result?.duration_sec != null
      ? formatDuration(job.result.duration_sec, { empty: '' })
      : '';
  const subtitle = [
    failed ? 'Failed' : cancelled ? 'Cancelled' : null,
    duration || null,
    stemEntries.length > 0 ? `${stemEntries.length} stems` : null,
    job.result?.model ?? null,
    job.result?.device ?? null,
  ]
    .filter(Boolean)
    .join(' · ');
  const bpm = job.result?.bpm;

  return (
    <div data-testid={`stems-detail-${job.id}`} className="flex-1 min-h-0 flex flex-col">
      <div className="shrink-0 px-(--sp-card) pt-(--sp-card) pb-4">
        <CardHeader
          title={filename(job.input_path)}
          subtitle={subtitle || undefined}
          icon={<WaveformIcon size={16} />}
          action={
            <>
              {job.result?.stems_dir && (
                <IconButton
                  size="lg"
                  title="Open folder"
                  onClick={() => revealFile(job.result!.stems_dir!)}
                >
                  <FolderIcon size={15} />
                </IconButton>
              )}
              <IconButton
                size="lg"
                tone="danger"
                title="Delete extraction"
                tooltipSide="left"
                onClick={() => onRemove(job.id)}
              >
                <TrashIcon size={15} />
              </IconButton>
            </>
          }
        />
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto px-(--sp-card) pb-(--sp-card) flex flex-col gap-3">
        {failed && (
          <div className="flex-1 flex items-center justify-center" data-testid="job-error">
            <EmptyState
              glyph
              icon={<CloseIcon size={24} />}
              title="Separation failed"
              description={
                <>
                  The separator stopped before writing any stems. Delete the entry and drop
                  the file again to retry.
                  <span className="block mt-2 text-meta break-words [color:var(--color-danger-fg)]">
                    {job.error ? job.error.split('\n')[0] : 'No error message was reported.'}
                  </span>
                </>
              }
            />
          </div>
        )}

        {(hasSource || bpm != null) && (
          <div
            className={`grid gap-3 ${
              bpm != null && hasSource ? 'grid-cols-[180px_minmax(0,1fr)] @max-2xl:grid-cols-1' : 'grid-cols-1'
            }`}
          >
            {bpm != null && (
              <div className="rounded-[var(--r-card-inner)] [background:var(--bg-elev)] px-4 py-3 flex flex-col justify-center">
                <span className="t-tertiary text-meta">Tempo</span>
                <span className="flex items-baseline gap-1.5">
                  <span className="t-primary text-display tabular-nums">{bpm.toFixed(1)}</span>
                  <span className="t-tertiary text-meta">BPM</span>
                </span>
              </div>
            )}
            {hasSource && (
              <div className="min-w-0 flex flex-col justify-center gap-1.5">
                <span className="t-tertiary text-meta px-1">Source</span>
                <AudioPlayer
                  src={job.input_path}
                  loader="stream"
                  display="waveform"
                  durationHint={job.result?.duration_sec ?? undefined}
                />
              </div>
            )}
          </div>
        )}

        {stemEntries.length > 0 && (
          <StemMixer
            jobId={job.id}
            stems={stemEntries.map(([name, path]) => ({ name, path }))}
            durationHint={job.result?.duration_sec ?? undefined}
            onReveal={(p) => revealFile(p)}
            onCopyPath={copyPath}
            onCopyEmbed={copyEmbed}
            onExtractMidi={extractStemMidi}
            midiBusy={midiBusy}
            onDelete={(path, name) => setStemDelete({ name, path })}
            beats={job.result?.beats}
            bpm={job.result?.bpm}
            chords={chords ?? undefined}
            onDetectChords={runChordDetection}
            chordsBusy={chordsBusy}
          />
        )}

        {!failed && stemEntries.length === 0 && (
          <EmptyState
            variant="compact"
            title={cancelled ? 'Split was cancelled' : 'No stems on disk'}
            description={
              cancelled
                ? 'Drop the file again to run a fresh split.'
                : 'The stems folder is empty or was moved.'
            }
          />
        )}
      </div>

      <ConfirmDialog
        open={stemDelete !== null}
        title={
          stemDelete
            ? `Delete ${STEM_LABELS[stemDelete.name] ?? stemDelete.name} stem?`
            : ''
        }
        description={
          stemDelete
            ? `Removes the file from disk:\n${stemDelete.path}`
            : ''
        }
        confirmLabel="Delete"
        tone="danger"
        onConfirm={async () => {
          const target = stemDelete;
          setStemDelete(null);
          if (!target) return;
          try {
            await deleteStem(job.id, target.name);
          } catch (e) {
            toast({
              title: 'Delete failed',
              description: String(e),
              variant: 'error',
            });
          }
        }}
        onCancel={() => setStemDelete(null)}
      />
    </div>
  );
}

function filename(path: string): string {
  const i = path.lastIndexOf('/');
  return i < 0 ? path : path.slice(i + 1);
}
