import { useEffect, useRef, useState } from 'react';
import { AudioPlayer } from '../../../shared/ui/AudioPlayer';
import { IconButton } from '../../../shared/ui/IconButton';
import { Input } from '../../../shared/ui/Input';
import {
  SlidersIcon,
  FolderIcon,
  MicIcon,
  PencilIcon,
  PlayIcon,
  StarIcon,
  TrashIcon,
  VideoIcon,
  WaveformIcon,
} from '../../../shared/ui/icons';
import { formatDuration } from '../../../shared/format/duration';
import { shortDeviceLabel } from '../../../shared/util/deviceLabel';
import { recorderStreamUrl } from '../api';
import { useTakeThumbnail } from '../hooks/useTakeThumbnail';
import type { Recording } from '../recorder.constants';

type Props = {
  rec: Recording;
  /** Plays a one-shot entrance animation — set only on a freshly captured take. */
  justAdded?: boolean;
  onRename: (name: string) => void;
  onToggleFavorite: () => void;
  onReveal: () => void;
  onDelete: () => void;
  /** Open the take in the take player (video takes, and audio takes with a
   *  reference mic — to compare first clicks). */
  onPlayVideo: () => void;
  /** Bumped when the file was rewritten in place — busts the poster cache. */
  revision?: number;
  /** Render the take with its backing lanes mixed in as a new take. Shown
   *  only when the take has an audible lane. */
  onExportMix?: () => void;
  /** An export of this take is running. */
  mixing?: boolean;
};

const formatWhen = (epochMs: number): string => {
  const d = new Date(epochMs);
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
};

export const RecordingRow = ({
  rec,
  justAdded = false,
  onRename,
  onToggleFavorite,
  onReveal,
  onDelete,
  onPlayVideo,
  revision = 0,
  onExportMix,
  mixing = false,
}: Props) => {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(rec.name);
  const [url, setUrl] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const thumbRef = useRef<HTMLDivElement | null>(null);
  const poster = useTakeThumbnail(thumbRef, rec.id, revision, rec.has_video);

  // Resolve the loopback stream URL through the shared media server, then hand
  // the ready `http://` URL to AudioPlayer's `url` loader (asset:// can't
  // stream sizeable audio; the media server can).
  // Video takes play in the full player instead — no inline waveform decode.
  useEffect(() => {
    if (rec.has_video) return;
    let alive = true;
    recorderStreamUrl(rec.file_path)
      .then((u) => {
        if (alive) setUrl(u);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [rec.file_path, rec.has_video]);

  useEffect(() => {
    if (editing) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [editing]);

  const commit = () => {
    const next = draft.trim();
    if (next && next !== rec.name) onRename(next);
    setEditing(false);
  };

  const cancel = () => {
    setDraft(rec.name);
    setEditing(false);
  };

  const row = (
    <div className="recorder-row-inner recorder-take group relative flex flex-col gap-2 p-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {!rec.has_video && (
          <span className="recorder-take-icon" aria-hidden>
            <MicIcon size={16} />
          </span>
        )}
        {rec.has_video && (
          // Mouse shortcut into the player; the Play button below is the
          // accessible control, so the poster itself stays out of the a11y tree.
          <div
            ref={thumbRef}
            className="take-thumb cursor-pointer"
            onClick={onPlayVideo}
            aria-hidden
          >
            {poster ? (
              <img src={poster} alt="" className="h-full w-full object-cover" draggable={false} />
            ) : (
              <div className="flex h-full w-full items-center justify-center t-tertiary">
                <VideoIcon size={16} />
              </div>
            )}
            <div className="take-thumb-play recorder-scrim absolute inset-0 flex items-center justify-center">
              <PlayIcon size={14} />
            </div>
            <span className="absolute bottom-0.5 right-0.5 recorder-scrim rounded-full px-1 text-meta leading-tight tabular-nums">
              {formatDuration(rec.duration_ms, { unit: 'ms', includeHours: 'never' })}
            </span>
          </div>
        )}
        <div
          className="min-w-[min(9rem,100%)] flex-1 basis-0"
          onDoubleClick={() => !editing && setEditing(true)}
        >
          {editing ? (
            <Input
              ref={inputRef}
              size="sm"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onBlur={commit}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  commit();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  cancel();
                }
              }}
            />
          ) : (
            <div className="select-none">
              <div className="truncate text-body font-medium t-primary">{rec.name}</div>
              <div className="flex items-center gap-1 truncate text-meta t-tertiary">
                {formatWhen(rec.created_at)}
                {rec.device ? ` · ${shortDeviceLabel(rec.device)}` : ''}
              </div>
            </div>
          )}
        </div>

        {/* Actions cluster — in a narrow column it wraps under the name as
            one right-aligned row instead of crushing the title. */}
        <div className="ml-auto flex shrink-0 items-center">
        {rec.has_video ? (
          <IconButton onClick={onPlayVideo} title="Play in the editor">
            <PlayIcon size={13} />
          </IconButton>
        ) : (
          <IconButton
            onClick={onPlayVideo}
            title={
              rec.has_reference
                ? 'Open in the editor — mixer, render, first click vs the reference mic'
                : 'Open in the editor — mixer, trim, render'
            }
          >
            <SlidersIcon size={13} />
          </IconButton>
        )}

        {onExportMix && rec.tracks?.some((t) => !t.muted && t.gain > 0) && (
          <IconButton
            onClick={onExportMix}
            disabled={mixing}
            title={
              mixing
                ? 'Exporting the mix…'
                : `Export mix — a new take with ${rec.tracks.length} backing track${
                    rec.tracks.length === 1 ? '' : 's'
                  } mixed in`
            }
          >
            <WaveformIcon size={13} className={mixing ? 'motion-safe:animate-pulse' : undefined} />
          </IconButton>
        )}

        {/* Favorite stays visible — it conveys state, not just an action. */}
        <IconButton
          onClick={onToggleFavorite}
          title={rec.favorite ? 'Unfavorite' : 'Favorite'}
          active={rec.favorite}
        >
          <StarIcon size={14} filled={rec.favorite} />
        </IconButton>

        {!editing && (
          // Secondary actions reveal on hover / keyboard focus of the tile.
          <div className="flex items-center opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 motion-reduce:transition-none">
            <IconButton onClick={() => setEditing(true)} title="Rename">
              <PencilIcon size={13} />
            </IconButton>
            <IconButton onClick={onReveal} title="Reveal in Finder">
              <FolderIcon size={14} />
            </IconButton>
            <IconButton onClick={onDelete} title="Delete" tone="danger">
              <TrashIcon size={13} />
            </IconButton>
          </div>
        )}
        </div>
      </div>

      {url && !rec.has_video && (
        <AudioPlayer
          src={url}
          loader="url"
          display="waveform"
          durationHint={rec.duration_ms / 1000}
          abLoop
          className="!my-0"
        />
      )}
    </div>
  );

  // A freshly captured take expands its height (0fr → 1fr) while fading in, so
  // the rows below slide down smoothly instead of snapping to make room. The
  // wrapper grid is what makes the collapsible height animatable.
  return justAdded ? <div className="recorder-row-enter">{row}</div> : row;
};
