import type { ReactNode } from 'react';

type PanelHeaderProps = {
  /// SVG glyph rendered inside a 44 px accent circle (`--accent-soft` fill,
  /// accent glyph, forced to 20 px). Stroke should be `currentColor`.
  icon: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  /// Right-aligned slot for the "total size + refresh" controls, laid out
  /// as one horizontal row (`items-center gap-3`).
  trailing?: ReactNode;
  /// Extra content rendered to the right of the description area but before
  /// `trailing` — used by DiskHogsPanel for its inline SegmentedControl.
  inlineRight?: ReactNode;
};

/// Header row of a list-shaped panel card (System → Caches, NodeModules,
/// DiskHogs, SmartScan, LargeFiles, TrashBins, Duplicates, Privacy, …).
/// Bento style: it sits at the top of the panel's card — no hairline, no
/// colour wash; glyph in a 44 px accent circle, `text-title` title, muted
/// caption, and the trailing controls in one horizontal row on the right.
export const PanelHeader = ({
  icon,
  title,
  description,
  trailing,
  inlineRight,
}: PanelHeaderProps) => (
  <header className="shrink-0 px-(--sp-card) pt-(--sp-card) pb-4">
    <div className="flex items-center gap-4">
      <div
        aria-hidden
        className="w-11 h-11 rounded-full inline-flex items-center justify-center shrink-0 accent-fg [background:var(--accent-soft)] [&>svg]:w-5 [&>svg]:h-5"
      >
        {icon}
      </div>
      <div className="flex-1 min-w-0">
        <div className="t-primary text-title font-semibold">{title}</div>
        {description && <div className="t-tertiary text-body truncate">{description}</div>}
      </div>
      {inlineRight}
      {trailing && <div className="flex items-center gap-3 shrink-0">{trailing}</div>}
    </div>
  </header>
);
