import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { listen } from '@tauri-apps/api/event';
import { Button } from '../../shared/ui/Button';
import { Card } from '../../shared/ui/Card';
import { IconButton } from '../../shared/ui/IconButton';
import { EmptyState } from '../../shared/ui/EmptyState';
import { CenterSpinner } from '../../shared/ui/CenterSpinner';
import { CardGrid, PageCanvas } from '../../shared/ui/PageCanvas';
import { Spinner } from '../../shared/ui/Spinner';
import { useToast } from '../../shared/ui/Toast';
import { PrevIcon, NextIcon, TrashIcon, PlusIcon } from '../../shared/ui/icons';
import { accent } from '../../shared/theme/accent';
import {
  remindersCancel,
  remindersCreate,
  remindersList,
  remindersListRange,
  type Reminder,
} from './api';
import { ReminderComposer } from './ReminderComposer';
import './reminders.css';

/// Top-level Reminders module. One screen, two panes: a month grid on
/// the left (heroes the time-as-data feeling) and an "active list" on
/// the right that defaults to "upcoming" but switches to "selected
/// day" when the user clicks a calendar cell. Everything routes
/// through the same Rust repo `/remind`, the LLM tools, and (later)
/// the Google Calendar sync share — so the UI is a thin face onto an
/// already-battle-tested service.
export const RemindersShell = () => {
  const { toast } = useToast();

  // Authoritative list (active only). The right pane reads from this
  // when no calendar cell is selected. Loaded on mount + refreshed
  // whenever the backend emits `reminders:changed`.
  const [active, setActive] = useState<Reminder[]>([]);
  // Calendar-pane data, sliced to the visible month + extended into
  // adjacent weeks so cells from the previous/next month still show
  // a dot when relevant. Separate from `active` because it includes
  // sent / cancelled rows for the grid dimming.
  const [monthRows, setMonthRows] = useState<Reminder[]>([]);
  const [loading, setLoading] = useState(true);
  // Current visible month — first day of the month at local-midnight.
  // We anchor on the user's tz so "today" lines up with the calendar
  // cell the user actually expects.
  const [visibleMonth, setVisibleMonth] = useState<Date>(() => {
    const d = new Date();
    d.setDate(1);
    d.setHours(0, 0, 0, 0);
    return d;
  });
  // Selected calendar cell, or null = show upcoming list.
  const [selectedDay, setSelectedDay] = useState<Date | null>(null);
  const [cancelling, setCancelling] = useState<number | null>(null);
  // Load failure of the active list (backend unreachable). Rendered as a
  // card-level empty state instead of a toast over a blank screen.
  const [loadError, setLoadError] = useState<string | null>(null);
  const composerRef = useRef<HTMLInputElement | null>(null);
  const focusComposer = () => composerRef.current?.focus();

  const refreshActive = useCallback(async () => {
    try {
      const rows = await remindersList();
      setActive(rows);
      setLoadError(null);
    } catch (e) {
      setLoadError(String(e));
    }
  }, []);

  const refreshMonth = useCallback(async () => {
    const gridStart = startOfCalendarGrid(visibleMonth);
    const gridEnd = endOfCalendarGrid(visibleMonth);
    try {
      const rows = await remindersListRange(
        Math.floor(gridStart.getTime() / 1000),
        Math.floor(gridEnd.getTime() / 1000),
      );
      setMonthRows(rows);
    } catch {
      // Backend failures are surfaced once, by the list card's error
      // state; the grid just renders without dots.
      setMonthRows([]);
    }
  }, [visibleMonth]);

  // Initial load — fire both calls in parallel and clear `loading`
  // once both are settled so the spinner doesn't flash twice.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      await Promise.all([refreshActive(), refreshMonth()]);
      if (!cancelled) setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [refreshActive, refreshMonth]);

  // Live updates: any create / cancel / fire on the backend emits
  // `reminders:changed`. Refresh both panes silently — no spinner so
  // the user sees the change as an in-place mutation, not a reload.
  useEffect(() => {
    const unlisten = listen('reminders:changed', () => {
      void refreshActive();
      void refreshMonth();
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, [refreshActive, refreshMonth]);

  const onPrevMonth = () =>
    setVisibleMonth((m) => {
      const next = new Date(m);
      next.setMonth(next.getMonth() - 1);
      return next;
    });
  const onNextMonth = () =>
    setVisibleMonth((m) => {
      const next = new Date(m);
      next.setMonth(next.getMonth() + 1);
      return next;
    });
  const onToday = () => {
    const now = new Date();
    const month = new Date(now);
    month.setDate(1);
    month.setHours(0, 0, 0, 0);
    setVisibleMonth(month);
    setSelectedDay(startOfDay(now));
  };

  const onCreate = useCallback(
    async (text: string, when: string) => {
      try {
        await remindersCreate(text, when);
        toast({
          title: 'Reminder scheduled',
          description: text,
          variant: 'success',
        });
      } catch (e) {
        toast({
          title: 'Could not schedule reminder',
          description: String(e),
          variant: 'error',
        });
        throw e; // re-raise so the composer keeps its input
      }
    },
    [toast],
  );

  const onCancel = useCallback(
    async (id: number) => {
      setCancelling(id);
      try {
        const removed = await remindersCancel(id);
        if (!removed) {
          toast({
            title: 'Already fired',
            description: 'This reminder is no longer active.',
          });
        }
      } catch (e) {
        toast({
          title: 'Could not cancel',
          description: String(e),
          variant: 'error',
        });
      } finally {
        setCancelling(null);
      }
    },
    [toast],
  );

  // Calendar bucketing — group rows by YYYY-MM-DD in the user's tz so
  // a single hit-test in the grid is O(1).
  const cellMap = useMemo(() => {
    const m = new Map<string, Reminder[]>();
    for (const r of monthRows) {
      const k = dayKey(new Date(r.due_at * 1000));
      const arr = m.get(k);
      if (arr) arr.push(r);
      else m.set(k, [r]);
    }
    return m;
  }, [monthRows]);

  const days = useMemo(() => buildCalendarDays(visibleMonth), [visibleMonth]);
  const monthLabel = useMemo(
    () =>
      visibleMonth.toLocaleString('en-US', {
        month: 'long',
        year: 'numeric',
      }),
    [visibleMonth],
  );

  // Right-pane content. When a day is selected, show that day's
  // reminders (active only). Otherwise show the next 12 upcoming.
  const listRows = useMemo<Reminder[]>(() => {
    if (selectedDay) {
      const start = selectedDay.getTime() / 1000;
      const end = (selectedDay.getTime() + 86_400_000) / 1000;
      return active.filter((r) => r.due_at >= start && r.due_at < end);
    }
    return active.slice(0, 12);
  }, [selectedDay, active]);

  const activeCount = active.length;
  const nextDue = active[0];

  return (
    <PageCanvas scroll={false}>
      <CardGrid fill style={{ gridTemplateColumns: '1.45fr 1fr' }}>
        <Card
          rounded="card"
          padding="lg"
          className="min-h-0 flex flex-col"
          headerIcon={<Glyph d={CALENDAR_GLYPH} />}
          heading={<span className="capitalize tabular-nums">{monthLabel}</span>}
          subheading={
            loadError
              ? 'Calendar unavailable'
              : activeCount === 0
                ? 'Nothing scheduled'
                : `${activeCount} active${nextDue ? ` · next ${formatNext(nextDue)}` : ''}`
          }
          headerAction={
            <>
              <Button size="sm" variant="soft" onClick={onToday}>
                Today
              </Button>
              <IconButton size="lg" title="Previous month" onClick={onPrevMonth}>
                <PrevIcon size={14} />
              </IconButton>
              <IconButton size="lg" title="Next month" onClick={onNextMonth}>
                <NextIcon size={14} />
              </IconButton>
            </>
          }
        >
          {loading ? (
            <CenterSpinner />
          ) : (
            <CalendarPane
              days={days}
              visibleMonth={visibleMonth}
              cellMap={cellMap}
              selectedDay={selectedDay}
              onSelectDay={(d) =>
                setSelectedDay((prev) =>
                  prev && sameDay(prev, d) ? null : d,
                )
              }
            />
          )}
        </Card>

        <div className="min-h-0 min-w-0 flex flex-col gap-(--sp-gap)">
          <Card
            rounded="card"
            padding="lg"
            className="shrink-0"
            headerIcon={<PlusIcon size={16} />}
            heading="New reminder"
            subheading={
              selectedDay
                ? `For ${selectedDay.toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' })}`
                : 'Relative (10m) or absolute (14:30, tomorrow 9:00)'
            }
          >
            <ReminderComposer
              onSubmit={onCreate}
              defaultDay={selectedDay}
              textRef={composerRef}
            />
          </Card>
          <ListPane
            loading={loading}
            loadError={loadError}
            rows={listRows}
            selectedDay={selectedDay}
            cancellingId={cancelling}
            onCancel={onCancel}
            onClearSelection={() => setSelectedDay(null)}
            onAdd={focusComposer}
          />
        </div>
      </CardGrid>
    </PageCanvas>
  );
};

const CALENDAR_GLYPH = 'M4 6h16v14H4zM4 10h16M8 3v4M16 3v4';
const BELL_GLYPH = 'M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15zM10 20a2 2 0 0 0 4 0';
const ALERT_GLYPH = 'M12 8v5M12 16.5v.5M12 3 2 20h20z';

const Glyph = ({ d, size = 18 }: { d: string; size?: number }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden
  >
    <path d={d} />
  </svg>
);

/// "today 14:30" / "May 25, 14:30" for the calendar card caption.
const formatNext = (r: Reminder): string => {
  const due = new Date(r.due_at * 1000);
  const time = due.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false });
  if (sameDay(due, new Date())) return `today ${time}`;
  return `${due.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}, ${time}`;
};

