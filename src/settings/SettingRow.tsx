import type { ReactNode } from 'react';

interface SettingRowProps {
  title: string;
  description?: string;
  control: ReactNode;
}

/// A single row in a Settings tab: left title + optional description,
/// right-aligned control. Consistent spacing so tabs feel uniform.
/// The row is its own query container: below 30rem (phone, narrow column)
/// it wraps, so a wide control (select, segmented, input) drops onto its own
/// full-width line under the label while a small one (toggle) stays beside
/// it. Wider rows — every desktop card — keep the one-line layout.
export const SettingRow = ({ title, description, control }: SettingRowProps) => (
  <div className="@container py-3">
    <div className="flex items-center justify-between gap-x-4 gap-y-2 @max-[30rem]:flex-wrap">
      <div className="flex-1 min-w-0 @max-[30rem]:basis-48">
        <div className="t-primary text-body font-medium">{title}</div>
        {description && <div className="t-tertiary text-meta">{description}</div>}
      </div>
      <div className="shrink-0 max-w-full">{control}</div>
    </div>
  </div>
);
