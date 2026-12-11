import { useCallback, useState } from 'react';
import { ConfirmDialog } from '../../shared/ui/ConfirmDialog';
import { CardGrid, PageCanvas } from '../../shared/ui/PageCanvas';
import { useToast } from '../../shared/ui/Toast';
import {
  emptyMemoryPressure,
  flushDns,
  lockScreen,
  reindexSpotlight,
  sleepNow,
} from './api';

type Action = {
  id: string;
  label: string;
  hint: string;
  glyph: string;
  run: () => Promise<void>;
  /// Destructive enough to warrant a confirm step before firing.
  confirm?: { title: string; description: string };
};

/// Bento action tile: glyph circle top-left, a round "run" chip top-right,
/// the action name + command caption at the bottom.
const ActionTile = ({ a, onRun }: { a: Action; onRun: (a: Action) => void }) => (
  <button
    type="button"
    onClick={() => onRun(a)}
    className="group relative text-left rounded-[var(--r-card)] p-(--sp-card) min-h-[156px] flex flex-col justify-between gap-6 ring-focus transition-colors motion-reduce:transition-none [background:var(--bg-pane)] hover:[background:var(--bg-elev)] active:translate-y-[0.5px]"
  >
    <div className="flex items-start justify-between">
      <div
        aria-hidden
        className="shrink-0 w-11 h-11 rounded-full inline-flex items-center justify-center accent-fg [background:var(--accent-soft)]"
      >
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <path d={a.glyph} />
        </svg>
      </div>
      <span
        aria-hidden
        className="w-9 h-9 rounded-full inline-flex items-center justify-center t-secondary [background:var(--bg-elev)] group-hover:[background:var(--stash-accent)] group-hover:[color:var(--accent-fg)] transition-colors motion-reduce:transition-none"
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M7 17 17 7M8 7h9v9" />
        </svg>
      </span>
    </div>
    <div className="min-w-0">
      <div className="t-primary text-title font-medium truncate">{a.label}</div>
      <div className="t-tertiary text-meta truncate">{a.hint}</div>
    </div>
  </button>
);

export const QuickActionsPanel = () => {
  const { toast } = useToast();
  const [confirmFor, setConfirmFor] = useState<Action | null>(null);

  const execute = useCallback(
    async (a: Action) => {
      setConfirmFor(null);
      try {
        await a.run();
        toast({ title: a.label, description: 'Done', variant: 'success' });
      } catch (e) {
        toast({ title: a.label, description: String(e), variant: 'error' });
      }
    },
    [toast],
  );

  const onRun = useCallback(
    (a: Action) => {
      if (a.confirm) setConfirmFor(a);
      else execute(a);
    },
    [execute],
  );

  const actions: Action[] = [
    {
      id: 'sleep',
      label: 'Sleep Mac',
      hint: 'pmset sleepnow',
      glyph: 'M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z',
      run: sleepNow,
    },
    {
      id: 'lock',
      label: 'Lock screen',
      hint: 'CGSession -suspend',
      glyph: 'M12 11V7a3 3 0 1 1 6 0v4M8 11h12v10H8z',
      run: lockScreen,
    },
    {
      id: 'purge',
      label: 'Free RAM (purge)',
      hint: 'Prompts for admin password',
      glyph: 'M5 12a7 7 0 1 1 14 0M5 12l-2 2M19 12l2 2M12 5V3',
      run: emptyMemoryPressure,
      confirm: {
        title: 'Free inactive RAM?',
        description:
          'macOS will show a standard authorization prompt — enter your admin password and `purge` will run.',
      },
    },
    {
      id: 'dns',
      label: 'Flush DNS cache',
      hint: 'dscacheutil + mDNSResponder',
      glyph: 'M4 12h16M12 4v16M6 6l12 12M18 6L6 18',
      run: flushDns,
    },
    {
      id: 'spotlight',
      label: 'Reindex Spotlight',
      hint: 'mdutil -E /',
      glyph: 'M11 3a8 8 0 1 1-5.66 13.66l-3 3M11 3a8 8 0 0 1 8 8',
      run: reindexSpotlight,
      confirm: {
        title: 'Reindex Spotlight?',
        description:
          'Spotlight will rebuild the index on «/» in the background. Search may be slow for a few minutes.',
      },
    },
  ];

  return (
    <PageCanvas
      title="Quick actions"
      subtitle="System commands in one click — with confirmation for destructive ones."
    >
      <CardGrid minItem={260}>
        {actions.map((a) => (
          <ActionTile key={a.id} a={a} onRun={onRun} />
        ))}
      </CardGrid>

      <ConfirmDialog
        open={confirmFor !== null}
        title={confirmFor?.confirm?.title ?? ''}
        description={confirmFor?.confirm?.description}
        confirmLabel="Run"
        tone="danger"
        onConfirm={() => confirmFor && execute(confirmFor)}
        onCancel={() => setConfirmFor(null)}
      />
    </PageCanvas>
  );
};
