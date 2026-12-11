import { useCallback, useEffect, useState } from 'react';
import { Card } from '../../shared/ui/Card';
import { CenterSpinner } from '../../shared/ui/CenterSpinner';
import { ConfirmDialog } from '../../shared/ui/ConfirmDialog';
import { EmptyState } from '../../shared/ui/EmptyState';
import { CardGrid } from '../../shared/ui/PageCanvas';
import { SegmentedControl, type SegmentOption } from '../../shared/ui/SegmentedControl';
import { StatCard } from '../../shared/ui/StatCard';
import { onPracticeChanged, practiceDashboard, practiceDeleteSession } from './api';
import { ExerciseList } from './components/ExerciseList';
import { MinutesChart } from './components/MinutesChart';
import { RecentSessions } from './components/RecentSessions';
import { StreakHeatmap } from './components/StreakHeatmap';
import { formatMinutes } from './format';
import type { PracticeDashboard, PracticeRange, PracticeSession } from './types';
import './practice.css';

const RANGE_OPTIONS: ReadonlyArray<SegmentOption<PracticeRange>> = [
  { value: '7d', label: '7 d', title: 'Last 7 days' },
  { value: '30d', label: '30 d', title: 'Last 30 days' },
  { value: '12w', label: '12 w', title: 'Last 12 weeks' },
];
const RANGE_KEY = 'stash:practice:range';

const loadRange = (): PracticeRange => {
  try {
    const v = localStorage.getItem(RANGE_KEY);
    return v === '30d' || v === '12w' ? v : '7d';
  } catch {
    return '7d';
  }
};

const weekHint = (d: PracticeDashboard) => {
  if (d.prev_week_sec <= 0) return 'Monday to today';
  const diff = d.week_sec - d.prev_week_sec;
  const sign = diff >= 0 ? '+' : '−';
  return `${sign}${formatMinutes(Math.abs(diff))} vs last week`;
};

/** Studio → Practice journal: everything is logged automatically by the
 *  Rust side (metronome runs, recorder takes); this view only reads. */
export const PracticeJournal = () => {
  const [range, setRange] = useState<PracticeRange>(loadRange);
  const [data, setData] = useState<PracticeDashboard | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<PracticeSession | null>(null);

  const refresh = useCallback(() => {
    practiceDashboard(range)
      .then((d) => {
        setData(d);
        setError(null);
      })
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, [range]);

  useEffect(() => {
    refresh();
    try {
      localStorage.setItem(RANGE_KEY, range);
    } catch {
      // Storage unavailable — the range just won't persist.
    }
  }, [range, refresh]);

  // Live: a run saved / take logged / delete elsewhere (assistant, CLI).
  useEffect(() => onPracticeChanged(refresh), [refresh]);
  // Day rollover / long-hidden popup: re-read when the window comes back.
  useEffect(() => {
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [refresh]);

  const confirmDelete = async () => {
    const s = pendingDelete;
    setPendingDelete(null);
    if (!s) return;
    try {
      await practiceDeleteSession(s.id);
      refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  if (!data) {
    return error ? (
      <p role="alert" className="t-danger text-meta p-4">
        {error}
      </p>
    ) : (
      <div className="h-40">
        <CenterSpinner />
      </div>
    );
  }

  const empty = data.total_sec <= 0 && data.recent.length === 0;

  return (
    <div className="practice-journal flex flex-col gap-(--sp-gap) w-full min-w-0">
      {error && (
        <p role="alert" className="t-danger text-meta">
          {error}
        </p>
      )}
      <CardGrid cols={4} colsMedium={4} colsCompact={2} className="practice-stats">
        <StatCard eyebrow="Today" value={formatMinutes(data.today_sec)} hint={data.today_sec > 0 ? 'practised' : 'not yet'} />
        <StatCard eyebrow="This week" value={formatMinutes(data.week_sec)} hint={weekHint(data)} />
        <StatCard
          eyebrow="Streak"
          value={
            <>
              {data.streak_current}
              <span className="t-tertiary text-title"> {data.streak_current === 1 ? 'day' : 'days'}</span>
            </>
          }
          hint={`best ${data.streak_best}`}
        />
        <StatCard eyebrow="Takes" value={data.takes_week} hint="this week" />
      </CardGrid>

      <Card
        rounded="card"
        padding="lg"
        heading="Practice time"
        subheading={range === '12w' ? 'Minutes per week' : 'Minutes per day'}
        headerAction={
          <SegmentedControl size="sm" options={RANGE_OPTIONS} value={range} onChange={setRange} ariaLabel="Chart range" />
        }
        ariaLabel="Practice time"
      >
        {empty ? (
          <EmptyState
            variant="compact"
            title="No practice logged yet"
            description="Press Play on the metronome — runs over 10 seconds and recorder takes are logged automatically."
          />
        ) : (
          <MinutesChart buckets={data.buckets} range={range} today={data.today} />
        )}
      </Card>

      {!empty && (
        <>
          <Card
            rounded="card"
            padding="lg"
            heading="Exercises"
            subheading="Tempo per exercise (metronome preset)"
            ariaLabel="Exercises"
          >
            {data.exercises.length ? (
              <ExerciseList exercises={data.exercises} />
            ) : (
              <p className="t-tertiary text-meta">No exercises in this range.</p>
            )}
          </Card>

          <Card
            rounded="card"
            padding="lg"
            heading="Streak calendar"
            subheading={`${data.streak_current} in a row · best ${data.streak_best}`}
            ariaLabel="Streak calendar"
          >
            <StreakHeatmap days={data.heatmap} today={data.today} />
          </Card>

          <Card rounded="card" padding="lg" heading="Recent sessions" ariaLabel="Recent sessions">
            <RecentSessions sessions={data.recent} today={data.today} onDelete={setPendingDelete} />
          </Card>
        </>
      )}

      <ConfirmDialog
        open={pendingDelete !== null}
        title="Delete this session?"
        description="It is removed from the journal, its minutes and tempo history included."
        confirmLabel="Delete"
        tone="danger"
        onConfirm={() => void confirmDelete()}
        onCancel={() => setPendingDelete(null)}
      />
    </div>
  );
};
