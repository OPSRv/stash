import { useEffect, useRef, useState } from 'react';
import { formatDuration } from '../../../shared/format/duration';
import { IconButton } from '../../../shared/ui/IconButton';
import { Input } from '../../../shared/ui/Input';
import { ArrowDownIcon, ArrowUpIcon, CloseIcon, FolderIcon, PencilIcon, StarIcon } from '../../../shared/ui/icons';
import { revealFile } from '../../../shared/util/revealFile';
import type { Recording } from '../recorder.constants';

const formatWhen = (epochMs: number): string =>
  new Date(epochMs).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

type Props = {
  rec: Recording;
  onClose: () => void;
  onPrev?: () => void;
  onNext?: () => void;
  onToggleFavorite: () => void;
  onRename: (name: string) => void;
};

/** The editor's header — a floating row on the canvas: take name + meta
 *  (rename in place), round actions. */
export const EditorHeader = ({ rec, onClose, onPrev, onNext, onToggleFavorite, onRename }: Props) => {
  const renameRef = useRef<HTMLInputElement | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState(rec.name);

  // Another take: stop renaming the previous one.
  const [shownId, setShownId] = useState(rec.id);
  if (shownId !== rec.id) {
    setShownId(rec.id);
    setRenaming(false);
  }

  useEffect(() => {
    if (renaming) {
      renameRef.current?.focus();
      renameRef.current?.select();
    }
  }, [renaming]);

  const startRename = () => {
    setDraft(rec.name);
    setRenaming(true);
  };
  const commitRename = () => {
    const next = draft.trim();
    if (next && next !== rec.name) onRename(next);
    setRenaming(false);
  };

  const meta = [formatWhen(rec.created_at), rec.camera ?? null, formatDuration(rec.duration_ms, { unit: 'ms', includeHours: 'never' })]
    .filter(Boolean)
    .join(' · ');

  return (
    <div className="flex h-10 shrink-0 items-center gap-2 px-1">
      <div className="min-w-0 flex-1">
        {renaming ? (
          <Input
            ref={renameRef}
            size="sm"
            value={draft}
            aria-label="Take name"
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commitRename}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                commitRename();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                setRenaming(false);
              }
            }}
          />
        ) : (
          <div className="flex min-w-0 flex-col">
            <span className="truncate text-title font-medium t-primary">{rec.name}</span>
            <span className="truncate text-meta t-tertiary">{meta}</span>
          </div>
        )}
      </div>
      <IconButton size="lg" onClick={() => onPrev?.()} disabled={!onPrev} title="Previous take (Page Up)">
        <ArrowUpIcon size={14} />
      </IconButton>
      <IconButton size="lg" onClick={() => onNext?.()} disabled={!onNext} title="Next take (Page Down)">
        <ArrowDownIcon size={14} />
      </IconButton>
      <IconButton size="lg" onClick={onToggleFavorite} active={rec.favorite} title={rec.favorite ? 'Unfavorite' : 'Favorite'}>
        <StarIcon size={14} filled={rec.favorite} />
      </IconButton>
      <IconButton size="lg" onClick={startRename} title="Rename">
        <PencilIcon size={13} />
      </IconButton>
      <IconButton size="lg" onClick={() => void revealFile(rec.file_path)} title="Reveal in Finder">
        <FolderIcon size={14} />
      </IconButton>
      <IconButton size="lg" onClick={onClose} title="Close (Esc)" tooltipSide="left">
        <CloseIcon size={14} />
      </IconButton>
    </div>
  );
};
