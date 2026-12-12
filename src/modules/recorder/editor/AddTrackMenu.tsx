import { useState } from 'react';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { ContextMenu } from '../../../shared/ui/ContextMenu';
import { IconButton } from '../../../shared/ui/IconButton';
import { MicIcon, PlusIcon, UploadIcon, VideoIcon } from '../../../shared/ui/icons';
import { withPopupPinned } from '../../../shared/util/withPopupPinned';
import { recorderMediaImport } from '../api';
import type { TimelineOp } from './timeline.types';

/** What the import dialog offers (anything ffmpeg reads is tried; formats
 *  the web view can't play are converted on import). */
export const MEDIA_EXTS = ['wav', 'mp3', 'flac', 'm4a', 'aiff', 'aif', 'ogg', 'aac', 'opus', 'mp4', 'mov', 'm4v', 'webm', 'mkv', 'avi'];

/** Is `path` a file the import takes (by extension)? */
export const isImportable = (path: string): boolean => MEDIA_EXTS.includes(path.split('.').pop()?.toLowerCase() ?? '');

/** Import `paths` one after another at `atMs` (on `track` when given);
 *  resolves to the first error, or null. Each placed file arrives through
 *  `recorder:timeline` (undoable). */
export const importMediaFiles = async (takeId: string, paths: string[], atMs: number, track: string | null): Promise<string | null> => {
  for (const path of paths) {
    try {
      await recorderMediaImport({ takeId, path, atMs: Math.max(0, Math.round(atMs)), ...(track ? { track } : {}) });
    } catch (e) {
      return `${path.split('/').pop()}: ${String(e)}`;
    }
  }
  return null;
};

type Props = {
  takeId: string;
  disabled: boolean;
  /** Add an empty track (one undo step). */
  onEdit: (ops: TimelineOp[]) => void;
  /** Where an import lands (ms) — the playhead. */
  at: () => number;
  onError: (message: string | null) => void;
};

/**
 * The tracks toolbar's "+" menu: a new audio track, a new video track (on
 * top of the picture stack) or "Import media…" — an audio / video file
 * copied into the take and placed at the playhead (a video gets a picture
 * track + its sound linked on an audio track).
 */
export const AddTrackMenu = ({ takeId, disabled, onEdit, at, onError }: Props) => {
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [busy, setBusy] = useState(false);

  const importMedia = async () => {
    onError(null);
    const picked = await withPopupPinned(() =>
      openDialog({
        multiple: false,
        directory: false,
        title: 'Import audio or video into this take',
        filters: [{ name: 'Audio / video', extensions: MEDIA_EXTS }],
      }),
    ).catch(() => null);
    const path = typeof picked === 'string' ? picked : null;
    if (!path) return;
    setBusy(true);
    try {
      // The placed timeline arrives through `recorder:timeline` (undoable).
      await recorderMediaImport({ takeId, path, atMs: Math.round(at()) });
    } catch (e) {
      onError(String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <IconButton
        title={busy ? 'Importing…' : 'Add a track or import media'}
        tooltipSide="top"
        disabled={disabled || busy}
        onClick={(e) => {
          const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
          setMenu({ x: r.left, y: r.bottom + 2 });
        }}
      >
        <PlusIcon size={14} />
      </IconButton>
      <ContextMenu
        open={menu !== null}
        x={menu?.x ?? 0}
        y={menu?.y ?? 0}
        label="Add to the timeline"
        onClose={() => setMenu(null)}
        items={[
          {
            kind: 'action',
            label: 'Audio track',
            icon: <MicIcon size={12} />,
            onSelect: () => onEdit([{ op: 'add_track', kind: 'audio' }]),
          },
          {
            kind: 'action',
            label: 'Video track (on top)',
            icon: <VideoIcon size={12} />,
            onSelect: () => onEdit([{ op: 'add_track', kind: 'video' }]),
          },
          { kind: 'separator' },
          {
            kind: 'action',
            label: 'Import media…',
            icon: <UploadIcon size={12} />,
            onSelect: () => void importMedia(),
          },
        ]}
      />
    </>
  );
};
