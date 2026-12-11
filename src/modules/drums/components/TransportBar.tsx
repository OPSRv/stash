import { useState } from 'react';
import { NumberInput } from '../../../shared/ui/NumberInput';
import { Button } from '../../../shared/ui/Button';
import { Card } from '../../../shared/ui/Card';
import { IconButton } from '../../../shared/ui/IconButton';
import { DownloadIcon, PauseIcon, PlayIcon, PlusIcon } from '../../../shared/ui/icons';
import { RangeSlider } from '../../../shared/ui/RangeSlider';
import { SegmentedControl } from '../../../shared/ui/SegmentedControl';
import { Select } from '../../../shared/ui/Select';
import {
  BPM_MAX,
  BPM_MIN,
  KIT_LABELS,
  KITS,
  METERS,
  SWING_MAX,
  type DrumKit,
  type DrumsState,
  type Meter,
} from '../lib/model';
import { GENRES, genreOf } from '../lib/presets';

const CUSTOM = '__custom';

type Props = {
  state: DrumsState;
  isPlaying: boolean;
  onToggle: () => void;
  onPreset: (id: string) => void;
  onPatch: (patch: Partial<DrumsState>) => void;
  onTap: () => void;
  onExport: () => void;
};

const MinusGlyph = () => (
  <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
    <rect x="3" y="7.2" width="10" height="1.6" rx="0.8" fill="currentColor" />
  </svg>
);

/** Small caption above a control inside a card. */
const FieldLabel = ({ children }: { children: string }) => (
  <span className="t-tertiary text-meta">{children}</span>
);

/** The drum machine's top row: three bento cards — Tempo (play + the BPM
 *  as the hero numeral), Groove (genre · variation · kit, export) and Feel
 *  (meter · length · swing). Rendered as the cells of the caller's grid. */
