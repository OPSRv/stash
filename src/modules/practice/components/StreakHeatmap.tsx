import { useState, type PointerEvent } from 'react';
import { accent } from '../../../shared/theme/accent';
import { formatMinutes, fullDay } from '../format';
import type { HeatDay } from '../types';

/** Minutes → intensity level 0..4. */
const level = (sec: number) => (sec < 60 ? 0 : sec < 15 * 60 ? 1 : sec < 30 * 60 ? 2 : sec < 60 * 60 ? 3 : 4);
const LEVEL_ALPHA = [0, 0.22, 0.45, 0.7, 1];
const fill = (lvl: number) => (lvl === 0 ? 'var(--bg-elev)' : accent(LEVEL_ALPHA[lvl]));
const ROW_LABELS = ['Mon', '', 'Wed', '', 'Fri', '', 'Sun'];

/** Calendar heatmap: 12 week columns × 7 weekday rows (Monday first), one
 *  cell per day shaded by minutes practised. */
export const StreakHeatmap = ({ days, today }: { days: HeatDay[]; today: string }) => {
  const [hover, setHover] = useState<HeatDay | null>(null);
  const practised = days.filter((d) => d.sec >= 60).length;
  const pick = (e: PointerEvent<HTMLDivElement>) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>('[data-day]');
    const d = el ? days.find((x) => x.date === el.dataset.day) : undefined;
    setHover(d ?? null);
  };
  return (
    <div className="flex flex-col gap-2">
      <div className="practice-heat">
        <div className="practice-heat__rows" aria-hidden>
          {ROW_LABELS.map((l, i) => (
            <span key={i} className="t-tertiary text-meta">
              {l}
            </span>
          ))}
        </div>
        <div
          role="img"
          aria-label={`Practice calendar, last 12 weeks: ${practised} of ${days.length} days with practice.`}
          className="practice-heat__grid"
          onPointerMove={pick}
          onPointerDown={pick}
          onPointerLeave={() => setHover(null)}
        >
          {days.map((d) => (
            <span
              key={d.date}
              data-day={d.date}
              className={`practice-heat__cell ${d.date === today ? 'practice-heat__cell--today' : ''}`}
              style={{ background: fill(level(d.sec)) }}
            />
          ))}
        </div>
      </div>
      <div className="flex items-center justify-between gap-3 min-h-5">
        <span className="t-secondary text-meta truncate" aria-live="polite">
          {hover ? `${fullDay(hover.date)} · ${formatMinutes(hover.sec)}` : `${practised} practice days in 12 weeks`}
        </span>
        <span className="flex items-center gap-1 t-tertiary text-meta shrink-0" aria-hidden>
          Less
          {[0, 1, 2, 3, 4].map((l) => (
            <span key={l} className="practice-heat__swatch" style={{ background: fill(l) }} />
          ))}
          More
        </span>
      </div>
    </div>
  );
};
