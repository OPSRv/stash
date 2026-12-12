import { useEffect, useRef, useState } from 'react';
import { Button } from '../../../shared/ui/Button';
import { NumberInput } from '../../../shared/ui/NumberInput';
import { AV_OFFSET_LIMIT_MS } from '../recorder.constants';
import { formatOffsetValue } from '../tracks.utils';

type Props = {
  /** Offset being previewed (ms, > 0 = audio later). */
  pending: number;
  previewing: boolean;
  locked: boolean;
  onChange: (ms: number) => void;
};

/** The take's A/V offset in the A1 header: a badge that turns into a number
 *  field (Esc / blur closes it). */
export const OffsetBadge = ({ pending, previewing, locked, onChange }: Props) => {
  const [editing, setEditing] = useState(false);
  const ref = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (!editing) return;
    ref.current?.focus();
    ref.current?.select();
  }, [editing]);

  if (editing) {
    return (
      <div
        className="absolute left-1 top-1/2 z-10 w-28 -translate-y-1/2"
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setEditing(false);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            setEditing(false);
          }
        }}
      >
        <NumberInput
          ref={ref}
          size="sm"
          value={pending}
          min={-AV_OFFSET_LIMIT_MS}
          max={AV_OFFSET_LIMIT_MS}
          step={1}
          hideStepper
          suffix="ms"
          ariaLabel="Audio offset in ms (positive delays the audio)"
          onChange={(v) => onChange(v ?? 0)}
        />
      </div>
    );
  }
  return (
    <Button
      size="xs"
      variant={previewing ? 'soft' : 'ghost'}
      tone={previewing ? 'accent' : 'neutral'}
      className="shrink-0 tabular-nums"
      disabled={locked}
      onClick={() => setEditing(true)}
      title="Audio offset — click to type it in ms (⇧-drag the audio lane to slip it)"
    >
      {formatOffsetValue(pending)}
      {/* The unit gives way in a phone-narrow mixer column (the title says ms). */}
      <span className="take-offset-unit">&nbsp;ms</span>
    </Button>
  );
};
