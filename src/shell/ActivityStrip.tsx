import { useEffect, useRef, useState } from 'react';
import { useActivities, type Activity } from '../shared/activity/activityStore';
import { navigateTo } from '../shared/activity/navigate';
import { formatDuration } from '../shared/format/duration';
import { ActivityChip } from '../shared/ui/ActivityChip';

/// "Active now" strip under the popup header: one chip per running activity
/// from the shared registry, visible on every tab. Nothing running → renders
/// nothing (no reserved height). Chips whose tab is hidden in Settings →
/// Modules are skipped — they would have nowhere to jump to.
export const ActivityStrip = ({ visibleTabs }: { visibleTabs: ReadonlySet<string> }) => {
  const items = useActivities().filter((a) => visibleTabs.has(a.target.tab));
  const ref = useRef<HTMLDivElement>(null);

  // A stopped chip unmounts with focus inside it — hand focus to the next
  // chip instead of dropping it on <body>.
  const afterStop = () => {
    requestAnimationFrame(() => {
      if (document.activeElement && document.activeElement !== document.body) return;
      ref.current?.querySelector<HTMLButtonElement>('button')?.focus();
    });
  };

  if (items.length === 0) return null;
  return (
    <div className="shrink-0 px-(--sp-canvas) pt-2">
      <div
        ref={ref}
        role="group"
        aria-label="Active now"
        className="no-scrollbar flex items-center gap-2 overflow-x-auto"
      >
        {items.map((a) => (
          <StripChip key={a.id} activity={a} afterStop={afterStop} />
        ))}
      </div>
    </div>
  );
};

const StripChip = ({ activity: a, afterStop }: { activity: Activity; afterStop: () => void }) => {
  const clock = useClock(a.since, a.until);
  const detail = [a.detail, clock].filter(Boolean).join(' · ') || undefined;
  return (
    <ActivityChip
      label={a.label}
      detail={detail}
      tone={a.tone}
      destination={a.destination}
      onOpen={() => navigateTo(a.target)}
      stop={
        a.stop && {
          title: a.stop.title,
          onClick: () => {
            a.stop?.run();
            afterStop();
          },
        }
      }
    />
  );
};

/** Elapsed (`since`) or remaining (`until`) time, re-rendered once a second
 *  only while one of them is set — just this chip ticks, not the strip. */
const useClock = (since?: number, until?: number): string | undefined => {
  const ticking = since !== undefined || until !== undefined;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [ticking]);
  if (until !== undefined) return formatDuration(Math.max(0, until - now), { unit: 'ms' });
  if (since !== undefined) return formatDuration(Math.max(0, now - since), { unit: 'ms' });
  return undefined;
};
