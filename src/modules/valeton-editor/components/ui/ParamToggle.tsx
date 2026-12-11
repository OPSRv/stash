import { Toggle } from '../../../../shared/ui/Toggle';

interface Props {
  label: string;
  value: number;
  disabled: boolean;
  dataId?: string;
  onChange: (value: number) => void;
}

/** Binary (0/1) parameter — Bright / Trail / +3dB … — as the shared switch,
 *  laid out in the same 84 px cell + caption as a `Knob` so the grid stays
 *  even. */
export const ParamToggle = ({ label, value, disabled, dataId, onChange }: Props) => (
  <div className="flex flex-col items-center gap-2 select-none">
    <span className="flex h-[84px] flex-col items-center justify-center gap-2">
      <Toggle
        checked={value === 1}
        disabled={disabled}
        dataId={dataId}
        label={label}
        onChange={(on) => onChange(on ? 1 : 0)}
      />
      <span className="text-title font-medium t-primary">{value === 1 ? 'On' : 'Off'}</span>
    </span>
    <span className="max-w-[96px] truncate text-center text-meta t-tertiary">{label}</span>
  </div>
);
