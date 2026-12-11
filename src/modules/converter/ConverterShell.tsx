import { useCallback, useEffect, useMemo, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import * as api from './api';
import { Button } from '../../shared/ui/Button';
import { Card, CardHeader } from '../../shared/ui/Card';
import { ConfirmDialog } from '../../shared/ui/ConfirmDialog';
import { EmptyState } from '../../shared/ui/EmptyState';
import { PageCanvas } from '../../shared/ui/PageCanvas';
import { Spinner } from '../../shared/ui/Spinner';
import { HistoryIcon, SlidersIcon, SpeakerIcon } from '../../shared/ui/icons';
import { DropZone } from './DropZone';
import { JobRow } from './JobRow';
import { CompletedRow } from './CompletedRow';
import { ActionPicker } from './ActionPicker';
import { TranscribeOptionsModal } from './TranscribeOptionsModal';

type ShellState =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'no-ffmpeg' }
  | { kind: 'ready'; status: api.ConverterStatus };

/// Top-level shell for the Convert tab.
///
/// State machine:
///   * `loading`  – initial status fetch
///   * `no-ffmpeg` – ffmpeg / ffprobe missing → hint to Settings →
///     Downloads → Install ffmpeg (same install button the downloader
///     uses, so the user only has to do this once for the whole app)
///   * `ready`    – everything wired
///
/// Cross-tab navigation: listens for `stash:navigate { tabId:
/// 'converter', file }` events so other modules (downloader,
/// clipboard) can hand off a freshly produced file. The corresponding
/// out-bound event is dispatched when the user clicks "Separate
/// stems →" — the separator shell already listens for that exact
/// shape.
export function ConverterShell() {
  const [shell, setShell] = useState<ShellState>({ kind: 'loading' });
  const [jobs, setJobs] = useState<api.ConverterJob[]>([]);
  const [pendingFile, setPendingFile] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [busyKind, setBusyKind] = useState<'convert' | 'transcribe' | null>(null);
  const [clearOpen, setClearOpen] = useState(false);
  const [removeTarget, setRemoveTarget] = useState<api.ConverterJob | null>(null);
  const [transcribeOpen, setTranscribeOpen] = useState(false);
  const [lastTranscribeNoteId, setLastTranscribeNoteId] = useState<number | null>(null);

  const refreshStatus = useCallback(() => {
    api
      .status()
      .then((s) =>
        setShell(s.ffmpeg_ready ? { kind: 'ready', status: s } : { kind: 'no-ffmpeg' }),
      )
      .catch((e) => setShell({ kind: 'error', message: String(e) }));
  }, []);

  useEffect(() => {
    refreshStatus();
    api
      .listJobs()
      .then((next) => setJobs(next ?? []))
      .catch(() => undefined);
  }, [refreshStatus]);

  useEffect(() => {
    const off = listen<api.ConverterJob>('converter:job', (e) => {
      setJobs((prev) => upsertJob(prev, e.payload));
    });
    return () => {
      off.then((f) => f()).catch(() => undefined);
    };
  }, []);

  // Cross-module handoff: downloader / clipboard can prime a file by
  // dispatching `stash:navigate { tabId: 'converter', file: '<path>' }`.
  useEffect(() => {
    const onNav = (ev: Event) => {
      const detail = (ev as CustomEvent<{ tabId?: string; file?: string }>).detail;
      if (detail?.tabId !== 'converter' || !detail.file) return;
      setPendingFile(detail.file);
    };
    window.addEventListener('stash:navigate', onNav as EventListener);
    return () => window.removeEventListener('stash:navigate', onNav as EventListener);
  }, []);

  const startConvert = useCallback(
    async (presetId: string) => {
      if (!pendingFile) return;
      setSubmitError(null);
      setBusyKind('convert');
      try {
        await api.run({ inputPath: pendingFile, presetId });
        setPendingFile(null);
      } catch (e) {
        setSubmitError(String(e));
      } finally {
        setBusyKind(null);
      }
    },
    [pendingFile],
  );

  const openTranscribeOptions = useCallback(() => {
    if (!pendingFile) return;
    setLastTranscribeNoteId(null);
    setTranscribeOpen(true);
  }, [pendingFile]);

  const startTranscribe = useCallback(
    (opts: Omit<api.TranscribeArgs, 'inputPath'>) => {
      if (!pendingFile) return;
      // Close the modal immediately — the job row in the queue already
      // surfaces progress, so blocking the dialog until whisper.cpp
      // finishes (can take minutes) leaves the user staring at a
      // disabled "Transcribing…" button with nothing else to do. The
      // backend keeps the promise alive so we still pick up note_id +
      // errors when it resolves.
      const file = pendingFile;
      setSubmitError(null);
      setTranscribeOpen(false);
      setPendingFile(null);
      setLastTranscribeNoteId(null);
      api
        .transcribeToFile({ inputPath: file, ...opts })
        .then((result) => {
          setLastTranscribeNoteId(result.note_id ?? null);
        })
        .catch((e) => {
          setSubmitError(String(e));
        });
    },
    [pendingFile],
  );

  const handoffStems = useCallback(() => {
    if (!pendingFile) return;
    window.dispatchEvent(
      new CustomEvent('stash:navigate', {
        detail: { tabId: 'separator', file: pendingFile },
      }),
    );
    setPendingFile(null);
  }, [pendingFile]);

  const cancelJob = useCallback((id: string) => {
    api.cancel(id).catch((e) => setSubmitError(String(e)));
  }, []);

  /// Two-step removal: a completed convert/transcribe row owns a file
  /// on disk we don't want to nuke without warning, so the X button
  /// stashes the row into `removeTarget` and lets the confirm dialog
  /// drive the actual delete. Failed / cancelled rows never wrote
  /// anything useful, so they go straight through without a dialog.
  const handleRemoveRequest = useCallback((job: api.ConverterJob) => {
    if (job.status === 'completed' && job.output_path) {
      setRemoveTarget(job);
      return;
    }
    setJobs((prev) => prev.filter((j) => j.id !== job.id));
    api.removeJob(job.id, false).catch((e) => setSubmitError(String(e)));
  }, []);

  const confirmRemove = useCallback(async () => {
    if (!removeTarget) return;
    const target = removeTarget;
    setRemoveTarget(null);
    setJobs((prev) => prev.filter((j) => j.id !== target.id));
    try {
      await api.removeJob(target.id, true);
    } catch (e) {
      setSubmitError(String(e));
    }
  }, [removeTarget]);

  const clearAllCompleted = useCallback(async () => {
    try {
      await api.clearCompleted();
      setJobs((prev) =>
        prev.filter((j) => j.status === 'queued' || j.status === 'running'),
      );
    } catch (e) {
      setSubmitError(String(e));
    }
  }, []);

  const active = useMemo(
    () => jobs.filter((j) => j.status === 'queued' || j.status === 'running'),
    [jobs],
  );
  const done = useMemo(
    () =>
      jobs.filter(
        (j) =>
          j.status === 'completed' || j.status === 'failed' || j.status === 'cancelled',
      ),
    [jobs],
  );

  if (shell.kind !== 'ready') {
    return (
      <PageCanvas scroll={false} ariaLabel="Convert">
        <Card
          rounded="card"
          padding="lg"
          className="flex-1 min-h-0 flex items-center justify-center"
        >
          {shell.kind === 'loading' ? (
            <Spinner />
          ) : shell.kind === 'error' ? (
            <div role="alert">
              <EmptyState
                glyph
                icon={<SpeakerIcon size={26} />}
                title="Converter is unavailable"
                description={
                  <>
                    The Stash backend did not answer, so ffmpeg can&apos;t run here.
                    <span className="block mt-2 t-tertiary text-meta break-all">
                      {shell.message}
                    </span>
                  </>
                }
              />
            </div>
          ) : (
            <EmptyState
              glyph
              icon={<SpeakerIcon size={26} />}
              title="ffmpeg is not installed yet"
              description="Open Settings → Downloads → Install ffmpeg. The same binary is reused by the downloader, the stems pipeline and this converter, so it's a one-time install."
            />
          )}
        </Card>
      </PageCanvas>
    );
  }

  const total = active.length + done.length;

  return (
    <PageCanvas scroll={false} ariaLabel="Convert">
      {/* Medium (< 1024 px): Activity stacks below Source/Options and this
          grid scrolls; compact: the canvas scrolls instead. */}
      <div className="flex-1 min-h-0 grid gap-(--sp-gap) grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)] @max-5xl:grid-cols-1 @max-5xl:content-start @max-5xl:overflow-y-auto @max-2xl:flex-none @max-2xl:overflow-visible">
        {/* Left column: source (drop) card, then the options for the
            loaded file. */}
        <div className="min-h-0 flex flex-col gap-(--sp-gap)">
          <Card
            rounded="card"
            padding="lg"
            heading="Source"
            subheading="Convert · extract audio · transcribe · split into stems"
            className="shrink-0"
          >
            <DropZone
              onPick={(p) => {
                setPendingFile(p);
                setSubmitError(null);
              }}
              pendingFile={pendingFile}
            />
            {submitError && (
              <p
                role="alert"
                className="mt-3 text-meta rounded-[var(--r-card-inner)] px-3 py-2 [color:var(--color-danger-fg)] [background:var(--color-danger-bg)]"
              >
                {submitError}
              </p>
            )}
          </Card>

          {pendingFile ? (
            <ActionPicker
              file={pendingFile}
              presets={shell.status.presets}
              onConvert={startConvert}
              onTranscribe={openTranscribeOptions}
              onSeparate={handoffStems}
              onCancel={() => setPendingFile(null)}
              busyKind={busyKind}
            />
          ) : (
            <Card
              rounded="card"
              padding="lg"
              heading="Options"
              subheading="Load a file to see what it can become"
              className="flex-1 min-h-0 flex flex-col @max-5xl:min-h-[18rem] @max-2xl:min-h-0"
            >
              <div className="flex-1 flex items-center justify-center">
                <EmptyState
                  glyph
                  icon={<SlidersIcon size={26} />}
                  title="No file loaded"
                  description={`${shell.status.presets.length} audio and video presets, Whisper transcripts and the Stems handoff — one click each.`}
                />
              </div>
            </Card>
          )}
        </div>

        {/* Right column: queue + finished outputs in one list card. */}
        <Card
          rounded="card"
          padding="none"
          ariaLabel="Conversion activity"
          className="min-h-0 flex flex-col overflow-hidden @max-5xl:min-h-[20rem]"
        >
          <div className="shrink-0 px-(--sp-card) pt-(--sp-card) pb-3">
            <CardHeader
              title="Activity"
              subtitle={
                total === 0
                  ? 'Nothing converted yet'
                  : `${done.length} done${active.length > 0 ? ` · ${active.length} running` : ''}`
              }
              action={
                done.length > 0 ? (
                  <Button size="sm" variant="solid" onClick={() => setClearOpen(true)}>
                    Clear
                  </Button>
                ) : undefined
              }
            />
          </div>
          <div className="flex-1 min-h-0 overflow-y-auto pb-2 flex flex-col gap-3">
            {lastTranscribeNoteId !== null && (
              <div className="mx-2 rounded-[var(--r-card-inner)] px-3 py-2.5 flex items-center gap-3 [background:var(--accent-soft)]">
                <span className="flex-1 min-w-0 t-primary text-body truncate">
                  Transcript saved as a note
                </span>
                <Button
                  size="xs"
                  variant="solid"
                  tone="accent"
                  onClick={() => {
                    window.dispatchEvent(
                      new CustomEvent('stash:navigate', {
                        detail: { tabId: 'notes', noteId: lastTranscribeNoteId },
                      }),
                    );
                    setLastTranscribeNoteId(null);
                  }}
                >
                  Open in Notes
                </Button>
              </div>
            )}
            {total === 0 && lastTranscribeNoteId === null && (
              <div className="flex-1 flex items-center justify-center">
                <EmptyState
                  glyph
                  icon={<HistoryIcon size={26} />}
                  title="No conversions yet"
                  description="Running jobs and finished files show up here. Double-click a file to open it, right-click for more."
                />
              </div>
            )}
            {active.length > 0 && (
              <div className="flex flex-col gap-1">
                <SectionLabel>In progress</SectionLabel>
                <ul className="flex flex-col gap-1" data-testid="converter-active-jobs">
                  {active.map((j) => (
                    <li key={j.id}>
                      <JobRow job={j} onCancel={cancelJob} />
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {done.length > 0 && (
              <div className="flex flex-col gap-1" data-testid="converter-completed-jobs">
                {active.length > 0 && <SectionLabel>Done</SectionLabel>}
                <ul className="flex flex-col gap-0.5">
                  {done.map((j) => (
                    <li key={j.id}>
                      <CompletedRow job={j} onRemove={handleRemoveRequest} />
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </Card>
      </div>

      <ConfirmDialog
        open={clearOpen}
        title={`Clear ${done.length} entr${done.length === 1 ? 'y' : 'ies'}?`}
        description="Removes every completed entry from history and deletes their output files from disk. Active jobs are kept."
        confirmLabel="Clear"
        tone="danger"
        onConfirm={() => {
          setClearOpen(false);
          void clearAllCompleted();
        }}
        onCancel={() => setClearOpen(false)}
      />
      <TranscribeOptionsModal
        open={transcribeOpen && pendingFile !== null}
        filename={pendingFile ? pendingFile.split('/').pop() ?? pendingFile : ''}
        busy={busyKind === 'transcribe'}
        onCancel={() => setTranscribeOpen(false)}
        onConfirm={(opts) => void startTranscribe(opts)}
      />
      <ConfirmDialog
        open={removeTarget !== null}
        title="Delete output file?"
        description={
          removeTarget
            ? `Removes the entry and deletes the output file from disk:\n${removeTarget.output_path}`
            : ''
        }
        confirmLabel="Delete"
        tone="danger"
        onConfirm={() => void confirmRemove()}
        onCancel={() => setRemoveTarget(null)}
      />
    </PageCanvas>
  );
}

function SectionLabel({ children }: { children: string }) {
  return <div className="px-5 pt-1 text-meta t-tertiary">{children}</div>;
}

function upsertJob(
  prev: api.ConverterJob[],
  next: api.ConverterJob,
): api.ConverterJob[] {
  const idx = prev.findIndex((j) => j.id === next.id);
  if (idx < 0) return [...prev, next];
  const copy = prev.slice();
  copy[idx] = next;
  return copy;
}

export default ConverterShell;
