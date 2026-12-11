import { useCallback, useMemo, useState } from 'react';
import { Badge } from '../../shared/ui/Badge';
import { useAsync } from '../../shared/hooks/useAsync';
import { Button } from '../../shared/ui/Button';
import { CenterSpinner } from '../../shared/ui/CenterSpinner';
import { ConfirmDialog } from '../../shared/ui/ConfirmDialog';
import { EmptyState } from '../../shared/ui/EmptyState';
import { ListItemRow } from '../../shared/ui/ListItemRow';
import { PanelHeader } from '../../shared/ui/PanelHeader';
import { RevealButton } from '../../shared/ui/RevealButton';
import { useToast } from '../../shared/ui/Toast';
import { listPrivacy, trashPath, type PrivacyItem } from './api';
import { formatBytes } from './format';
import { PanelError } from './PanelError';

export const PrivacyPanel = () => {
  const { data: items, error, reload: refresh } = useAsync(listPrivacy);
  const [pending, setPending] = useState<PrivacyItem | null>(null);
  const { toast } = useToast();

  const total = useMemo(
    () => (items ?? []).reduce((a, i) => a + i.size_bytes, 0),
    [items],
  );

  const confirm = useCallback(async () => {
    if (!pending) return;
    const p = pending;
    setPending(null);
    try {
      await trashPath(p.path);
      toast({
        title: 'Moved to trash',
        description: `${p.label} · ${formatBytes(p.size_bytes)}`,
        variant: 'success',
      });
      refresh();
    } catch (e) {
      toast({ title: 'Error', description: String(e), variant: 'error' });
    }
  }, [pending, refresh, toast]);

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <PanelHeader
        icon={
          <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <path d="M12 2 4 5v6c0 5 3.5 9 8 11 4.5-2 8-6 8-11V5z" />
          </svg>
        }
        title="Privacy"
        description="Browser history, Recent Items, QuickLook, shell history."
        trailing={
          <div className="t-primary tabular-nums text-title font-semibold">
            {formatBytes(total)}
          </div>
        }
      />

      <div className="flex-1 min-h-0 overflow-auto">
        {error && <PanelError error={error} />}
        {!error && !items && <CenterSpinner />}
        {items && items.length === 0 && <EmptyState title="Nothing found" />}
        {items && items.length > 0 && (
          <ul className="flex flex-col gap-0.5 py-1">
            {items.map((i) => {
              return (
                <ListItemRow
                  key={i.path}
                  className="hover:[background:var(--bg-hover)]"
                  title={
                    <span className="flex items-center gap-2">
                      <span className="truncate">{i.label}</span>
                      <Badge tone="neutral" className="shrink-0 font-normal">
                        {i.category}
                      </Badge>
                    </span>
                  }
                  meta={<span title={i.path}>{i.path}</span>}
                  trailing={
                    <>
                      <div className="t-primary tabular-nums shrink-0">{formatBytes(i.size_bytes)}</div>
                      <RevealButton path={i.path} />
                      <Button size="sm" variant="soft" tone="danger" onClick={() => setPending(i)}>
                        Trash
                      </Button>
                    </>
                  }
                />
              );
            })}
          </ul>
        )}
      </div>

      <ConfirmDialog
        open={pending !== null}
        title="Delete activity trail?"
        description={
          pending
            ? `${pending.label} — ${pending.path}\n\nWill be moved to trash. Some apps will recreate the file automatically on next launch.`
            : undefined
        }
        confirmLabel="Trash"
        tone="danger"
        onConfirm={confirm}
        onCancel={() => setPending(null)}
      />
    </div>
  );
};
