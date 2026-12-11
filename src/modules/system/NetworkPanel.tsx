import { useCallback, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Button } from '../../shared/ui/Button';
import { CenterSpinner } from '../../shared/ui/CenterSpinner';
import { EmptyState } from '../../shared/ui/EmptyState';
import { PanelHeader } from '../../shared/ui/PanelHeader';
import { SearchInput } from '../../shared/ui/SearchInput';
import { useToast } from '../../shared/ui/Toast';
import { listConnections, killProcess, type NetConnection } from './api';
import { ConfirmDialog } from '../../shared/ui/ConfirmDialog';
import { usePausedInterval } from './usePausedInterval';
import { PanelError } from './PanelError';

export const NetworkPanel = () => {
  const [rows, setRows] = useState<NetConnection[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [killing, setKilling] = useState<NetConnection | null>(null);
  const { toast } = useToast();

  const refresh = useCallback(() => {
    listConnections().then(setRows).catch((e) => setError(String(e)));
  }, []);

  usePausedInterval(refresh, 5000);

  const filtered = useMemo(() => {
    if (!rows) return null;
    const q = query.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter(
      (r) =>
        r.process.toLowerCase().includes(q) ||
        r.local.toLowerCase().includes(q) ||
        r.remote.toLowerCase().includes(q) ||
        r.state.toLowerCase().includes(q) ||
        String(r.pid) === q,
    );
  }, [rows, query]);

  // Virtualise — active connection counts easily go 300+ on a busy browser
  // session. Rendering that every 5 s is noticeable.
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const ROW_HEIGHT = 36;
  const rowCount = filtered?.length ?? 0;
  const virtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 10,
    // See ProcessesPanel: wrap the default rect observer so jsdom (where
    // ResizeObserver never fires) still sees a non-zero viewport.
    observeElementRect: (instance, cb) => {
      const el = instance.scrollElement as HTMLElement | null;
      if (el) cb({ width: el.clientWidth, height: el.clientHeight });
      if (typeof ResizeObserver === 'undefined' || !el) return () => undefined;
      const ro = new ResizeObserver(() => {
        cb({ width: el.clientWidth, height: el.clientHeight });
      });
      ro.observe(el);
      return () => ro.disconnect();
    },
  });
  const virtualRows = virtualizer.getVirtualItems();

  const confirmKill = useCallback(async () => {
    if (!killing) return;
    const pid = killing.pid;
    const name = killing.process;
    setKilling(null);
    try {
      await killProcess(pid, true);
      toast({ title: 'Process killed', description: `${name} (${pid})`, variant: 'success' });
      refresh();
    } catch (e) {
      toast({ title: 'Error', description: String(e), variant: 'error' });
    }
  }, [killing, refresh, toast]);

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <PanelHeader
        icon={
          <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <path d="M5 12a14 14 0 0 1 14 0M3 8a20 20 0 0 1 18 0M7 16a8 8 0 0 1 10 0" />
            <circle cx="12" cy="20" r="1.2" />
          </svg>
        }
        title="Network"
        description={`All TCP/UDP connections · ${rows ? rows.length : '…'} active · refreshes every 5 s`}
      />

      <SearchInput
        compact
        value={query}
        onChange={setQuery}
        placeholder="Search by process, address, PID, state"
      />

      <div className="flex-1 min-h-0 flex flex-col">
        {error && <PanelError error={error} />}
        {!error && !rows && <CenterSpinner fit="inline" />}
        {filtered && filtered.length === 0 && <EmptyState title="Nothing found" />}
        {filtered && filtered.length > 0 && (
          <>
            <div
              className="grid grid-cols-[1fr_70px_60px_1fr_1fr_110px_80px] @max-2xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_64px] border-b hair py-1.5 t-tertiary text-meta"
              role="row"
            >
              <div className="px-3">Process</div>
              <div className="px-2 @max-2xl:hidden">PID</div>
              <div className="px-2 @max-2xl:hidden">Proto</div>
              <div className="px-2 @max-2xl:hidden">Local</div>
              <div className="px-2">Remote</div>
              <div className="px-2 @max-2xl:hidden">State</div>
              <div />
            </div>
            <div
              ref={scrollRef}
              className="flex-1 min-h-0 overflow-auto"
              role="table"
              aria-rowcount={rowCount}
            >
              <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
                {virtualRows.map((vrow) => {
                  const r = filtered[vrow.index];
                  return (
                    <div
                      key={`${r.pid}-${r.local}-${r.remote}-${vrow.index}`}
                      role="row"
                      className="grid grid-cols-[1fr_70px_60px_1fr_1fr_110px_80px] @max-2xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_64px] items-center border-t hair hover:[background:var(--bg-hover)] text-meta absolute inset-x-0"
                      style={{
                        transform: `translateY(${vrow.start}px)`,
                        height: ROW_HEIGHT,
                      }}
                    >
                      <div className="px-3 t-primary truncate">{r.process}</div>
                      <div className="px-2 tabular-nums t-tertiary @max-2xl:hidden">{r.pid}</div>
                      <div className="px-2 t-secondary @max-2xl:hidden">{r.protocol}</div>
                      <div className="px-2 t-secondary truncate @max-2xl:hidden" title={r.local}>{r.local}</div>
                      <div className="px-2 t-secondary truncate" title={r.remote}>{r.remote || '—'}</div>
                      <div className="px-2 t-tertiary truncate @max-2xl:hidden">{r.state || '—'}</div>
                      <div className="px-2 flex items-center justify-end">
                        <Button
                          size="sm"
                          variant="soft"
                          tone="danger"
                          onClick={() => setKilling(r)}
                          disabled={r.pid <= 1}
                          title="Kill process"
                        >
                          Kill
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </>
        )}
      </div>

      <ConfirmDialog
        open={killing !== null}
        title="Kill process?"
        description={
          killing
            ? `${killing.process} (PID ${killing.pid}) — SIGKILL. Active connections will be terminated.`
            : undefined
        }
        confirmLabel="Force quit"
        tone="danger"
        onConfirm={confirmKill}
        onCancel={() => setKilling(null)}
      />
    </div>
  );
};
