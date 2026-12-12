import { useEffect, useRef, useState } from 'react';
import { ConfirmDialog } from '../../../shared/ui/ConfirmDialog';
import { ContextMenu, type ContextMenuItem } from '../../../shared/ui/ContextMenu';
import { IconButton } from '../../../shared/ui/IconButton';
import { Input } from '../../../shared/ui/Input';
import { ArrowDownIcon, ArrowUpIcon, MoreHorizontalIcon, PencilIcon, TrashIcon } from '../../../shared/ui/icons';
import { isUserTrack, type Track } from './timeline.types';

/** Track-level actions a header offers (rename, reorder, remove). */
export type TrackActions = {
  onRename: (trackId: string, name: string) => void;
  /** Move among the tracks of the same kind (−1 = up, +1 = down). */
  onMove: (trackId: string, delta: -1 | 1) => void;
  onRemove: (trackId: string) => void;
  /** Position among the tracks of its kind, and how many there are. */
  placeOf: (trackId: string) => { index: number; count: number };
  locked: boolean;
};

/**
 * A track's name with its actions: double-click (or "Rename…") edits it in
 * place, the "⋯" button (revealed on hover / focus of the header) opens a
 * menu to rename, move up / down among the tracks of its kind, or remove a
 * track the user added — confirmed when it still holds clips.
 */
export const TrackTitle = ({ track, actions }: { track: Track; actions: TrackActions | null }) => {
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState(track.name);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [confirm, setConfirm] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!renaming) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [renaming]);

  const startRename = () => {
    if (!actions || actions.locked) return;
    setDraft(track.name);
    setRenaming(true);
  };
  const commit = () => {
    setRenaming(false);
    const name = draft.trim();
    if (actions && name && name !== track.name) actions.onRename(track.id, name);
  };

  if (renaming) {
    return (
      <Input
        ref={inputRef}
        size="sm"
        className="take-track-rename min-w-0 flex-1"
        aria-label={`Rename ${track.name}`}
        value={draft}
        maxLength={80}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Enter') commit();
          else if (e.key === 'Escape') setRenaming(false);
        }}
      />
    );
  }

  const place = actions?.placeOf(track.id) ?? { index: 0, count: 1 };
  const removable = isUserTrack(track.id);
  const items: ContextMenuItem[] = actions
    ? [
        { kind: 'action', label: 'Rename…', icon: <PencilIcon size={12} />, onSelect: startRename, disabled: actions.locked },
        {
          kind: 'action',
          label: track.kind === 'video' ? 'Move up (in front)' : 'Move up',
          icon: <ArrowUpIcon size={12} />,
          onSelect: () => actions.onMove(track.id, -1),
          disabled: actions.locked || place.index <= 0,
        },
        {
          kind: 'action',
          label: track.kind === 'video' ? 'Move down (behind)' : 'Move down',
          icon: <ArrowDownIcon size={12} />,
          onSelect: () => actions.onMove(track.id, 1),
          disabled: actions.locked || place.index >= place.count - 1,
        },
        ...(removable
          ? ([
              { kind: 'separator' },
              {
                kind: 'action',
                label: 'Remove track',
                icon: <TrashIcon size={12} />,
                tone: 'danger',
                disabled: actions.locked,
                onSelect: () => (track.clips.length > 0 ? setConfirm(true) : actions.onRemove(track.id)),
              },
            ] as ContextMenuItem[])
          : []),
      ]
    : [];

  return (
    <>
      <span
        className="take-mix-name min-w-0 flex-1 truncate text-meta"
        title={actions ? `${track.name} — double-click to rename` : track.name}
        onDoubleClick={startRename}
      >
        {track.name}
      </span>
      {actions && (
        <span className="take-track-menu shrink-0 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
          <IconButton
            size="sm"
            title={`${track.name} options`}
            onClick={(e) => {
              const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
              setMenu({ x: r.left, y: r.bottom + 2 });
            }}
          >
            <MoreHorizontalIcon size={12} />
          </IconButton>
        </span>
      )}
      <ContextMenu
        open={menu !== null}
        x={menu?.x ?? 0}
        y={menu?.y ?? 0}
        items={items}
        onClose={() => setMenu(null)}
        label={`${track.name} track actions`}
      />
      {actions && (
        <ConfirmDialog
          open={confirm}
          title={`Remove “${track.name}”?`}
          description={`Its ${track.clips.length} clip${track.clips.length === 1 ? '' : 's'} leave the timeline (undo brings them back; source files stay).`}
          confirmLabel="Remove track"
          tone="danger"
          onConfirm={() => {
            setConfirm(false);
            actions.onRemove(track.id);
          }}
          onCancel={() => setConfirm(false)}
        />
      )}
    </>
  );
};
