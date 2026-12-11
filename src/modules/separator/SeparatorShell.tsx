import { useCallback, useEffect, useMemo, useState, type KeyboardEvent } from 'react';
import { listen } from '@tauri-apps/api/event';
import * as api from './api';
import { ConfirmDialog } from '../../shared/ui/ConfirmDialog';
import { Button } from '../../shared/ui/Button';
import { Card, CardHeader } from '../../shared/ui/Card';
import { EmptyState } from '../../shared/ui/EmptyState';
import { PageCanvas } from '../../shared/ui/PageCanvas';
import { Spinner } from '../../shared/ui/Spinner';
import { HistoryIcon, WaveformIcon } from '../../shared/ui/icons';
import { DropZone } from './DropZone';
import { JobRow } from './JobRow';
import { CompletedRow } from './CompletedRow';
import { HistoryRow } from './HistoryRow';

type ShellState =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'not-installed' }
  | { kind: 'ready'; status: api.SeparatorStatus };

export function SeparatorShell() {
  const [shell, setShell] = useState<ShellState>({ kind: 'loading' });
  const [jobs, setJobs] = useState<api.SeparatorJob[]>([]);
  const [pendingFile, setPendingFile] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [clearOpen, setClearOpen] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [removeTarget, setRemoveTarget] = useState<api.SeparatorJob | null>(null);

  const refreshStatus = useCallback(() => {
    api
      .status()
      .then((s) => setShell(s.ready ? { kind: 'ready', status: s } : { kind: 'not-installed' }))
      .catch((e) => setShell({ kind: 'error', message: String(e) }));
  }, []);

  useEffect(() => {
    refreshStatus();
    // Pull both the in-memory queue *and* anything sitting on disk from
    // a previous popup process. `scanDisk` already merges the two on
    // the Rust side, so we don't need to dedupe here. If the scan fails
    // (no permissions, missing dir on first launch) we still fall back
    // to the in-memory list so the UI never goes blank. The `?? []`
    // guard keeps test mocks that omit a return value from poisoning
    // `jobs` with `undefined`.
    const apply = (next: api.SeparatorJob[] | undefined) => setJobs(next ?? []);
    api
      .scanDisk()
      .then(apply)
      .catch(() => {
        api
          .listJobs()
          .then(apply)
          .catch(() => undefined);
      });
  }, [refreshStatus]);

  useEffect(() => {
    const offJobP = listen<api.SeparatorJob>('separator:job', (e) => {
      setJobs((prev) => upsertJob(prev, e.payload));
    });
    const offDlP = listen<api.SeparatorDownloadEvent>('separator:download', () => {
      refreshStatus();
    });
    return () => {
      offJobP.then((f) => f()).catch(() => undefined);
      offDlP.then((f) => f()).catch(() => undefined);
    };
  }, [refreshStatus]);

  // Cross-module handoff from `downloader`. The emitter side is wired
  // in CompletedDownloadRow; we listen here so the pre-fill works as
  // soon as both are landed. Detail shape:
  // `{ tabId: 'separator', file: '<absolute path>' }`.
  useEffect(() => {
    const onNav = (ev: Event) => {
      const detail = (ev as CustomEvent<{ tabId?: string; file?: string }>).detail;
      if (detail?.tabId !== 'separator' || !detail.file) return;
      setPendingFile(detail.file);
    };
    window.addEventListener('stash:navigate', onNav as EventListener);
    return () => window.removeEventListener('stash:navigate', onNav as EventListener);
  }, []);

  const startJob = useCallback(
    async (path: string, outputDir?: string) => {
      setSubmitError(null);
      setPendingFile(null);
      try {
        await api.run({ inputPath: path, outputDir });
      } catch (e) {
        setSubmitError(String(e));
      }
    },
    [],
  );

  // When a downloader hand-off arrives while we're already mounted and
  // ready, kick the run automatically. The `pendingFile` only stays
  // around long enough to render once on the DropZone.
  useEffect(() => {
    if (shell.kind !== 'ready' || !pendingFile) return;
    void startJob(pendingFile, shell.status.default_output_dir);
  }, [pendingFile, shell, startJob]);

  const cancelJob = useCallback((id: string) => {
    api.cancel(id).catch((e) => setSubmitError(String(e)));
  }, []);

  const removeJob = useCallback((id: string) => {
    // Optimistic UI removal — the on-disk delete on the Rust side is
    // idempotent and `removeJob` only fails when the id is unknown,
    // in which case the local state was already correct.
    setJobs((prev) => prev.filter((j) => j.id !== id));
    api.removeJob(id).catch((e) => setSubmitError(String(e)));
    // Drop the saved mixer state + chord cache too — keeping them
    // would leak entries for jobs the user already discarded.
    try {
      localStorage.removeItem(`stash:separator:mixer:${id}`);
      localStorage.removeItem(`stash:separator:chords:${id}`);
    } catch {
      // localStorage may be disabled; the leftover key is harmless.
    }
  }, []);

  const clearAllCompleted = useCallback(async () => {
    try {
      await api.clearCompleted();
      setJobs((prev) =>
        prev.filter(
          (j) => j.status === 'queued' || j.status === 'running',
        ),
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

  // The detail card shows the explicitly picked job, falling back to the
  // most recent one (top of the list) so the mixer is never one click away.
  const selected = useMemo(
    () => done.find((j) => j.id === selectedId) ?? done[0] ?? null,
    [done, selectedId],
  );

  const onListKey = useCallback(
    (e: KeyboardEvent<HTMLDivElement>) => {
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      if (done.length === 0) return;
      e.preventDefault();
      const idx = selected ? done.findIndex((j) => j.id === selected.id) : -1;
      const next =
        e.key === 'ArrowDown'
          ? Math.min(done.length - 1, idx + 1)
          : Math.max(0, idx - 1);
      setSelectedId(done[next].id);
    },
    [done, selected],
  );

  if (shell.kind !== 'ready') {
    return (
      <PageCanvas scroll={false} ariaLabel="Stems">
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
                icon={<WaveformIcon size={26} />}
                title="Stem separation is unavailable"
                description={
                  <>
                    The Stash backend did not answer, so the separator can&apos;t run here.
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
              icon={<WaveformIcon size={26} />}
              title="Stem separation is not installed yet"
              description="Open Settings → Separator and download Demucs + BeatNet (~360 MB for 6 stems). The fine-tuned 4-stem models are an optional extra ~320 MB."
            />
          )}
        </Card>
      </PageCanvas>
    );
  }

  const total = active.length + done.length;

  return (
    <PageCanvas scroll={false} ariaLabel="Stems">
      {/* Medium (< 1024 px): list column stacks above the detail card and
          this grid scrolls; compact: the canvas scrolls instead. */}
      <div className="flex-1 min-h-0 grid gap-(--sp-gap) grid-cols-[minmax(360px,420px)_minmax(0,1fr)] @max-5xl:grid-cols-1 @max-5xl:content-start @max-5xl:overflow-y-auto @max-2xl:flex-none @max-2xl:overflow-visible">
        {/* Left column: intake card on top, library list below. */}
        <div className="min-h-0 flex flex-col gap-(--sp-gap)">
          <Card
            rounded="card"
            padding="lg"
            heading="New split"
            subheading="Demucs stems · BPM · beat grid"
            className="shrink-0"
          >
            <DropZone
              onPick={(p) => startJob(p, shell.status.default_output_dir)}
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

          <Card
            rounded="card"
            padding="none"
            ariaLabel="Stems library"
            className="flex-1 min-h-0 flex flex-col overflow-hidden @max-5xl:max-h-[24rem]"
          >
            <div className="shrink-0 px-(--sp-card) pt-(--sp-card) pb-3">
              <CardHeader
                title="Library"
                subtitle={
                  total === 0
                    ? 'Nothing split yet'
                    : `${done.length} done${active.length > 0 ? ` · ${active.length} in progress` : ''}`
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
              {total === 0 && (
                <EmptyState
                  variant="compact"
                  icon={<HistoryIcon size={22} />}
                  title="No stems yet"
                  description="Splits you run land here — pick one to open its mixer."
                  className="my-auto"
                />
              )}
              {active.length > 0 && (
                <div className="flex flex-col gap-1">
                  <SectionLabel>In progress</SectionLabel>
                  <ul className="flex flex-col gap-1" data-testid="separator-active-jobs">
                    {active.map((j) => (
                      <li key={j.id}>
                        <JobRow job={j} onCancel={cancelJob} />
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {done.length > 0 && (
                <div className="flex flex-col gap-1" data-testid="separator-completed-jobs">
                  {active.length > 0 && <SectionLabel>Done</SectionLabel>}
                  <div
                    role="listbox"
                    aria-label="Completed splits"
                    tabIndex={0}
                    onKeyDown={onListKey}
                    className="flex flex-col gap-1 outline-none ring-focus rounded-[var(--r-card-inner)]"
                  >
                    {done.map((j) => (
                      <HistoryRow
                        key={j.id}
                        job={j}
                        active={selected?.id === j.id}
                        onSelect={() => setSelectedId(j.id)}
                        onRemove={() => setRemoveTarget(j)}
                      />
                    ))}
                  </div>
                </div>
              )}
            </div>
          </Card>
        </div>

        {/* Right column: the selected split — source, tempo, stem mixer. */}
        <Card
          rounded="card"
          padding="none"
          ariaLabel="Split details"
          className="min-h-0 flex flex-col overflow-hidden @max-5xl:min-h-[20rem]"
        >
          {selected ? (
            <CompletedRow
              key={selected.id}
              job={selected}
              onRemove={() => setRemoveTarget(selected)}
            />
          ) : (
            <div className="flex-1 flex items-center justify-center">
              <EmptyState
                glyph
                icon={<WaveformIcon size={26} />}
                title={active.length > 0 ? 'Splitting…' : 'Drop a song to split it'}
                description={
                  active.length > 0
                    ? 'The mixer opens here as soon as the first job finishes.'
                    : 'Vocals, drums, bass, guitar, piano and the rest land here as a mixer with tempo, beat grid and chords.'
                }
              />
            </div>
          )}
        </Card>
      </div>

      <ConfirmDialog
        open={clearOpen}
        title={`Clear ${done.length} completed ${done.length === 1 ? 'extraction' : 'extractions'}?`}
        description="Removes every completed entry from history and deletes their stems folders from disk. Active jobs are kept."
        confirmLabel="Clear"
        tone="danger"
        onConfirm={() => {
          setClearOpen(false);
          void clearAllCompleted();
        }}
        onCancel={() => setClearOpen(false)}
      />
      <ConfirmDialog
        open={removeTarget !== null}
        title="Delete this extraction?"
        description={
          removeTarget?.result?.stems_dir
            ? `Removes the entry and deletes the stems folder from disk:\n${removeTarget.result.stems_dir}`
            : 'Removes the entry from history.'
        }
        confirmLabel="Delete"
        tone="danger"
        onConfirm={() => {
          const target = removeTarget;
          setRemoveTarget(null);
          if (target) removeJob(target.id);
        }}
        onCancel={() => setRemoveTarget(null)}
      />
    </PageCanvas>
  );
}

function SectionLabel({ children }: { children: string }) {
  return <div className="px-5 pt-1 text-meta t-tertiary">{children}</div>;
}

function upsertJob(prev: api.SeparatorJob[], next: api.SeparatorJob): api.SeparatorJob[] {
  const idx = prev.findIndex((j) => j.id === next.id);
  if (idx < 0) return [...prev, next];
  const copy = prev.slice();
  copy[idx] = next;
  return copy;
}

export default SeparatorShell;
