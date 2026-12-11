import { IconButton } from '../../../shared/ui/IconButton';
import { ListItemRow } from '../../../shared/ui/ListItemRow';
import { TrashIcon } from '../../../shared/ui/icons';
import { formatMinutes, sessionWhen } from '../format';
import type { PracticeSession } from '../types';

const KIND_LABEL: Record<PracticeSession['kind'], string> = {
  metronome: 'Metronome',
  recorder: 'Take',
  manual: 'Logged',
};

const tempo = (s: PracticeSession) => {
  if (s.bpm_start === null) return null;
  const end = s.bpm_end ?? s.bpm_start;
  return end !== s.bpm_start ? `${s.bpm_start}→${end} BPM` : `${end} BPM`;
};

const title = (s: PracticeSession) => s.exercise || (s.kind === 'recorder' ? 'Recorder take' : 'Practice');

/** Latest sessions, newest first, with a hover-revealed delete. */
export const RecentSessions = ({
  sessions,
  today,
  onDelete,
}: {
  sessions: PracticeSession[];
  today: string;
  onDelete: (s: PracticeSession) => void;
}) => (
  <ul className="-mx-2 flex flex-col" aria-label="Recent sessions">
    {sessions.map((s) => (
      <ListItemRow
        key={s.id}
        className="group relative py-2!"
        title={title(s)}
        meta={[KIND_LABEL[s.kind], sessionWhen(s.started_at, today), tempo(s), s.meter].filter(Boolean).join(' · ')}
        trailing={
          <>
            <span className="t-secondary text-body tabular-nums shrink-0">{formatMinutes(s.duration_sec)}</span>
            <span className="shrink-0 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity motion-reduce:transition-none">
              <IconButton title={`Delete session "${title(s)}"`} tone="danger" size="sm" onClick={() => onDelete(s)}>
                <TrashIcon />
              </IconButton>
            </span>
          </>
        }
      />
    ))}
  </ul>
);
