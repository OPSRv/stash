import { useState } from 'react';
import { formatDuration } from '../../../shared/format/duration';
import { Card } from '../../../shared/ui/Card';
import { ConfirmDialog } from '../../../shared/ui/ConfirmDialog';
import { IconButton } from '../../../shared/ui/IconButton';
import { MicIcon, PlusIcon, TrashIcon, VideoIcon } from '../../../shared/ui/icons';
import { recorderMediaRemove } from '../api';
import { applyOpsLocal, freshTrackId } from './clipOps';
import type { MediaItem, Timeline, TimelineOp } from './timeline.types';

/** The ops that place imported `m` at `atMs` on NEW tracks — a picture on
 *  a video track on top, its sound linked on an audio track — never over
 *  what is already on the timeline (`timeline_media::import_ops`). */
export const placeMediaOps = (doc: Timeline, m: MediaItem, atMs: number): TimelineOp[] => {
  if (!m.id) return [];
  let work = doc;
  const ops: TimelineOp[] = [];
  const add = (kind: 'video' | 'audio') => {
    const id = freshTrackId(work, kind);
    const op: TimelineOp = { op: 'add_track', kind, name: m.name };
    ops.push(op);
    work = applyOpsLocal(work, [op], () => null);
    return id;
  };
  const video = m.has_video ? add('video') : undefined;
  const audio = m.has_audio ? add('audio') : undefined;
  const track = video ?? audio;
  if (!track) return [];
  ops.push({
    op: 'insert_clip',
    track,
    source: { kind: 'media', id: m.id },
    at_ms: Math.max(0, Math.round(atMs)),
    ...(video && audio ? { linked_track: audio } : {}),
  });
  return ops;
};

type Props = {
  takeId: string;
  media: MediaItem[];
  doc: Timeline;
  disabled: boolean;
  /** Playhead (ms). */
  at: () => number;
  onEdit: (ops: TimelineOp[]) => void;
  onError: (message: string | null) => void;
};

/**
 * Files imported into the take: name, length and kind; "Add at playhead"
 * places another copy on new tracks (undoable), "Remove" deletes the file
 * and every clip of it (confirmed — not undoable). Hidden while nothing was
 * imported.
 */
export const MediaBin = ({ takeId, media, doc, disabled, at, onEdit, onError }: Props) => {
  const [confirm, setConfirm] = useState<MediaItem | null>(null);
  const [busy, setBusy] = useState(false);
  const items = media.filter((m) => m.kind === 'media' && m.id);
  if (items.length === 0) return null;
  const used = (id: string) => doc.tracks.reduce((n, t) => n + t.clips.filter((c) => c.source.kind === 'media' && c.source.id === id).length, 0);

  const remove = async (m: MediaItem) => {
    setConfirm(null);
    if (!m.id) return;
    setBusy(true);
    onError(null);
    try {
      // The trimmed timeline arrives through `recorder:timeline`.
      await recorderMediaRemove(takeId, m.id);
    } catch (e) {
      onError(String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card rounded="card" padding="lg" heading="Imported media" className="shrink-0">
      <ul className="flex flex-col gap-1" aria-label="Imported media">
        {items.map((m) => {
          const n = used(m.id as string);
          return (
            <li key={m.id} className="group relative flex min-w-0 items-center gap-2">
              <span className="shrink-0 t-tertiary" aria-hidden>
                {m.has_video ? <VideoIcon size={14} /> : <MicIcon size={14} />}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-meta t-primary" title={m.name}>
                  {m.name}
                </span>
                <span className="block text-meta tabular-nums t-tertiary">
                  {m.has_video ? (m.has_audio ? 'Video + sound' : 'Video') : 'Sound'} ·{' '}
                  {formatDuration(m.duration_ms, { unit: 'ms' })}
                  {n === 0 ? ' · not on the timeline' : ''}
                </span>
              </span>
              <span className="flex shrink-0 items-center opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 motion-reduce:transition-none">
                <IconButton
                  size="sm"
                  title={`Add “${m.name}” at the playhead (new tracks)`}
                  disabled={disabled}
                  onClick={() => onEdit(placeMediaOps(doc, m, at()))}
                >
                  <PlusIcon size={12} />
                </IconButton>
                <IconButton size="sm" title={`Remove “${m.name}” from this take`} disabled={disabled || busy} onClick={() => setConfirm(m)}>
                  <TrashIcon size={12} />
                </IconButton>
              </span>
            </li>
          );
        })}
      </ul>
      <ConfirmDialog
        open={confirm !== null}
        title={`Remove “${confirm?.name ?? ''}”?`}
        description="The imported file is deleted and its clips leave the timeline. This can’t be undone."
        confirmLabel="Remove"
        tone="danger"
        onConfirm={() => confirm && void remove(confirm)}
        onCancel={() => setConfirm(null)}
      />
    </Card>
  );
};
