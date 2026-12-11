import { useCallback, useEffect, useMemo, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import { Button } from '../../shared/ui/Button';
import { ProgressBar } from '../../shared/ui/ProgressBar';
import { Badge } from '../../shared/ui/Badge';
import { EmptyState } from '../../shared/ui/EmptyState';
import { TrashIcon, WaveformIcon } from '../../shared/ui/icons';
import { useToast } from '../../shared/ui/Toast';
import {
  type DownloadEvent,
  type ModelRow,
  whisperDeleteModel,
  whisperDownloadModel,
  whisperListModels,
  whisperSetActive,
} from './api';

const formatMB = (bytes: number): string => {
  if (bytes >= 1_000_000_000) return `${(bytes / 1_000_000_000).toFixed(1)} GB`;
  if (bytes >= 1_000_000) return `${Math.round(bytes / 1_000_000)} MB`;
  return `${Math.round(bytes / 1000)} KB`;
};

const accuracyLabel = (a: number): string =>
  ['', 'basic', 'fair', 'good', 'very good', 'best'][a] ?? `tier ${a}`;

const speedLabel = (rt: number): string => {
  if (rt >= 8) return 'Blazing';
  if (rt >= 3) return 'Fast';
  if (rt >= 1.5) return 'Moderate';
  if (rt >= 0.7) return 'Slow';
  return 'Very slow';
};

const speedDetail = (rt: number): string => {
  const secs = 60 / rt;
  if (secs < 60) return `~${Math.round(secs)} s per minute of audio`;
  const mins = secs / 60;
  return `~${mins.toFixed(1)} min per minute of audio`;
};

type Props = {
  /** When `false`, the component pauses all its subscriptions — used inside
   *  tabbed settings panels so the list doesn't listen when the user is on
   *  a different tab. Defaults to `true`. */
  active?: boolean;
};

/** Pure list of Whisper models with download/use/delete actions. Renders no
 *  chrome of its own so it can be embedded in a settings section, a modal,
 *  or anywhere a panel is appropriate. */
export const WhisperModelList = ({ active = true }: Props) => {
  const [rows, setRows] = useState<ModelRow[]>([]);
  const [downloading, setDownloading] = useState<
    Record<string, { received: number; total: number } | undefined>
  >({});
  const [loadFailed, setLoadFailed] = useState(false);
  const { toast } = useToast();

  const reload = useCallback(async () => {
    const fresh = await whisperListModels();
    setRows(fresh);
  }, []);

  useEffect(() => {
    if (!active) return;
    reload()
      .then(() => setLoadFailed(false))
      .catch((e) => {
        setLoadFailed(true);
        toast({ title: 'Couldn\u2019t list models', description: String(e), variant: 'error' });
      });
  }, [active, reload, toast]);

  useEffect(() => {
    if (!active) return;
    let unlisten: (() => void) | null = null;
    listen<DownloadEvent>('whisper:download', (ev) => {
      const p = ev.payload;
      setDownloading((prev) => {
        if (p.done) {
          const { [p.id]: _gone, ...rest } = prev;
          return rest;
        }
        return { ...prev, [p.id]: { received: p.received, total: p.total } };
      });
      if (p.done) void reload();
    }).then((u) => {
      unlisten = u;
    });
    return () => {
      unlisten?.();
    };
  }, [active, reload]);

  const download = async (id: string) => {
    setDownloading((prev) => ({ ...prev, [id]: { received: 0, total: 0 } }));
    try {
      await whisperDownloadModel(id);
      toast({ title: 'Model downloaded', description: id, variant: 'success' });
    } catch (e) {
      setDownloading((prev) => {
        const { [id]: _gone, ...rest } = prev;
        return rest;
      });
      toast({ title: 'Download failed', description: String(e), variant: 'error' });
    }
  };

  const useModel = async (id: string) => {
    try {
      await whisperSetActive(id);
      toast({ title: 'Active model set', description: id, variant: 'success' });
      await reload();
    } catch (e) {
      toast({ title: 'Couldn\u2019t activate', description: String(e), variant: 'error' });
    }
  };

  const remove = async (id: string) => {
    try {
      await whisperDeleteModel(id);
      const wasActive = rows.find((r) => r.id === id)?.active;
      if (wasActive) await whisperSetActive(null);
      await reload();
    } catch (e) {
      toast({ title: 'Couldn\u2019t delete', description: String(e), variant: 'error' });
    }
  };

  const { multi, english } = useMemo(() => {
    const bySize = (a: ModelRow, b: ModelRow) => a.size_bytes - b.size_bytes;
    return {
      multi: rows.filter((r) => r.language !== 'en').sort(bySize),
      english: rows.filter((r) => r.language === 'en').sort(bySize),
    };
  }, [rows]);
  const activeRow = rows.find((r) => r.active) ?? null;
  const downloadedRows = rows.filter((r) => r.downloaded);
  const diskBytes = downloadedRows.reduce((sum, r) => sum + r.size_bytes, 0);

  const renderRow = (row: ModelRow) => {
    const prog = downloading[row.id];
    const inFlight = Boolean(prog);
    const progress = prog && prog.total > 0 ? prog.received / prog.total : 0;
    return (
      <li
        key={row.id}
        className={`px-4 py-3.5 rounded-[var(--r-card-inner)] flex items-center gap-4 @max-2xl:flex-wrap @max-2xl:gap-y-3 ${
          row.active
            ? '[background:var(--accent-soft)]'
            : '[background:var(--bg-elev)]'
        }`}
        data-testid={`model-row-${row.id}`}
      >
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="t-primary text-body font-semibold">{row.label}</span>
            {row.recommended_intel && <Badge tone="accent">Recommended</Badge>}
            {row.active && <Badge tone="success">Active</Badge>}
            {row.quantized && <Badge tone="neutral">q5</Badge>}
          </div>
          <div className="t-tertiary text-meta mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5">
            <span className="t-secondary font-medium tabular-nums">{formatMB(row.size_bytes)}</span>
            <span>RAM ~{(row.ram_mb / 1024).toFixed(1)} GB</span>
            <span>
              {speedLabel(row.realtime_intel_2018)} ({speedDetail(row.realtime_intel_2018)})
            </span>
            <span>Accuracy: {accuracyLabel(row.accuracy)}</span>
          </div>
          {inFlight && (
            <div className="mt-2.5">
              <ProgressBar value={progress} size="sm" ariaLabel={`Downloading ${row.label}`} />
              <span className="t-tertiary text-meta mt-1 block tabular-nums">
                {formatMB(prog!.received)} / {formatMB(prog!.total || row.size_bytes)}
              </span>
            </div>
          )}
        </div>
        <div className="shrink-0 flex items-center gap-1.5 @max-2xl:w-full @max-2xl:justify-end">
          {row.downloaded ? (
            <>
              {!row.active && (
                <Button
                  size="sm"
                  variant="solid"
                  tone="accent"
                  onClick={() => useModel(row.id)}
                  data-testid={`model-use-${row.id}`}
                >
                  Use
                </Button>
              )}
              <Button
                size="sm"
                variant="ghost"
                tone="danger"
                onClick={() => remove(row.id)}
                leadingIcon={<TrashIcon size={12} />}
                data-testid={`model-delete-${row.id}`}
              >
                Delete
              </Button>
            </>
          ) : (
            <Button
              size="sm"
              variant="soft"
              tone="accent"
              onClick={() => download(row.id)}
              disabled={inFlight}
              data-testid={`model-download-${row.id}`}
            >
              {inFlight ? 'Downloading…' : 'Download'}
            </Button>
          )}
        </div>
      </li>
    );
  };

  if (rows.length === 0) {
    return (
      <div className="rounded-[var(--r-card-inner)] [background:var(--bg-elev)]">
        <EmptyState
          variant="compact"
          glyph
          icon={<WaveformIcon size={24} />}
          title={loadFailed ? 'Models unavailable' : 'Loading models…'}
          description={
            loadFailed ? 'The Whisper model catalog could not be read.' : undefined
          }
        />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      {/* Summary tiles: what is in use and what it costs on disk. */}
      <div className="grid grid-cols-2 gap-2 @max-2xl:grid-cols-1">
        <div className="px-4 py-3.5 rounded-[var(--r-card-inner)] [background:var(--bg-elev)] min-w-0">
          <div className="t-tertiary text-meta">Active model</div>
          <div className="mt-1 t-primary text-heading font-semibold truncate">
            {activeRow ? activeRow.label : 'None'}
          </div>
          <div className="t-tertiary text-meta truncate">
            {activeRow
              ? `${activeRow.language === 'en' ? 'English-only' : 'Multilingual'} · ${speedLabel(activeRow.realtime_intel_2018)}`
              : 'Download a model, then press Use'}
          </div>
        </div>
        <div className="px-4 py-3.5 rounded-[var(--r-card-inner)] [background:var(--bg-elev)] min-w-0">
          <div className="t-tertiary text-meta">On disk</div>
          <div className="t-primary text-display tabular-nums">
            {diskBytes > 0 ? formatMB(diskBytes) : '0 MB'}
          </div>
          <div className="t-tertiary text-meta">
            {downloadedRows.length} of {rows.length} models downloaded
          </div>
        </div>
      </div>

      {multi.length > 0 && (
        <section aria-label="Multilingual models" className="flex flex-col gap-2">
          <div className="stash-section-label px-1">Multilingual</div>
          <ul className="flex flex-col gap-2">{multi.map(renderRow)}</ul>
        </section>
      )}
      {english.length > 0 && (
        <section aria-label="English-only models" className="flex flex-col gap-2">
          <div className="stash-section-label px-1">English-only — won't transcribe Ukrainian</div>
          <ul className="flex flex-col gap-2">{english.map(renderRow)}</ul>
        </section>
      )}
    </div>
  );
};
