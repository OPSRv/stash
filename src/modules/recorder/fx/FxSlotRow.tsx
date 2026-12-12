import { Badge } from '../../../shared/ui/Badge';
import { IconButton } from '../../../shared/ui/IconButton';
import { Toggle } from '../../../shared/ui/Toggle';
import { ArrowDownIcon, ArrowUpIcon, SlidersIcon, TrashIcon } from '../../../shared/ui/icons';
import type { FxFormat } from './fx.types';

type Props = {
  index: number;
  count: number;
  name: string;
  vendor: string;
  format: FxFormat;
  bypass: boolean;
  /** Shown instead of the vendor (load / render failure). */
  error?: string;
  /** Tooltip of the plugin-window button. */
  openTitle: string;
  canOpen: boolean;
  /** Its window is open right now. */
  windowOpen?: boolean;
  onMove: (to: number) => void;
  onRemove: () => void;
  onOpen: () => void;
  onBypass: (bypass: boolean) => void;
};

/** One plugin of a chain: position, name / vendor (or its error), reorder +
 *  remove on hover, the plugin window and a bypass toggle. Shared by the
 *  recorder's FX rack and the take editor's track FX. */
export const FxSlotRow = ({
  index,
  count,
  name,
  vendor,
  format,
  bypass,
  error,
  openTitle,
  canOpen,
  windowOpen = false,
  onMove,
  onRemove,
  onOpen,
  onBypass,
}: Props) => (
  <div className="group fx-slot flex items-center gap-2 px-2 py-1.5" data-bypassed={bypass || undefined}>
    <span className="t-tertiary text-meta tabular-nums w-4 shrink-0 text-right">{index + 1}</span>
    <div className="min-w-0 flex-1">
      <div className="flex items-center gap-1.5">
        <span className="t-primary text-body truncate">{name || 'Plugin'}</span>
        <Badge tone="neutral">{format === 'au' ? 'AU' : 'VST3'}</Badge>
      </div>
      {error ? (
        <p className="text-meta text-[color:var(--color-danger-fg)] truncate" title={error}>
          {error}
        </p>
      ) : (
        vendor && <p className="t-tertiary text-meta truncate">{vendor}</p>
      )}
    </div>
    <div className="fx-slot-actions flex items-center gap-0.5 opacity-0 group-hover:opacity-100 focus-within:opacity-100">
      <IconButton title="Move up" disabled={index === 0} onClick={() => onMove(index - 1)}>
        <ArrowUpIcon size={13} />
      </IconButton>
      <IconButton title="Move down" disabled={index === count - 1} onClick={() => onMove(index + 1)}>
        <ArrowDownIcon size={13} />
      </IconButton>
      <IconButton title="Remove from chain" tone="danger" onClick={onRemove}>
        <TrashIcon size={13} />
      </IconButton>
    </div>
    <IconButton title={openTitle} disabled={!canOpen} active={windowOpen} onClick={onOpen}>
      <SlidersIcon size={14} />
    </IconButton>
    <Toggle checked={!bypass} onChange={(on) => onBypass(!on)} label={bypass ? `Enable ${name}` : `Bypass ${name}`} />
  </div>
);
