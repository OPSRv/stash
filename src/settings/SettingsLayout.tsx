import type { ReactNode } from 'react';
import { CardHeader } from '../shared/ui/Card';

interface SettingsTabProps {
  children: ReactNode;
  /// `columns` (default): sections flow into two masonry columns so short
  /// cards use the window width instead of a narrow centred strip; one
  /// column in the compact tier (< 672 px).
  /// `single`: one full-width column, for tabs whose content is a single
  /// composed layout (About).
  layout?: 'columns' | 'single';
}

/// Content layout shared by every Settings tab. Each direct child (normally
/// a `SettingsSection` card) is kept whole inside a column and separated by
/// the bento gap. The page title / padding come from the PageCanvas the
/// Settings shell wraps around the tab.
export const SettingsTab = ({ children, layout = 'columns' }: SettingsTabProps) => (
  <div
    className={
      layout === 'columns'
        ? 'columns-2 @max-2xl:columns-1 gap-(--sp-gap) [&>*]:break-inside-avoid [&>*]:mb-(--sp-gap)'
        : 'flex flex-col gap-(--sp-gap)'
    }
  >
    {children}
  </div>
);

interface SettingsSectionProps {
  label: string;
  children: ReactNode;
  /// Opt out of the row divider for sections that lay out their own
  /// content (e.g. accent swatches, embedded panels with their own list).
  divided?: boolean;
  /// Optional caption under the card title.
  description?: ReactNode;
  /// Optional right-side header control (one small pill / round button).
  action?: ReactNode;
}

/// One settings group = one bento card: header row (title, optional
/// caption + action) and the rows below. Rows are separated by a faint
/// hairline that works in both themes.
export const SettingsSection = ({
  label,
  children,
  divided = true,
  description,
  action,
}: SettingsSectionProps) => (
  <section
    aria-label={label}
    className="rounded-[var(--r-card)] p-(--sp-card) [background:var(--bg-pane)]"
  >
    <CardHeader title={label} subtitle={description} action={action} className="mb-2" />
    {divided ? (
      <div className="divide-y [&>*]:[border-color:var(--hairline)]">{children}</div>
    ) : (
      <div className="pt-2">{children}</div>
    )}
  </section>
);
