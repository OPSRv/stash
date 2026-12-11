import { useState } from 'react';
import { Card } from '../../../shared/ui/Card';
import { EmptyState } from '../../../shared/ui/EmptyState';
import { IconButton } from '../../../shared/ui/IconButton';
import { CopyIcon, PasteIcon, SendToAiIcon } from '../../../shared/ui/icons';
import { PedalSelect } from '../../../shared/ui/PedalSelect';
import { Toggle } from '../../../shared/ui/Toggle';
import { changeModel, changeParam, toggleBlock } from '../lib/actions';
import { copyBlock, pasteBlock } from '../lib/blockClipboard';
import { type BlockConfig, modelName, modelsFor } from '../lib/blocks';
import type { ParamDef } from '../lib/constants';
import { paramDefs } from '../lib/protocol';
import { useStore } from '../store/store';
import { BLOCK_ROLE, BlockGlyph } from './BlockGlyph';
import { SendBlockModal } from './modals/SendBlockModal';
import { useNotify } from './useNotify';
import { TempoBar } from './TempoBar';
import { Knob } from './ui/Knob';
import { ParamToggle } from './ui/ParamToggle';

const isBinary = (def: ParamDef) =>
  def[3] === 0 && def[4] === 1 && def[5] === 1;

const Arrow = ({ dir }: { dir: 'prev' | 'next' }) => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path
      d={dir === 'prev' ? 'M10 4l-4 4 4 4' : 'M6 4l4 4-4 4'}
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

/** Параметр-перелік: у підписі список варіантів через " / " (напр.
   "MidFreq 220Hz / 450Hz / …"). Перший токен — назва + перший варіант. */
const enumParts = (label: string) => {
  const parts = label.split(' / ').map((s) => s.trim());
  if (parts.length < 2) return null;
  const sp = parts[0].lastIndexOf(' ');
  const name = sp > 0 ? parts[0].slice(0, sp) : parts[0];
  const first = sp > 0 ? parts[0].slice(sp + 1) : parts[0];
  return { name, options: [first, ...parts.slice(1)] };
};

/** Parameter card of the open block: model name as the title, copy / paste /
    send in the header, an on/off + model picker row, then the parameters as
    a grid of large flat knobs / switches that uses the card's full width. */
