import { useState, type KeyboardEvent, type PointerEvent } from 'react';
import { accent, accentSolid } from '../../../shared/theme/accent';
import { formatMinutes, fullDay, monthDay, parseDay, weekdayShort } from '../format';
import type { PracticeBucket, PracticeRange } from '../types';

type Props = {
  buckets: PracticeBucket[];
  range: PracticeRange;
  today: string;
};

const bucketLabel = (b: PracticeBucket) => (b.days === 7 ? `Week of ${monthDay(b.start)}` : fullDay(b.start));

/** Every n-th tick label so the axis never crowds (today always labelled). */
const tickLabel = (b: PracticeBucket, i: number, n: number, range: PracticeRange): string | null => {
  if (range === '7d') return weekdayShort(b.start).slice(0, 2);
  const every = range === '30d' ? 7 : 3;
  if ((n - 1 - i) % every !== 0) return null;
  return range === '30d' ? String(parseDay(b.start).getDate()) : monthDay(b.start);
};

/** Minutes per day (per week for 12 w) as flat accent bars; the current
 *  day / week is solid. Hover, touch or arrow keys show a readout; the
 *  numbers are also in a screen-reader table. */
export const MinutesChart = ({ buckets, range, today }: Props) => {
  const [active, setActive] = useState<number | null>(null);
  const peak = Math.max(0, ...buckets.map((b) => b.sec));
  const max = Math.max(60, peak);
  const n = buckets.length;
  const currentIdx = n - 1;
  const total = buckets.reduce((a, b) => a + b.sec, 0);
  const practised = buckets.filter((b) => b.sec >= 60).length;
  const unit = range === '12w' ? 'weeks' : 'days';
  const summary = `Practice minutes per ${range === '12w' ? 'week' : 'day'}: ${formatMinutes(total)} in total, ${practised} of ${n} ${unit} with practice, peak ${formatMinutes(peak)}.`;

  const pick = (e: PointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const i = Math.floor(((e.clientX - r.left) / r.width) * n);
    setActive(Math.max(0, Math.min(n - 1, i)));
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const from = active ?? currentIdx;
    setActive(Math.max(0, Math.min(n - 1, from + (e.key === 'ArrowLeft' ? -1 : 1))));
  };
  const shown = active ?? currentIdx;
  const b = buckets[shown];

  return (
    <div className="practice-chart">
      <div className="flex items-baseline justify-between gap-3 min-h-6" aria-live="polite">
        <span className="t-secondary text-meta truncate">
          {b ? (shown === currentIdx && active === null ? (range === '12w' ? 'This week' : 'Today') : bucketLabel(b)) : ''}
        </span>
        <span className="t-primary text-body tabular-nums shrink-0">
          {b ? formatMinutes(b.sec) : ''}
          {b && b.takes > 0 && <span className="t-tertiary"> · {b.takes} {b.takes === 1 ? 'take' : 'takes'}</span>}
        </span>
      </div>
      <div
        role="img"
        aria-label={summary}
        tabIndex={0}
        className="practice-chart__plot ring-focus rounded-[var(--r-card-inner)]"
        onPointerMove={pick}
        onPointerDown={pick}
        onPointerLeave={(e) => {
          if (e.pointerType === 'mouse') setActive(null);
        }}
        onKeyDown={onKey}
        onBlur={() => setActive(null)}
      >
        <span className="practice-chart__peak t-tertiary text-meta tabular-nums" aria-hidden>
          {formatMinutes(peak)}
        </span>
        <div className="practice-chart__bars" aria-hidden>
          {buckets.map((bk, i) => {
            const isCurrent = i === currentIdx;
            const isActive = i === active;
            const h = bk.sec > 0 ? Math.max(3, (bk.sec / max) * 100) : 0;
            return (
              <div key={bk.start} className="practice-chart__col">
                {bk.sec > 0 ? (
                  <div
                    className="practice-chart__bar"
                    style={{
                      height: `${h}%`,
                      background: isCurrent || isActive ? accentSolid() : accent(0.42),
                    }}
                  />
                ) : (
                  <div className="practice-chart__stub" />
                )}
              </div>
            );
          })}
        </div>
      </div>
      <div className="practice-chart__ticks" aria-hidden>
        {buckets.map((bk, i) => (
          <span key={bk.start} className={`t-tertiary text-meta ${bk.start === today ? 't-primary' : ''}`}>
            {tickLabel(bk, i, n, range)}
          </span>
        ))}
      </div>
      <table className="sr-only">
        <caption>Practice minutes</caption>
        <tbody>
          {buckets.map((bk) => (
            <tr key={bk.start}>
              <th scope="row">{bucketLabel(bk)}</th>
              <td>{formatMinutes(bk.sec)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
};
