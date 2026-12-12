import type { ContextMenuItem } from '../../../shared/ui/ContextMenu';
import { CopyIcon, LinkIcon, RefreshIcon, ScissorsIcon, TrashIcon } from '../../../shared/ui/icons';
import { clipEnd, findClip, type Timeline } from './timeline.types';
import type { useClipEditing } from './useClipEditing';

type ClipEditing = ReturnType<typeof useClipEditing>;

/**
 * Right-click menu of a clip (the clip is selected first — the actions reach
 * the whole selection, like their keys): split at the playhead, lift /
 * ripple delete, duplicate after it, link / unlink, default fades, reset the
 * level and fades, and IN / OUT around it.
 */
export const clipMenuItems = (
  doc: Timeline,
  clipId: string,
  clips: ClipEditing,
  opts: { now: number; locked: boolean; onRegion: (start: number, end: number) => void },
): ContextMenuItem[] => {
  const hit = findClip(doc, clipId);
  if (!hit) return [];
  const { clip } = hit;
  const off = opts.locked;
  const at = opts.now * 1000;
  const canSplit = at > clip.at_ms && at < clipEnd(clip);
  const sel = [...clips.selection].map((id) => findClip(doc, id)?.clip.link ?? null);
  const oneGroup = sel.length > 1 && sel[0] !== null && sel.every((l) => l === sel[0]);
  const untouched = [...clips.selection].every((id) => {
    const c = findClip(doc, id)?.clip;
    return !c || (c.gain_db === 0 && c.fade_in_ms === 0 && c.fade_out_ms === 0);
  });
  return [
    {
      kind: 'action',
      label: 'Split at playhead',
      shortcut: '⌘K',
      icon: <ScissorsIcon size={12} />,
      disabled: off || !canSplit,
      onSelect: () => clips.splitAtPlayhead(false),
    },
    { kind: 'action', label: 'Duplicate after it', icon: <CopyIcon size={12} />, disabled: off, onSelect: clips.duplicate },
    {
      kind: 'action',
      label: oneGroup ? 'Unlink' : 'Link',
      shortcut: '⌘L',
      icon: <LinkIcon size={12} />,
      disabled: off || (!oneGroup && clips.selection.size < 2),
      onSelect: clips.toggleLink,
    },
    { kind: 'separator' },
    { kind: 'action', label: 'Default fades', shortcut: '⌘D', disabled: off, onSelect: clips.defaultFades },
    {
      kind: 'action',
      label: 'Reset level and fades',
      icon: <RefreshIcon size={12} />,
      disabled: off || untouched,
      onSelect: clips.resetClips,
    },
    {
      kind: 'action',
      label: 'Set IN / OUT to this clip',
      onSelect: () => opts.onRegion(clip.at_ms / 1000, clipEnd(clip) / 1000),
    },
    { kind: 'separator' },
    {
      kind: 'action',
      label: 'Delete (leave the gap)',
      shortcut: '⌫',
      tone: 'danger',
      icon: <TrashIcon size={12} />,
      disabled: off,
      onSelect: () => clips.deleteSelection(false),
    },
    {
      kind: 'action',
      label: 'Ripple delete',
      shortcut: '⇧⌫',
      tone: 'danger',
      disabled: off,
      onSelect: () => clips.deleteSelection(true),
    },
  ];
};