// ─── Calendar pane ────────────────────────────────────────────────

const WEEKDAY_LABELS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

interface CalendarPaneProps {
  days: Date[];
  visibleMonth: Date;
  cellMap: Map<string, Reminder[]>;
  selectedDay: Date | null;
  onSelectDay: (d: Date) => void;
}

const CalendarPane = ({
  days,
  visibleMonth,
  cellMap,
  selectedDay,
  onSelectDay,
}: CalendarPaneProps) => {
  const today = startOfDay(new Date());
  return (
    <div className="flex flex-col flex-1 min-h-0 min-w-0">
      <div className="grid grid-cols-7 gap-1.5 pb-2 text-meta t-tertiary uppercase tracking-wider">
        {WEEKDAY_LABELS.map((w) => (
          <div key={w} className="text-center select-none">
            {w}
          </div>
        ))}
      </div>
      <div className="grid grid-cols-7 grid-rows-6 flex-1 min-h-0 gap-1.5">
        {days.map((d) => {
          const inMonth = d.getMonth() === visibleMonth.getMonth();
          const isToday = sameDay(d, today);
          const isSelected = selectedDay !== null && sameDay(d, selectedDay);
          const rows = cellMap.get(dayKey(d)) ?? [];
          const activeCount = rows.filter((r) => !r.sent && !r.cancelled).length;
          const hasAny = rows.length > 0;
          return (
            <button
              key={d.toISOString()}
              type="button"
              onClick={() => onSelectDay(d)}
              className="stash-rem-cell"
              data-in-month={inMonth ? 'true' : 'false'}
              data-today={isToday ? 'true' : 'false'}
              data-selected={isSelected ? 'true' : 'false'}
              data-has-reminders={activeCount > 0 ? 'true' : 'false'}
            >
              <span className="stash-rem-cell-day tabular-nums">{d.getDate()}</span>
              {hasAny && (
                <span
                  className="stash-rem-cell-count tabular-nums"
                  title={`${activeCount} active · ${rows.length - activeCount} past`}
                >
                  {activeCount > 0 ? activeCount : '·'}
                </span>
              )}
              {activeCount > 0 && (
                <span
                  aria-hidden
                  className="stash-rem-cell-dot"
                  style={{ background: accent(0.85) }}
                />
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
};

// ─── List pane ────────────────────────────────────────────────────

interface ListPaneProps {
  loading: boolean;
  loadError: string | null;
  rows: Reminder[];
  selectedDay: Date | null;
  cancellingId: number | null;
  onCancel: (id: number) => void;
  onClearSelection: () => void;
  onAdd: () => void;
}

const ListPane = ({
  loading,
  loadError,
  rows,
  selectedDay,
  cancellingId,
  onCancel,
  onClearSelection,
  onAdd,
}: ListPaneProps) => {
  const heading = selectedDay
    ? selectedDay.toLocaleDateString('en-US', {
        weekday: 'long',
        month: 'short',
        day: 'numeric',
      })
    : 'Upcoming';
  return (
    <Card
      rounded="card"
      padding="lg"
      className="flex-1 min-h-0 flex flex-col"
      headerIcon={<Glyph d={BELL_GLYPH} />}
      heading={<span className="capitalize">{heading}</span>}
      subheading={
        loadError
          ? undefined
          : rows.length === 0
            ? undefined
            : `${rows.length} ${rows.length === 1 ? 'reminder' : 'reminders'}`
      }
      headerAction={
        selectedDay ? (
          <Button size="sm" variant="soft" onClick={onClearSelection} title="Show upcoming instead">
            Show upcoming
          </Button>
        ) : undefined
      }
    >
      <div className="flex-1 min-h-0 overflow-y-auto -mx-2">
        {loading ? (
          <CenterSpinner />
        ) : loadError ? (
          <EmptyState
            variant="compact"
            glyph
            icon={<Glyph d={ALERT_GLYPH} size={26} />}
            title="Reminders unavailable"
            description="Could not reach the reminders service, so nothing can be listed right now."
          />
        ) : rows.length === 0 ? (
          <EmptyState
            variant="compact"
            glyph
            icon={<Glyph d={BELL_GLYPH} size={26} />}
            title={selectedDay ? 'No reminders this day' : 'No upcoming reminders'}
            description={
              selectedDay
                ? 'Pick a different day or add one for this date.'
                : 'Schedule one with the composer above, or send /remind in Telegram.'
            }
            action={
              <Button size="sm" variant="soft" tone="accent" onClick={onAdd}>
                Add reminder
              </Button>
            }
          />
        ) : (
          <ul className="flex flex-col gap-0.5">
            {rows.map((r) => (
              <ReminderRow
                key={r.id}
                row={r}
                cancelling={cancellingId === r.id}
                showFullDate={!selectedDay}
                onCancel={() => onCancel(r.id)}
              />
            ))}
          </ul>
        )}
      </div>
    </Card>
  );
};

interface ReminderRowProps {
  row: Reminder;
  cancelling: boolean;
  showFullDate: boolean;
  onCancel: () => void;
}

const ReminderRow = ({ row, cancelling, showFullDate, onCancel }: ReminderRowProps) => {
  const due = new Date(row.due_at * 1000);
  const time = due.toLocaleTimeString(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const datePart = showFullDate
    ? due.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
    : null;
  const now = Date.now();
  const isImminent = row.due_at * 1000 - now < 60 * 60 * 1000;
  return (
    <li className="group relative flex items-center gap-3.5 px-3 py-2.5 min-h-14 rounded-[var(--r-card-inner)] hover:[background:var(--bg-hover)]">
      <div className="flex flex-col items-end shrink-0 w-16 tabular-nums">
        {datePart && (
          <span className="text-meta t-tertiary uppercase tracking-wider">
            {datePart}
          </span>
        )}
        <span
          className="text-body font-medium tabular-nums"
          style={{
            color: isImminent ? accent(1) : undefined,
          }}
        >
          {time}
        </span>
      </div>
      <div className="text-body t-primary flex-1 min-w-0 truncate" title={row.text}>
        {row.text}
      </div>
      <div className="opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity shrink-0">
        <IconButton title="Cancel reminder" onClick={onCancel} disabled={cancelling}>
          {cancelling ? <Spinner size={12} /> : <TrashIcon size={12} />}
        </IconButton>
      </div>
    </li>
  );
};

// ─── date helpers ─────────────────────────────────────────────────

const startOfDay = (d: Date): Date => {
  const out = new Date(d);
  out.setHours(0, 0, 0, 0);
  return out;
};
const sameDay = (a: Date, b: Date): boolean =>
  a.getFullYear() === b.getFullYear() &&
  a.getMonth() === b.getMonth() &&
  a.getDate() === b.getDate();
const dayKey = (d: Date): string =>
  `${d.getFullYear()}-${(d.getMonth() + 1).toString().padStart(2, '0')}-${d
    .getDate()
    .toString()
    .padStart(2, '0')}`;

/// Compute the 42-cell calendar grid for the given month, starting on
/// Monday. We always render 6 rows so the layout doesn't jiggle when
/// the user pages across months of different lengths.
const buildCalendarDays = (monthAnchor: Date): Date[] => {
  const start = new Date(monthAnchor);
  start.setDate(1);
  start.setHours(0, 0, 0, 0);
  // JS `getDay()` is Sun=0..Sat=6 — we want Mon=0..Sun=6 to align
  // with how the Stash UI labels columns. The remap below is the
  // ISO-week-day shift.
  const isoDow = (start.getDay() + 6) % 7;
  start.setDate(start.getDate() - isoDow);
  const days: Date[] = [];
  for (let i = 0; i < 42; i++) {
    const d = new Date(start);
    d.setDate(start.getDate() + i);
    days.push(d);
  }
  return days;
};

const startOfCalendarGrid = (monthAnchor: Date): Date => {
  const grid = buildCalendarDays(monthAnchor);
  return grid[0];
};

const endOfCalendarGrid = (monthAnchor: Date): Date => {
  const grid = buildCalendarDays(monthAnchor);
  const last = grid[grid.length - 1];
  const out = new Date(last);
  out.setDate(out.getDate() + 1);
  return out;
};
