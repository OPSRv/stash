import { useState } from 'react';
import { CopyIcon } from '../../../shared/ui/icons';
import { Toggle } from '../../../shared/ui/Toggle';
import { reorderEffects, toggleBlock } from '../lib/actions';
import { BLOCKS, modelName } from '../lib/blocks';
import { setState, useStore } from '../store/store';
import { BLOCK_ROLE, BlockGlyph } from './BlockGlyph';

type DropPos = 'before' | 'after' | null;

/** Signal chain — the hero of the editor: a 5×2 grid of flat effect cards
   (slot code, block glyph, model name, on/off switch) with drag&drop
   reordering. Click opens the block's parameter card; double-click or the
   switch toggles it. On = accent-soft surface + accent glyph, off = muted;
   the open block carries the accent ring.
   Responsive: once stacked above the parameter card (< 1024 px) the rows get
   a fixed height; below 768 px the chain becomes one horizontally swipeable
   row (the chain is linear, the open block's knobs stay right below it, and
   drag&drop keeps its left/right drop logic). */
export const SignalChain = () => {
  const order = useStore((s) => s.order);
  const enabled = useStore((s) => s.enabled);
  const selected = useStore((s) => s.selected);
  const locked = useStore((s) => s.locked);
  const openCard = useStore((s) => s.openCard);
  const nsOn = useStore((s) => s.enabled[9]);
  const copiedKey = useStore((s) => s.copiedBlock?.key);
  const cabModels = useStore((s) => s.cabModels);
  const nsModels = useStore((s) => s.nsModels);

  const [dragged, setDragged] = useState<number | null>(null);
  const [dropOn, setDropOn] = useState<{ block: number; pos: DropPos } | null>(
    null,
  );

  const clearDrag = () => {
    setDragged(null);
    setDropOn(null);
  };

  const onDrop = (target: number) => {
    if (
      dragged === null ||
      dragged === target ||
      !dropOn ||
      dropOn.block !== target ||
      !dropOn.pos
    ) {
      clearDrag();
      return;
    }
    const next = order.filter((b) => b !== dragged);
    const ti = next.indexOf(target);
    next.splice(dropOn.pos === 'before' ? ti : ti + 1, 0, dragged);
    reorderEffects(next);
    clearDrag();
  };

  return (
    <div
      id="btn_list"
      className="grid min-h-0 flex-1 grid-cols-5 grid-rows-2 gap-(--sp-gap) @max-5xl:flex-none @max-5xl:grid-rows-[repeat(2,10rem)] @max-3xl:grid-flow-col @max-3xl:grid-cols-none @max-3xl:grid-rows-[10rem] @max-3xl:auto-cols-[9.5rem] @max-3xl:snap-x @max-3xl:snap-mandatory @max-3xl:overflow-x-auto"
      aria-label="Signal chain"
    >
      {order.map((b, pos) => {
        const block = BLOCKS[b];
        const on = enabled[b];
        const danger = (block.key === 'amp' || block.key === 'cab') && nsOn;
        const isOpen = openCard === block.key;
        const dropSide = dropOn?.block === b && dropOn.pos ? dropOn.pos : null;
        const name = modelName(block, selected[b], cabModels, nsModels);

        // Surface: danger pair (AMP/CAB with NS on) → semantic danger;
        // on → accent-soft; off → plain pane.
        const surface = danger
          ? 've-chain-card--danger'
          : on
            ? 've-chain-card--on'
            : '';

        return (
          <div
            key={b}
            data-id={`order_${b}`}
            className={`ve-chain-card group relative min-h-0 @max-3xl:snap-start ${surface} ${isOpen ? 've-chain-card--open' : ''} ${
              block.draggable && !locked ? 'cursor-grab' : ''
            } ${dragged === b ? 'opacity-50' : ''} ${locked ? 'opacity-50' : ''}`}
            draggable={block.draggable && !locked}
            onDragStart={() => block.draggable && setDragged(b)}
            onDragEnd={clearDrag}
            onDragOver={(e) => {
              e.preventDefault();
              if (dragged === null || dragged === b) return;
              const rect = e.currentTarget.getBoundingClientRect();
              const before = e.clientX - rect.left < rect.width / 2;
              if (before && block.dropBefore) setDropOn({ block: b, pos: 'before' });
              else if (!before && block.dropAfter) setDropOn({ block: b, pos: 'after' });
              else setDropOn({ block: b, pos: null });
            }}
            onDrop={(e) => {
              e.preventDefault();
              onDrop(b);
            }}
          >
            {/* Whole card is the select target; the switch sits on top of it
                as a sibling (never a nested interactive element). */}
            <button
              type="button"
              data-id={`${block.key}_button`}
              aria-pressed={isOpen}
              aria-label={`${block.label} — ${name}${on ? '' : ' (off)'}`}
              className="absolute inset-0 rounded-[inherit] ring-focus disabled:cursor-default"
              disabled={locked}
              onClick={() => setState({ openCard: block.key })}
              onDoubleClick={() => !locked && toggleBlock(block.key, !on)}
            />
            <div className="pointer-events-none relative flex h-full flex-col p-4">
              <div className="flex items-center gap-2">
                <span className="text-meta font-semibold tabular-nums t-tertiary">
                  {String(pos + 1).padStart(2, '0')}
                </span>
                <span className="text-body font-semibold tracking-wide t-primary">{block.label}</span>
                {copiedKey === block.key && (
                  // Clipboard badge: this block was copied (⌘C) and can be
                  // pasted into the same slot of another patch (⌘V).
                  <span
                    data-id={`${block.key}_copied`}
                    className="inline-flex h-5 w-5 items-center justify-center rounded-full accent-fg [background:var(--accent-soft)]"
                    aria-hidden
                  >
                    <CopyIcon size={12} />
                  </span>
                )}
              </div>
              <span className="ve-chain-glyph mt-auto mb-3 inline-flex h-11 w-11 items-center justify-center rounded-full">
                <BlockGlyph blockKey={block.key} size={22} />
              </span>
              <span className="truncate text-title font-medium t-primary">
                {name}
              </span>
              <span className="truncate text-meta t-tertiary">{BLOCK_ROLE[block.key]}</span>
            </div>
            <span className="absolute top-3.5 right-3.5">
              <Toggle
                checked={on}
                disabled={locked}
                dataId={`${block.key}_chain_switch`}
                label={`${block.label} on/off`}
                onChange={(next) => toggleBlock(block.key, next)}
              />
            </span>
            {dropSide && (
              // Drop marker while dragging — a solid accent bar in the gutter.
              <span
                aria-hidden
                className={`pointer-events-none absolute inset-y-3 w-1 rounded-full bg-ve-accent ${
                  dropSide === 'before' ? '-left-[10px]' : '-right-[10px]'
                }`}
              />
            )}
          </div>
        );
      })}
    </div>
  );
};
