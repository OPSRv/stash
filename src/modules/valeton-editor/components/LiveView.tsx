import { toggleBlock } from '../lib/actions';
import { BLOCKS, modelName } from '../lib/blocks';
import { nextPatch, prevPatch } from '../lib/transport';
import { IconButton } from '../../../shared/ui/IconButton';
import { useStore } from '../store/store';
import { BLOCK_ROLE, BlockGlyph } from './BlockGlyph';
import { IconChevronLeft, IconChevronRight } from './ui/icons';

const LIVE_ORDER = [0, 1, 2, 9, 3, 4, 5, 6, 7, 8];

/** Live view: a stage-sized patch card (number at display size, name, big
 *  prev / next) over a 5×2 grid of stomp cards — each card toggles its block.
 *  Same flat card language as the signal chain: on = accent-soft surface +
 *  accent glyph, off = muted pane. */
export const LiveView = () => {
  const locked = useStore((s) => s.locked);
  const enabled = useStore((s) => s.enabled);
  const selected = useStore((s) => s.selected);
  const cabModels = useStore((s) => s.cabModels);
  const nsModels = useStore((s) => s.nsModels);
  const number = useStore((s) => s.currentPatchNumber);
  const name = useStore((s) => s.patchNames[s.currentPatchNumber] ?? 'GP-5');

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col gap-(--sp-gap)">
      <div className="flex shrink-0 items-center gap-6 rounded-[var(--r-card)] p-(--sp-card) [background:var(--bg-pane)] @max-2xl:gap-2">
        <span>
          <IconButton size="lg" data-testid="live_prev" title="Previous patch" disabled={locked} onClick={() => prevPatch()}>
            <IconChevronLeft />
          </IconButton>
        </span>
        <div className="flex min-w-0 flex-1 items-baseline justify-center gap-5 @max-2xl:gap-3">
          <strong data-id="live_number" className="text-display accent-fg tabular-nums">
            {String(number).padStart(2, '0')}
          </strong>
          <span data-id="live_name" className="truncate text-heading font-medium t-primary">
            {name}
          </span>
        </div>
        <span>
          <IconButton size="lg" data-testid="live_next" title="Next patch" disabled={locked} onClick={() => nextPatch()}>
            <IconChevronRight />
          </IconButton>
        </span>
      </div>

      <div className="grid min-h-0 flex-1 grid-cols-5 grid-rows-2 gap-(--sp-gap) @max-2xl:flex-none @max-2xl:grid-cols-2 @max-2xl:grid-rows-none @max-2xl:auto-rows-[9rem]">
        {LIVE_ORDER.map((b) => {
          const block = BLOCKS[b];
          const on = enabled[b];
          const model = modelName(block, selected[b], cabModels, nsModels);
          return (
            <button
              key={b}
              type="button"
              data-id={`${block.key}_live`}
              aria-pressed={on}
              aria-label={`${block.label} — ${model}`}
              className={`ve-chain-card flex min-h-0 min-w-0 flex-col items-center justify-center gap-3 p-4 text-center @max-2xl:gap-2 ring-focus disabled:opacity-50 ${
                on ? 've-chain-card--on' : ''
              }`}
              disabled={locked}
              onClick={() => toggleBlock(block.key, !on)}
            >
              <span className="ve-chain-glyph inline-flex h-16 w-16 items-center justify-center rounded-full">
                <BlockGlyph blockKey={block.key} size={30} />
              </span>
              <span className="text-heading font-semibold tracking-wide t-primary">{block.label}</span>
              <span className="w-full truncate text-body t-secondary">{model}</span>
              <span className="text-meta t-tertiary">{on ? 'On' : BLOCK_ROLE[block.key]}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
};
