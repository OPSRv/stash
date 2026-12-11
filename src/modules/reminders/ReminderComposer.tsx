import { useEffect, useMemo, useState, type Ref } from 'react';
import { Button } from '../../shared/ui/Button';
import { Input } from '../../shared/ui/Input';

interface Props {
  /// Returns a Promise — if it rejects the form keeps its text so the
  /// user can correct + retry (the shell already toasted the error).
  /// On success the form clears.
  onSubmit: (text: string, when: string) => Promise<void>;
  /// If the user has a day selected in the calendar, we default the
  /// date side of the `when` field to that date so the composer follows
  /// the user's current focus instead of reverting to "today".
  defaultDay: Date | null;
  /// Ref to the "what" input so the shell's "New reminder" actions can
  /// focus the composer.
  textRef?: Ref<HTMLInputElement>;
}

/// Pre-baked time slots the user can drop into the `when` field with
/// one click.
const QUICK_CHIPS: { label: string; value: string }[] = [
  { label: '10 min', value: '10m' },
  { label: '30 min', value: '30m' },
  { label: '1 hour', value: '1h' },
  { label: '3 hours', value: '3h' },
  { label: '9:00', value: '09:00' },
  { label: '14:00', value: '14:00' },
  { label: '21:00', value: '21:00' },
  { label: 'Tomorrow 9:00', value: 'tomorrow 09:00' },
];

/// `when` prefix for a selected calendar day. Bare "HH:MM" already means
/// "today, or tomorrow if past" in the parser, so today stays empty; any
/// other day injects its YYYY-MM-DD.
const whenPrefill = (day: Date | null): string => {
  if (!day) return '';
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  if (day.getTime() === today.getTime()) return '';
  const ymd = `${day.getFullYear()}-${(day.getMonth() + 1)
    .toString()
    .padStart(2, '0')}-${day.getDate().toString().padStart(2, '0')}`;
  return `${ymd} `;
};

/// Inline "new reminder" form — the right-hand composer card of the
/// Reminders screen (replaces the old modal).
export const ReminderComposer = ({ onSubmit, defaultDay, textRef }: Props) => {
  const [text, setText] = useState('');
  const [when, setWhen] = useState(() => whenPrefill(defaultDay));
  const [submitting, setSubmitting] = useState(false);

  // Follow the calendar selection.
  useEffect(() => {
    setWhen(whenPrefill(defaultDay));
  }, [defaultDay]);

  const canSubmit = useMemo(
    () => text.trim().length > 0 && when.trim().length > 0 && !submitting,
    [text, when, submitting],
  );

  const submit = async () => {
    if (!canSubmit) return;
    setSubmitting(true);
    try {
      await onSubmit(text.trim(), when.trim());
      setText('');
      setWhen(whenPrefill(defaultDay));
    } catch {
      // Parent toasted; keep the input so the user can correct + retry.
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form
      className="flex flex-col gap-3"
      aria-label="New reminder"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <label className="flex flex-col gap-1.5">
        <span className="text-meta t-tertiary">What to remind you about</span>
        <Input
          ref={textRef}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="Practice guitar"
        />
      </label>
      <label className="flex flex-col gap-1.5">
        <span className="text-meta t-tertiary">When</span>
        <Input
          value={when}
          onChange={(e) => setWhen(e.target.value)}
          placeholder="10m / 14:30 / tomorrow 9:00 / 2026-05-25 14:30"
        />
      </label>
      <div className="flex flex-wrap gap-1.5" role="group" aria-label="Quick times">
        {QUICK_CHIPS.map((c) => {
          const on = when === c.value;
          return (
            <Button
              key={c.value}
              size="xs"
              variant={on ? 'soft' : 'outline'}
              tone={on ? 'accent' : 'neutral'}
              onClick={() => setWhen(c.value)}
              aria-pressed={on}
              className="tabular-nums"
            >
              {c.label}
            </Button>
          );
        })}
      </div>
      <div className="flex items-center gap-3 pt-1">
        <span className="flex-1 min-w-0 text-meta t-tertiary">
          ⏎ to schedule · same parser as <code>/remind</code> in Telegram
        </span>
        <Button
          type="submit"
          size="md"
          variant="solid"
          tone="accent"
          loading={submitting}
          disabled={!canSubmit}
        >
          Schedule
        </Button>
      </div>
    </form>
  );
};
