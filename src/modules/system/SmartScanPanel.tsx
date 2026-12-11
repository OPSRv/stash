import { useCallback, useEffect, useMemo, useState } from 'react';
import { Button } from '../../shared/ui/Button';
import { Checkbox } from '../../shared/ui/Checkbox';
import { PanelHeader } from '../../shared/ui/PanelHeader';
import { Spinner } from '../../shared/ui/Spinner';
import { useToast } from '../../shared/ui/Toast';
import {
  deleteTmSnapshot,
  deleteUnavailableSimulators,
  dockerPrune,
  dockerStatus,
  emptyTrash,
  listCaches,
  listIosBackups,
  listScreenshots,
  listTmSnapshots,
  listXcodeSimulators,
  trashPath,
} from './api';
import { formatBytes } from './format';

type Bucket = {
  id: string;
  label: string;
  description: string;
  size: number;
  runClean: () => Promise<number /* freed */>;
  enabled: boolean;
  selected: boolean;
};

const SCREENSHOTS_OLDER_THAN_DAYS = 30;

export const SmartScanPanel = () => {
  const [buckets, setBuckets] = useState<Bucket[] | null>(null);
  const [scanning, setScanning] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const { toast } = useToast();

  const scan = useCallback(async () => {
    setScanning(true);
    try {
      const [caches, screenshots, tmSnaps, sims, docker] = await Promise.all([
        listCaches().catch(() => []),
        listScreenshots().catch(() => []),
        listTmSnapshots().catch(() => []),
        listXcodeSimulators().catch(() => []),
        dockerStatus().catch(() => null),
      ]);

      // Old screenshots only (>30d) — don't nuke yesterday's screenshot.
      const cutoff = Math.floor(Date.now() / 1000) - SCREENSHOTS_OLDER_THAN_DAYS * 86400;
      const oldShots = screenshots.filter((s) => s.created_secs && s.created_secs < cutoff);
      const unavailableSims = sims.filter((s) => !s.available);

      const cachesTotal = caches.reduce((a, c) => a + c.size_bytes, 0);
      const shotsTotal = oldShots.reduce((a, s) => a + s.size_bytes, 0);
      const simsTotal = unavailableSims.reduce((a, s) => a + s.size_bytes, 0);
      const dockerReclaimable =
        docker?.running
          ? docker.items.reduce((a, i) => a + i.reclaimable_bytes, 0)
          : 0;
      // iOS backups — surface but DON'T auto-clean (each backup is 10–50 GB
      // and personal; we show the number but the user clicks the dedicated
      // panel to inspect/delete).
      const iosTotal = await listIosBackups()
        .then((xs) => xs.reduce((a, i) => a + i.size_bytes, 0))
        .catch(() => 0);

      const next: Bucket[] = [
        {
          id: 'caches',
          label: 'Caches',
          description: `${caches.length} categories: Xcode, npm, pnpm, Yarn, browsers…`,
          size: cachesTotal,
          enabled: cachesTotal > 0,
          selected: cachesTotal > 0,
          runClean: async () => {
            let freed = 0;
            for (const c of caches) {
              try {
                await trashPath(c.path);
                freed += c.size_bytes;
              } catch {
                /* skip */
              }
            }
            return freed;
          },
        },
        {
          id: 'screenshots',
          label: `Screenshots older than ${SCREENSHOTS_OLDER_THAN_DAYS} days`,
          description: `${oldShots.length} files on Desktop`,
          size: shotsTotal,
          enabled: shotsTotal > 0,
          selected: shotsTotal > 0,
          runClean: async () => {
            let freed = 0;
            for (const s of oldShots) {
              try {
                await trashPath(s.path);
                freed += s.size_bytes;
              } catch {
                /* skip */
              }
            }
            return freed;
          },
        },
        {
          id: 'tm',
          label: 'Local Time Machine snapshots',
          description: `${tmSnaps.length} snapshots taking up SSD space`,
          size: 0, // tmutil does not report size; determined after cleanup
          enabled: tmSnaps.length > 0,
          selected: tmSnaps.length > 0,
          runClean: async () => {
            for (const s of tmSnaps) {
              try {
                await deleteTmSnapshot(s.name);
              } catch {
                /* skip */
              }
            }
            return 0;
          },
        },
        {
          id: 'sims',
          label: 'Unavailable Xcode simulators',
          description: `${unavailableSims.length} simulators without SDK`,
          size: simsTotal,
          enabled: unavailableSims.length > 0,
          selected: unavailableSims.length > 0,
          runClean: async () => {
            try {
              await deleteUnavailableSimulators();
              return simsTotal;
            } catch {
              return 0;
            }
          },
        },
        {
          id: 'trash',
          label: 'Empty trash',
          description: 'All volumes · irreversible',
          size: 0, // unknown upfront (Finder calculates on demand)
          enabled: true,
          selected: false,
          runClean: async () => {
            try {
              await emptyTrash();
              return 0;
            } catch {
              return 0;
            }
          },
        },
      ];
      if (docker?.running && dockerReclaimable > 0) {
        next.push({
          id: 'docker',
          label: 'Docker unused',
          description: 'Images, containers, volumes, build cache',
          size: dockerReclaimable,
          enabled: true,
          selected: true,
          runClean: async () => {
            try {
              const r = await dockerPrune();
              return r.reclaimed_bytes;
            } catch {
              return 0;
            }
          },
        });
      }
      if (iosTotal > 0) {
        next.push({
          id: 'ios-note',
          label: `iOS backups: ${formatBytes(iosTotal)}`,
          description: 'Open the "Disk hogs" tab to selectively delete backups',
          size: 0,
          enabled: false,
          selected: false,
          runClean: async () => 0,
        });
      }
      setBuckets(next);
    } finally {
      setScanning(false);
    }
  }, []);

  useEffect(() => {
    scan();
  }, [scan]);

  const toggle = (id: string) =>
    setBuckets((prev) =>
      prev ? prev.map((b) => (b.id === id ? { ...b, selected: !b.selected } : b)) : prev,
    );

  const totalSelected = useMemo(
    () => (buckets ?? []).filter((b) => b.selected).reduce((a, b) => a + b.size, 0),
    [buckets],
  );
  const selectedCount = (buckets ?? []).filter((b) => b.selected).length;

  const cleanAll = useCallback(async () => {
    if (!buckets) return;
    const targets = buckets.filter((b) => b.selected && b.enabled);
    setCleaning(true);
    setProgress({ done: 0, total: targets.length });
    let freed = 0;
    for (let i = 0; i < targets.length; i += 1) {
      try {
        freed += await targets[i].runClean();
      } catch {
        /* skip */
      }
      setProgress({ done: i + 1, total: targets.length });
    }
    setProgress(null);
    setCleaning(false);
    toast({
      title: `Cleaned ${targets.length} categories`,
      description: `Freed approximately ${formatBytes(freed)}`,
      variant: 'success',
    });
    scan();
  }, [buckets, scan, toast]);

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <PanelHeader
        icon={
          <svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <path d="M13 2 4 14h7l-1 8 9-12h-7z" />
          </svg>
        }
        title="Smart clean"
        description="One click — scans everything cleanable and trashes it together."
        trailing={
          <div className="text-right">
            <div className="t-tertiary text-meta uppercase tracking-wider">
              Selected
            </div>
            <div className="t-primary text-title font-semibold tabular-nums">
              {formatBytes(totalSelected)}
            </div>
            <div className="t-tertiary text-meta">{selectedCount} categories</div>
          </div>
        }
      />

      <div className="flex-1 min-h-0 overflow-auto p-4 space-y-2">
        {scanning && !buckets && (
          <div className="flex flex-col items-center justify-center h-full gap-2">
            <Spinner />
            <div className="t-tertiary text-meta">
              Scanning macOS junk…
            </div>
          </div>
        )}
        {buckets && buckets.map((b) => (
          <button
            key={b.id}
            type="button"
            disabled={!b.enabled}
            onClick={() => toggle(b.id)}
            className={`w-full text-left rounded-[var(--r-card)] p-3 flex items-center gap-3 transition-colors ${
              b.selected
                ? '[background:var(--bg-pane)] [box-shadow:inset_0_0_0_1px_var(--accent-soft)]'
                : '[background:var(--bg-pane)]'
            } ${b.enabled ? 'hover:[background:var(--bg-elev)]' : 'opacity-60 cursor-default'}`}
          >
            <span onClick={(e) => e.stopPropagation()} className="shrink-0">
              <Checkbox
                size="sm"
                checked={b.selected}
                onChange={() => toggle(b.id)}
                disabled={!b.enabled}
                ariaLabel={b.label}
              />
            </span>
            <div className="min-w-0 flex-1">
              <div className="t-primary text-body font-semibold">{b.label}</div>
              <div className="t-tertiary text-meta truncate">{b.description}</div>
            </div>
            {b.size > 0 && (
              <div className="t-primary tabular-nums font-semibold">
                {formatBytes(b.size)}
              </div>
            )}
          </button>
        ))}
      </div>

      <div className="px-4 py-3 border-t hair flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <Button size="sm" variant="ghost" onClick={scan} disabled={scanning || cleaning}>
          Rescan
        </Button>
        {progress ? (
          <span className="t-tertiary text-meta tabular-nums">
            Cleaning {progress.done} of {progress.total}…
          </span>
        ) : (
          <Button
            size="md"
            variant="solid"
            tone="accent"
            disabled={selectedCount === 0 || cleaning}
            loading={cleaning}
            onClick={cleanAll}
          >
            Clean selected
          </Button>
        )}
      </div>
    </div>
  );
};
