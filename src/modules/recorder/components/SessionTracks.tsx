import { useRef, useState } from 'react';
import { Button } from '../../../shared/ui/Button';
import { ContextMenu, type ContextMenuItem } from '../../../shared/ui/ContextMenu';
import { IconButton } from '../../../shared/ui/IconButton';
import { RangeSlider } from '../../../shared/ui/RangeSlider';
import {
  PlusIcon,
  SpeakerIcon,
  SpeakerMutedIcon,
  TrashIcon,
  WaveformIcon,
} from '../../../shared/ui/icons';
import { formatDuration } from '../../../shared/format/duration';
import type { BackingPatch } from '../api';
import { DRUMS_BARS_OPTIONS, type BackingTrack } from '../recorder.constants';

type Props = {
  tracks: BackingTrack[];
  busy: 'file' | 'drums' | null;
  error: string | null;
  /** A take is armed / rolling — the session is frozen until it's saved. */
  locked: boolean;
  canRenderDrums: boolean;
  onAddFile: () => void;
  onAddDrums: (bars: number) => void;
  onUpdate: (id: string, patch: BackingPatch) => void;
  onRemove: (id: string) => void;
  onDismissError: () => void;
};

const formatLen = (ms: number) =>
  ms > 0 ? formatDuration(ms, { unit: 'ms', includeHours: 'never' }) : '—';

/** "Backing" strip above the transport: the lanes that play under the next
 *  take (after the count-in) and get saved next to it — never baked in. */
export const SessionTracks = ({
  tracks,
  busy,
  error,
  locked,
  canRenderDrums,
  onAddFile,
  onAddDrums,
  onUpdate,
  onRemove,
  onDismissError,
}: Props) => {
  const addRef = useRef<HTMLDivElement | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);

  const openMenu = () => {
    const r = addRef.current?.getBoundingClientRect();
    if (r) setMenu({ x: r.left, y: r.bottom + 4 });
  };

  const items: ContextMenuItem[] = [
    { kind: 'action', label: 'Audio file…', icon: <WaveformIcon size={12} />, onSelect: onAddFile },
    { kind: 'separator' },
    ...DRUMS_BARS_OPTIONS.map(
      (bars): ContextMenuItem => ({
        kind: 'action',
        label: `Drums groove · ${bars} bars`,
        disabled: !canRenderDrums,
        onSelect: () => onAddDrums(bars),
      }),
    ),
  ];

  return (
    <section className="recorder-backing shrink-0" aria-label="Backing tracks for the next take">
      <div className="flex min-h-8 items-center gap-2">
        <span className="text-body font-medium t-primary">Backing</span>
        {tracks.length === 0 && (
          <span className="min-w-0 truncate text-meta t-tertiary">
            Plays under the next take, kept as separate lanes
          </span>
        )}
        <div ref={addRef} className="ml-auto shrink-0">
          <Button
            size="sm"
            variant="soft"
            leadingIcon={<PlusIcon size={12} />}
            disabled={locked || busy !== null}
            loading={busy !== null}
            onClick={openMenu}
            aria-haspopup="menu"
            aria-expanded={menu !== null}
            title="Add a backing track: an audio file or the drum machine's groove"
          >
            Track
          </Button>
        </div>
      </div>

      {tracks.length > 0 && (
        <ul className="mt-2 flex flex-col gap-2">
          {tracks.map((t) => (
            <li
              key={t.id}
              className="recorder-backing-row group relative flex h-10 items-center gap-2 rounded-(--r-card-inner) pr-1.5 pl-3"
              data-muted={t.muted || undefined}
            >
              <span className="min-w-0 flex-1 truncate text-body t-primary" title={t.name}>
                {t.name}
              </span>
              <span className="shrink-0 text-meta tabular-nums t-tertiary">{formatLen(t.duration_ms)}</span>
              <div className="flex w-20 shrink-0 items-center">
                <RangeSlider
                  label={`${t.name} volume`}
                  min={0}
                  max={1}
                  step={0.05}
                  value={t.gain}
                  disabled={locked}
                  onChange={(gain) => onUpdate(t.id, { gain })}
                />
              </div>
              {/* Mute conveys state — always visible. */}
              <IconButton
                onClick={() => onUpdate(t.id, { muted: !t.muted })}
                active={t.muted}
                disabled={locked}
                title={t.muted ? `Unmute ${t.name}` : `Mute ${t.name}`}
              >
                {t.muted ? <SpeakerMutedIcon size={14} /> : <SpeakerIcon size={14} />}
              </IconButton>
              <div className="opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                <IconButton
                  onClick={() => onRemove(t.id)}
                  disabled={locked}
                  tone="danger"
                  title={`Remove ${t.name}`}
                  tooltipSide="left"
                >
                  <TrashIcon size={14} />
                </IconButton>
              </div>
            </li>
          ))}
        </ul>
      )}

      {error && (
        <div className="mt-2 flex items-center gap-1" role="alert">
          <p className="min-w-0 flex-1 truncate text-meta text-[color:var(--color-danger-fg)]" title={error}>
            {error}
          </p>
          <Button size="xs" onClick={onDismissError}>
            Dismiss
          </Button>
        </div>
      )}

      <ContextMenu
        open={menu !== null}
        x={menu?.x ?? 0}
        y={menu?.y ?? 0}
        items={items}
        onClose={() => {
          setMenu(null);
          // Hand focus back to the opener (the menu took it).
          addRef.current?.querySelector('button')?.focus();
        }}
        label="Add a backing track"
      />
    </section>
  );
};
