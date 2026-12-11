import type { NavItem } from './SystemShell';

/// Rich "coming soon" state for un-implemented sub-tabs — a flat card with
/// the tile's glyph in an accent circle, matching the sidebar NavTile.
export const PlaceholderPanel = ({ item }: { item: NavItem }) => (
  <div className="flex-1 min-h-0 overflow-auto p-6">
    <div className="relative overflow-hidden rounded-[var(--r-card)] p-6 flex items-center gap-4 [background:var(--bg-pane)]">
      <div
        aria-hidden
        className="w-16 h-16 rounded-full inline-flex items-center justify-center relative accent-fg [background:var(--accent-soft)]"
      >
        <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <path d={item.glyph} />
        </svg>
      </div>
      <div className="relative flex-1">
        <div className="t-primary text-title font-semibold">{item.label}</div>
        <div className="t-secondary text-body">{item.hint}</div>
        <div className="mt-2 inline-flex items-center gap-1.5 t-tertiary text-meta">
          <span className="w-1.5 h-1.5 rounded-full [background:var(--stash-accent)]" />
          In development — see SYSTEM_MODULE.md
        </div>
      </div>
    </div>
  </div>
);