export const EffectCard = ({ block }: { block: BlockConfig }) => {
  const { index, key } = block;
  const locked = useStore((s) => s.locked);
  const enabled = useStore((s) => s.enabled[index]);
  const selected = useStore((s) => s.selected[index]);
  const params = useStore((s) => s.params[index]);
  const cabModels = useStore((s) => s.cabModels);
  const nsModels = useStore((s) => s.nsModels);
  const copied = useStore((s) => s.copiedBlock);
  const notify = useNotify();
  const [sendOpen, setSendOpen] = useState(false);
  const canPaste = !locked && copied?.key === key;

  const defs = paramDefs(index, selected);
  const models = modelsFor(block, cabModels, nsModels);
  const hasParams = defs.some((def) => def[0]);
  const hasNav = block.hasPicker && models.length > 1;

  // Циклічний крок по моделях (за краєм → інший кінець). Раніше жив у
  // IconPicker; now drives the prev/next arrows around the model select.
  const stepModel = (dir: 1 | -1) => {
    if (models.length <= 1) return;
    const i = models.findIndex((m) => m.value === selected);
    const base = i < 0 ? 0 : i;
    const next = (base + dir + models.length) % models.length;
    changeModel(key, models[next].value);
  };

  const name = modelName(block, selected, cabModels, nsModels);

  return (
    <Card
      rounded="card"
      padding="lg"
      className="flex h-full min-h-0 flex-col"
      ariaLabel={`${block.label} parameters`}
      heading={<span data-id={`${key}_card`}>{name}</span>}
      subheading={`${block.label} · ${BLOCK_ROLE[key]}`}
      headerIcon={<BlockGlyph blockKey={key} size={18} />}
      headerAction={
        <>
          {/* Move a block's settings between patches (⌘C / ⌘V). */}
          <IconButton
            size="lg"
            title={`Copy ${block.label} settings (⌘C)`}
            disabled={locked}
            data-testid={`${key}_copy`}
            onClick={() => notify(() => copyBlock(key))}
          >
            <CopyIcon />
          </IconButton>
          <IconButton
            size="lg"
            title={
              canPaste
                ? `Paste ${block.label} settings (⌘V)`
                : copied
                  ? `Clipboard holds ${copied.key.toUpperCase()} — can't paste into ${block.label}`
                  : `Paste ${block.label} settings — copy a ${block.label} first`
            }
            disabled={!canPaste}
            data-testid={`${key}_paste`}
            onClick={() => notify(() => pasteBlock(key))}
          >
            <PasteIcon />
          </IconButton>
          <IconButton
            size="lg"
            title={`Copy ${block.label} to another patch…`}
            disabled={locked}
            data-testid={`${key}_send`}
            onClick={() => setSendOpen(true)}
          >
            <SendToAiIcon />
          </IconButton>
        </>
      }
    >
      {sendOpen && <SendBlockModal block={block} open onClose={() => setSendOpen(false)} />}

      {/* On/off + model row. */}
      <div className="flex shrink-0 items-center gap-2">
        <Toggle
          checked={enabled}
          disabled={locked}
          dataId={`${key}_switch`}
          label={`${block.label} on/off`}
          onChange={(on) => toggleBlock(key, on)}
        />
        <span className="mr-2 w-7 text-body t-secondary">{enabled ? 'On' : 'Off'}</span>
        {block.hasPicker && (
          <div className="flex min-w-0 flex-1 items-center gap-1 rounded-full p-1 [background:var(--bg-elev)]">
            {hasNav && (
              <IconButton
                data-testid={`${key}_prev`}
                disabled={locked}
                title="Previous model"
                onClick={() => stepModel(-1)}
              >
                <Arrow dir="prev" />
              </IconButton>
            )}
            <PedalSelect
              dataId={`${key}_icon_strip`}
              className="min-w-0 flex-1"
              disabled={locked || models.length === 0}
              value={selected}
              placeholder={block.label}
              options={models.map((m) => ({ value: m.value, label: m.text }))}
              onChange={(v) => changeModel(key, v)}
            />
            {hasNav && (
              <IconButton
                data-testid={`${key}_next`}
                disabled={locked}
                title="Next model"
                onClick={() => stepModel(1)}
              >
                <Arrow dir="next" />
              </IconButton>
            )}
          </div>
        )}
      </div>

      {hasParams ? (
        <div className="mt-6 min-h-0 flex-1 overflow-y-auto">
          {/* 3 per row in the 420 px side card; once the card spans the
              stacked column (< 1024 px) more fit per row, back to 3 on a phone. */}
          <div className="flex flex-wrap justify-center gap-y-6 pb-1 [&>*]:w-1/3 @max-5xl:[&>*]:w-1/5 @max-3xl:[&>*]:w-1/4 @max-2xl:[&>*]:w-1/3">
            {defs.map((def, i) => {
              if (!def[0]) return null;
              const value = params?.[i] ?? def[2];
              const en = enumParts(def[1]);
              if (en) {
                const idx = Math.round((value - def[3]) / def[5]);
                return (
                  <Knob
                    key={i}
                    label={en.name}
                    display={en.options[idx] ?? ''}
                    value={value}
                    min={def[3]}
                    max={def[4]}
                    step={def[5]}
                    disabled={locked}
                    dataId={`${key}_p${i}_value`}
                    onChange={(v) => changeParam(key, i, v)}
                  />
                );
              }
              return isBinary(def) ? (
                <ParamToggle
                  key={i}
                  label={def[1]}
                  value={value}
                  disabled={locked}
                  dataId={`${key}_p${i}_value`}
                  onChange={(v) => changeParam(key, i, v)}
                />
              ) : (
                <Knob
                  key={i}
                  label={def[1]}
                  value={value}
                  min={def[3]}
                  max={def[4]}
                  step={def[5]}
                  disabled={locked}
                  dataId={`${key}_p${i}_value`}
                  onChange={(v) => changeParam(key, i, v)}
                />
              );
            })}
          </div>
        </div>
      ) : (
        <div className="min-h-0 flex-1">
          <EmptyState variant="compact" title="No parameters" description="This block has no adjustable parameters." />
        </div>
      )}

      {/* Delay tempo: division / BPM drive the delay time. */}
      {key === 'dly' && <TempoBar />}
    </Card>
  );
};
