import { RangeSlider } from '../../../shared/ui/RangeSlider';
import { changeGlobalVol, changePatchVol } from '../lib/actions';
import { useStore } from '../store/store';

const Level = ({
  label,
  value,
  disabled,
  testId,
  onChange,
}: {
  label: string;
  value: number;
  disabled: boolean;
  testId: string;
  onChange: (v: number) => void;
}) => (
  <div className="flex items-center gap-3 @max-2xl:min-w-0 @max-2xl:flex-1">
    <span className="text-meta font-medium t-tertiary">{label}</span>
    <RangeSlider
      className="!w-[72px] @max-2xl:!w-auto @max-2xl:min-w-0 @max-2xl:flex-1"
      label={label}
      data-testid={testId}
      disabled={disabled}
      min={0}
      max={100}
      step={1}
      value={value}
      onChange={onChange}
    />
    <span className="w-8 text-right text-title font-medium tabular-nums t-primary">{value}</span>
  </div>
);

/** Patch master levels — global output and the patch's own volume — as one
 *  floating pill of two chunky sliders with the value read out large. The
 *  delay tempo lives in the DLY card (`TempoBar`). */
export const MasterBar = () => {
  const locked = useStore((s) => s.locked);
  const globalVol = useStore((s) => s.globalVol);
  const patchVOL = useStore((s) => s.patchVOL);

  return (
    <div className="flex h-12 shrink-0 items-center gap-4 rounded-full px-4 [background:var(--bg-pane)] @max-2xl:order-2 @max-2xl:w-full">
      <Level
        label="Vol"
        value={globalVol}
        disabled={locked}
        testId="global_vol_value"
        onChange={(v) => changeGlobalVol(v)}
      />
      <Level
        label="Patch"
        value={patchVOL}
        disabled={locked}
        testId="patch_vol_value"
        onChange={(v) => changePatchVol(v)}
      />
    </div>
  );
};
