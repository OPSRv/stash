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
/// Compact container tier (`@max-2xl`, < 672 px): the row wraps — glyph +
/// title on the first line, `inlineRight` and `trailing` each on their own
/// full-width line below (they wrap internally too).
export const PanelHeader = ({
  icon,
  title,
  description,
  trailing,
  inlineRight,
}: PanelHeaderProps) => (
  <header className="shrink-0 px-(--sp-card) pt-(--sp-card) pb-4">
    <div className="flex items-center gap-4 @max-2xl:flex-wrap @max-2xl:gap-y-3">
      <div
        aria-hidden
        className="w-11 h-11 rounded-full inline-flex items-center justify-center shrink-0 accent-fg [background:var(--accent-soft)] [&>svg]:w-5 [&>svg]:h-5"
      >
        {icon}
      </div>
      {/* Compact: claims the rest of the first line (row width minus the
          44 px glyph and 16 px gap), pushing the controls below. */}
      <div className="flex-1 min-w-0 @max-2xl:min-w-[calc(100%-60px)]">
        <div className="t-primary text-title font-semibold">{title}</div>
        {description && <div className="t-tertiary text-body truncate">{description}</div>}
      </div>
      {inlineRight != null && (
        // `contents` keeps the desktop row identical; compact gives it a line.
        <div className="contents @max-2xl:flex @max-2xl:w-full @max-2xl:min-w-0">{inlineRight}</div>
      )}
      {trailing && (
        <div className="flex items-center gap-3 shrink-0 @max-2xl:w-full @max-2xl:shrink @max-2xl:min-w-0 @max-2xl:flex-wrap">
          {trailing}
        </div>
      )}
    </div>
  </header>
);