export const TransportBar = ({ state, isPlaying, onToggle, onPreset, onPatch, onTap, onExport }: Props) => {
  // The genre picker remembers the last genre even after a hand edit turns
  // the pattern "Custom", so the variation list stays meaningful.
  const [genreId, setGenreId] = useState(() => genreOf(state.preset_id)?.id ?? GENRES[0].id);
  const presetGenre = genreOf(state.preset_id)?.id;
  if (presetGenre && presetGenre !== genreId) setGenreId(presetGenre);
  const genre = GENRES.find((g) => g.id === genreId) ?? GENRES[0];
  const inGenre = genre.variants.some((v) => v.id === state.preset_id);
  const variant = genre.variants.find((v) => v.id === state.preset_id);

  const variationOptions = [
    ...(inGenre ? [] : [{ value: CUSTOM, label: 'Custom' }]),
    ...genre.variants.map((v) => ({ value: v.id, label: v.name })),
  ];

  const nudgeBpm = (d: number) => onPatch({ bpm: state.bpm + d });
  const tripletGrid = state.meter === '12/8';
  const playLabel = isPlaying ? 'Stop (Space)' : 'Play (Space)';

  return (
    <>
      <Card
        rounded="card"
        padding="lg"
        className="flex min-w-0 flex-col"
        ariaLabel="Tempo"
        heading="Tempo"
        subheading={`${state.meter} · ${state.bars === 2 ? '2 bars' : '1 bar'}`}
        headerAction={
          <Button size="sm" variant="soft" tone="accent" onClick={onTap} title="Tap tempo">
            Tap
          </Button>
        }
      >
        {/* Wraps in a narrow card: the typed entry + nudges drop under the
            play button / numeral instead of overlapping the numeral. */}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
          <Button
            variant="solid"
            tone="accent"
            shape="square"
            size="lg"
            className="!h-14 !w-14 shrink-0"
            onClick={onToggle}
            title={playLabel}
            aria-label={playLabel}
            aria-pressed={isPlaying}
          >
            {isPlaying ? <PauseIcon size={22} /> : <PlayIcon size={22} />}
          </Button>
          <div className="flex min-w-0 items-baseline gap-1.5" role="group" aria-label="Tempo">
            <span className="text-display tabular-nums t-primary" aria-live="polite">
              {state.bpm}
            </span>
            <span className="text-body t-tertiary">BPM</span>
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-2">
            {/* Typed entry for an exact tempo (kept from the old transport row). */}
            <div className="w-16">
              <NumberInput
                size="sm"
                value={state.bpm}
                onChange={(v) => v !== null && onPatch({ bpm: v })}
                min={BPM_MIN}
                max={BPM_MAX}
                hideStepper
                ariaLabel="Tempo (BPM)"
                className="text-center tabular-nums"
              />
            </div>
            <IconButton size="lg" title="Slower (−1 BPM)" onClick={() => nudgeBpm(-1)}>
              <MinusGlyph />
            </IconButton>
            <IconButton size="lg" title="Faster (+1 BPM)" onClick={() => nudgeBpm(1)}>
              <PlusIcon size={14} />
            </IconButton>
          </div>
        </div>
        <RangeSlider
          className="mt-4"
          label="Tempo (BPM)"
          min={BPM_MIN}
          max={BPM_MAX}
          step={1}
          value={state.bpm}
          onChange={(v) => onPatch({ bpm: v })}
        />
      </Card>

      <Card
        rounded="card"
        padding="lg"
        className="flex min-w-0 flex-col"
        ariaLabel="Groove"
        heading="Groove"
        subheading={variant ? `${genre.name} · ${variant.name}` : 'Custom pattern'}
        headerAction={
          <Button size="sm" variant="soft" tone="accent" leadingIcon={<DownloadIcon />} onClick={onExport}>
            Export
          </Button>
        }
      >
        {/* Selects stretch to their grid cell (Select has no width prop). */}
        <div className="grid grid-cols-2 gap-3 [&_.relative.inline-block]:w-full [&_.relative.inline-block>button]:w-full">
          <div className="flex min-w-0 flex-col gap-1.5">
            <FieldLabel>Genre</FieldLabel>
            <Select<string>
              size="sm"
              value={genre.id}
              onChange={(id) => {
                setGenreId(id);
                const g = GENRES.find((x) => x.id === id);
                if (g) onPreset(g.variants[0].id);
              }}
              options={GENRES.map((g) => ({ value: g.id, label: g.name }))}
              label="Genre"
            />
          </div>
          <div className="flex min-w-0 flex-col gap-1.5">
            <FieldLabel>Variation</FieldLabel>
            <Select<string>
              size="sm"
              value={inGenre && state.preset_id ? state.preset_id : CUSTOM}
              onChange={(id) => id !== CUSTOM && onPreset(id)}
              options={variationOptions}
              label="Variation"
            />
          </div>
        </div>
        <div className="mt-3 flex flex-col gap-1.5">
          <FieldLabel>Kit</FieldLabel>
          <SegmentedControl<DrumKit>
            size="sm"
            className="w-full [&>*]:flex-1"
            value={state.kit}
            onChange={(kit) => onPatch({ kit })}
            options={KITS.map((k) => ({
              value: k,
              label: KIT_LABELS[k],
              title:
                k === 'acoustic'
                  ? 'Recorded studio kit (Virtuosity Drums)'
                  : k === 'rock'
                    ? 'Big recorded rock kit (Big Rusty Drums)'
                    : 'Synthesized analog drum machine',
            }))}
            ariaLabel="Drum kit"
          />
        </div>
      </Card>

      <Card rounded="card" padding="lg" className="flex min-w-0 flex-col" ariaLabel="Feel" heading="Feel">
        {/* Two fields that wrap onto separate lines in a narrow card. */}
        <div className="flex flex-wrap gap-x-4 gap-y-3">
          <div className="flex min-w-0 flex-col gap-1.5">
            <FieldLabel>Time signature</FieldLabel>
            <SegmentedControl<Meter>
              size="sm"
              value={state.meter}
              onChange={(meter) => onPatch({ meter })}
              options={METERS.map((m) => ({ value: m, label: m }))}
              ariaLabel="Time signature"
            />
          </div>
          <div className="flex min-w-0 flex-col gap-1.5">
            <FieldLabel>Length</FieldLabel>
            <SegmentedControl<'1' | '2'>
              size="sm"
              value={state.bars === 2 ? '2' : '1'}
              onChange={(b) => onPatch({ bars: b === '2' ? 2 : 1 })}
              options={[
                { value: '1', label: '1 bar' },
                { value: '2', label: '2 bars', title: 'Two-bar pattern — room for a fill' },
              ]}
              ariaLabel="Pattern length"
            />
          </div>
        </div>
        <div className={`mt-3 flex flex-col gap-1.5 ${tripletGrid ? 'opacity-40' : ''}`}>
          <div className="flex items-center justify-between">
            <FieldLabel>
              {tripletGrid ? 'Swing — triplet grid, the swing is in the pattern' : 'Swing'}
            </FieldLabel>
            <span className="t-secondary text-meta tabular-nums">{Math.round(state.swing * 100)}%</span>
          </div>
          <RangeSlider
            value={Math.round(state.swing * 100)}
            onChange={(v) => onPatch({ swing: v / 100 })}
            max={SWING_MAX * 100}
            label="Swing amount — delays every off-16th"
            disabled={tripletGrid}
          />
        </div>
      </Card>
    </>
  );
};
