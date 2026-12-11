import { Kbd } from '../../shared/ui/Kbd';
import { Button } from '../../shared/ui/Button';
import { formatBytes, type QualityOption } from './api';

interface QualityPickerProps {
  options: QualityOption[];
  selected: QualityOption | null;
  onSelect: (option: QualityOption) => void;
  onDownload: () => void;
}

export const QualityPicker = ({
  options,
  selected,
  onSelect,
  onDownload,
}: QualityPickerProps) => (
  <>
    {/* Single-line pill track (same `.seg` look as `SegmentedControl`).
        Kept hand-rolled because the picker allows a `null` selection and
        exposes toggle buttons (`aria-pressed`) rather than radios. It
        scrolls horizontally instead of wrapping — a wrapped pill track
        breaks the 999px-radius shape. */}
    <div
      className="seg flex min-w-0 overflow-x-auto text-meta font-medium"
      role="group"
      aria-label="Quality"
    >
      {options.map((q) => {
        const on = selected?.format_id === q.format_id;
        return (
          <button
            key={q.format_id}
            type="button"
            onClick={() => onSelect(q)}
            aria-pressed={on}
            className={`shrink-0 whitespace-nowrap px-2.5 py-1 rounded-full ${on ? 'on' : ''}`}
          >
            {q.label}
            {q.est_size && (
              <span className={`text-[10px] ml-1 ${on ? 'opacity-70' : 't-tertiary'}`}>
                {formatBytes(q.est_size)}
              </span>
            )}
          </button>
        );
      })}
    </div>
    <Button
      variant="solid"
      tone="accent"
      onClick={onDownload}
      disabled={!selected}
      trailingIcon={<Kbd>↵</Kbd>}
    >
      Download
    </Button>
  </>
);
