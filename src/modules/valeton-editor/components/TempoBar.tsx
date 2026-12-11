import { setBpm, setDivision, tapTempo, toggleGlobalBPM } from '../lib/actions';
import { Button } from '../../../shared/ui/Button';
import { IconButton } from '../../../shared/ui/IconButton';
import { PlusIcon } from '../../../shared/ui/icons';
import { RangeSlider } from '../../../shared/ui/RangeSlider';
import { Toggle } from '../../../shared/ui/Toggle';
import { useStore } from '../store/store';
import type { TapDivision } from '../store/types';

const DIVISIONS: { value: TapDivision; title: string }[] = [
  { value: 'quarter', title: 'Quarter note' },
  { value: 'eighth', title: 'Eighth note' },
  { value: 'dotted', title: 'Dotted eighth' },
];

/** SVG-гліф ноти: чверть / восьма / чверть з крапкою. Колір — `currentColor`. */
const NoteGlyph = ({ kind }: { kind: TapDivision }) => (
  <svg viewBox="0 0 26 26" className="h-[18px] w-[18px]" aria-hidden="true">
    <g fill="currentColor">
      <ellipse cx="8" cy="19" rx="4.6" ry="3.3" transform="rotate(-24 8 19)" />
      <rect x="11.6" y="5.4" width="1.9" height="13.9" rx="0.9" />
      {kind === 'eighth' && (
        <path d="M13.5 5.5 C 19 6.5 20.6 10.8 17.9 14.4 C 19.9 11 18.7 8.3 13.5 8.9 Z" />
      )}
      {kind === 'dotted' && <circle cx="17" cy="18.4" r="1.8" />}
    </g>
  </svg>
);

/** Delay-block tempo: note division, TAP, ±1 steps, a chunky BPM slider and
 *  the Global tempo switch. Division and BPM directly recompute the delay
 *  time (see `setDivision` / `setBpm` in `actions.ts`), which is why the
 *  control lives in the DLY card. */
export const TempoBar = () => {
  const locked = useStore((s) => s.locked);
  const tapDivision = useStore((s) => s.tapDivision);
  const globalBPMOn = useStore((s) => s.globalBPMOn);
  const bpm = useStore((s) => s.bpm);

  return (
    <div className="mt-4 shrink-0 rounded-(--r-card-inner) p-4 [background:var(--bg-elev)]">
      <div className="flex items-center gap-2">
        <div className="flex items-baseline gap-1.5">
          <span className="text-heading font-light tabular-nums t-primary" data-id="dly_bpm_readout">
            {bpm}
          </span>
          <span className="text-meta t-tertiary">BPM</span>
        </div>
        <div className="ml-auto flex items-center gap-1">
          {DIVISIONS.map((d) => (
            <IconButton
              key={d.value}
              data-testid={`tap_${d.value}`}
              disabled={locked}
              active={tapDivision === d.value}
              title={d.title}
              onClick={() => setDivision(d.value)}
            >
              <NoteGlyph kind={d.value} />
            </IconButton>
          ))}
        </div>
      </div>
      <RangeSlider
        className="mt-3"
        data-testid="global_bpm_value"
        label="Delay BPM"
        disabled={locked}
        min={40}
        max={240}
        step={1}
        value={bpm}
        onChange={(v) => setBpm(v)}
      />
      <div className="mt-3 flex items-center gap-2">
        <Button
          size="sm"
          variant="soft"
          tone="accent"
          data-id="btn_tap"
          disabled={locked}
          onClick={() => tapTempo()}
        >
          Tap
        </Button>
        <IconButton
          data-testid="btn_tap_minus"
          title="BPM -1"
          disabled={locked}
          onClick={() => setBpm(bpm - 1)}
        >
          <MinusGlyph />
        </IconButton>
        <IconButton
          data-testid="btn_tap_plus"
          title="BPM +1"
          disabled={locked}
          onClick={() => setBpm(bpm + 1)}
        >
          <PlusIcon size={14} />
        </IconButton>
        <span className="ml-auto text-body t-secondary">Global tempo</span>
        <Toggle
          checked={globalBPMOn}
          disabled={locked}
          dataId="globalbpm_switch"
          label="Global tempo"
          onChange={(on) => toggleGlobalBPM(on)}
        />
      </div>
    </div>
  );
};

const MinusGlyph = () => (
  <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
    <rect x="3" y="7.2" width="10" height="1.6" rx="0.8" fill="currentColor" />
  </svg>
);
