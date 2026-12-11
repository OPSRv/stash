import { EmptyState } from '../../../shared/ui/EmptyState';

/// Failure state for the Settings-hosted Telegram panels: a compact glyph
/// empty state on an inner surface, so a dead backend never leaves a bare
/// titled card with nothing under it.
export const PanelUnavailable = ({ title, error }: { title: string; error: string }) => (
  <div className="mt-2 rounded-[var(--r-card-inner)] [background:var(--bg-elev)]">
    <EmptyState
      variant="compact"
      glyph
      icon={
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <path d="M21.5 4.5 2.5 11.5l6 2m13-9-10 14-3-5m13-9-10 7" />
        </svg>
      }
      title={title}
      description={error}
    />
  </div>
);
