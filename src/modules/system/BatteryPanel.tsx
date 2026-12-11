import { useEffect, useState } from 'react';
import { Spinner } from '../../shared/ui/Spinner';
import { EmptyState } from '../../shared/ui/EmptyState';
import { StatCard } from '../../shared/ui/StatCard';
import { Card } from '../../shared/ui/Card';
import { CardGrid, PageCanvas } from '../../shared/ui/PageCanvas';
import { batteryHealth, type BatteryHealth } from './api';

export const BatteryPanel = () => {
  const [h, setH] = useState<BatteryHealth | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    batteryHealth().then(setH).catch((e) => setError(String(e)));
  }, []);

  const title = 'Battery health';
  const subtitle = 'Data from system_profiler SPPowerDataType — updated by macOS at its discretion.';

  if (error || !h || !h.present) {
    return (
      <PageCanvas title={title} subtitle={subtitle}>
        <Card rounded="card" padding="lg" className="flex-1 min-h-[320px] flex items-center justify-center">
          {error ? (
            <EmptyState glyph icon={<BatteryGlyph />} title="Battery data unavailable" description={error} />
          ) : !h ? (
            <Spinner />
          ) : (
            <EmptyState
              glyph
              icon={<BatteryGlyph />}
              title="Battery not found"
              description="This is likely a desktop — data unavailable."
            />
          )}
        </Card>
      </PageCanvas>
    );
  }

  const capacityPct =
    h.max_capacity_mah !== null && h.design_capacity_mah
      ? Math.round((h.max_capacity_mah / h.design_capacity_mah) * 100)
      : null;

  return (
    <PageCanvas title={title} subtitle={subtitle}>
      <CardGrid cols={4}>
        <StatCard eyebrow="Condition" icon={<BatteryGlyph />} value={h.condition ?? '—'} />
        <StatCard
          eyebrow="Cycles"
          value={h.cycle_count !== null ? h.cycle_count.toString() : '—'}
          hint="charge cycles"
        />
        <StatCard
          eyebrow="Current capacity"
          value={h.current_capacity_mah !== null ? `${h.current_capacity_mah}` : '—'}
          hint="mAh"
        />
        <StatCard
          eyebrow="Max capacity"
          value={
            capacityPct !== null
              ? `${capacityPct}%`
              : h.max_capacity_mah !== null
              ? `${h.max_capacity_mah} mAh`
              : '—'
          }
          hint={capacityPct !== null ? 'of design capacity' : undefined}
        />
      </CardGrid>

      <Card rounded="card" padding="lg" heading="When to replace">
        <div className="t-secondary text-body">
          When cycle count exceeds 1000 or condition shows "Service Recommended" — it's time to
          plan a replacement.
        </div>
      </Card>
    </PageCanvas>
  );
};

const BatteryGlyph = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M3 8h14v8H3zM17 10h2v4h-2zM6 11h6" />
  </svg>
);
