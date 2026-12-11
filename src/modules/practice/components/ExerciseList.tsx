import { useState } from 'react';
import { Sparkline } from '../../../shared/ui/Sparkline';
import { formatDelta, formatMinutes, fullDay, monthDay } from '../format';
import type { ExerciseStat } from '../types';

const bpmBounds = (e: ExerciseStat) => {
  const v = e.points.map((p) => p.bpm);
  const lo = Math.min(...v);
  const hi = Math.max(...v);
  // Pad so a flat line sits mid-height and small moves still read.
  const pad = Math.max(4, Math.round((hi - lo) * 0.25));
  return { min: Math.max(0, lo - pad), max: hi + pad };
};

const progressionLabel = (e: ExerciseStat) => {
  if (!e.points.length) return `${e.name}: no tempo data`;
  const first = e.points[0];
  const last = e.points[e.points.length - 1];
  return `${e.name}: ${first.bpm} BPM on ${fullDay(first.date)} to ${last.bpm} BPM on ${fullDay(last.date)}`;
};

const Delta = ({ delta }: { delta: number | null }) =>
  delta === null ? null : (
    <span className={`text-meta tabular-nums ${delta > 0 ? 'accent-fg' : 't-tertiary'}`}>
      {formatDelta(delta)}
    </span>
  );

/** Exercises practised in the range: last / best BPM, growth over the
 *  range and a BPM sparkline. A row expands into a larger chart. */
export const ExerciseList = ({ exercises }: { exercises: ExerciseStat[] }) => {
  const [open, setOpen] = useState<string | null>(null);
  return (
    <ul className="flex flex-col gap-1" aria-label="Exercises">
      {exercises.map((e) => {
        const expanded = open === e.name;
        const bounds = e.points.length ? bpmBounds(e) : { min: 0, max: 1 };
        const values = e.points.map((p) => p.bpm);
        const panelId = `practice-ex-${e.name.replace(/[^a-z0-9]+/gi, '-')}`;
        return (
          <li key={e.name} className="practice-ex rounded-[var(--r-card-inner)]">
            <button
              type="button"
              className="practice-ex__row ring-focus"
              aria-expanded={expanded}
              aria-controls={panelId}
              onClick={() => setOpen(expanded ? null : e.name)}
            >
              <span className="min-w-0 flex-1 text-left">
                <span className="block t-primary text-body truncate">{e.name}</span>
                <span className="block t-tertiary text-meta truncate">
                  {e.sessions} {e.sessions === 1 ? 'session' : 'sessions'} · {formatMinutes(e.total_sec)}
                  {e.best_bpm !== null && ` · best ${e.best_bpm}`}
                </span>
              </span>
              {values.length > 1 && (
                <span className="practice-ex__spark shrink-0">
                  <Sparkline values={values} min={bounds.min} max={bounds.max} width={72} height={24} />
                </span>
              )}
              <span className="shrink-0 flex flex-col items-end min-w-16">
                <span className="t-primary text-body tabular-nums">
                  {e.last_bpm ?? '—'}
                  <span className="t-tertiary text-meta"> BPM</span>
                </span>
                <Delta delta={e.delta} />
              </span>
            </button>
            {expanded && (
              <div id={panelId} className="practice-ex__detail">
                {values.length > 1 ? (
                  <>
                    <div className="practice-ex__big">
                      <span className="t-tertiary text-meta tabular-nums practice-ex__axis-top" aria-hidden>
                        {Math.max(...values)}
                      </span>
                      <Sparkline fluid values={values} min={bounds.min} max={bounds.max} label={progressionLabel(e)} />
                      <span className="t-tertiary text-meta tabular-nums practice-ex__axis-bottom" aria-hidden>
                        {Math.min(...values)}
                      </span>
                    </div>
                    <div className="flex justify-between gap-3 t-tertiary text-meta" aria-hidden>
                      <span>{monthDay(e.points[0].date)}</span>
                      <span>{monthDay(e.points[e.points.length - 1].date)}</span>
                    </div>
                  </>
                ) : (
                  <p className="t-tertiary text-meta">
                    {values.length === 1
                      ? `One day of tempo data so far (${values[0]} BPM) — keep going to see the trend.`
                      : 'No tempo data for this exercise.'}
                  </p>
                )}
                <ol className="sr-only">
                  {e.points.map((p) => (
                    <li key={p.date}>
                      {fullDay(p.date)}: {p.bpm} BPM
                    </li>
                  ))}
                </ol>
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
};
