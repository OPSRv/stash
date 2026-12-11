type ToggleProps = {
  checked: boolean;
  onChange: (next: boolean) => void;
  label?: string;
  /** Locks the switch (dimmed, not focusable by click). */
  disabled?: boolean;
  /** Forwarded as `data-id` (module automation hooks). */
  dataId?: string;
};

/// 44 × 26 switch (bento redesign — chunky, thumb-friendly). On: accent track with an `--accent-fg` knob (dark ink on
/// bright accents like lime, white otherwise). Off: neutral `--bg-track`
/// with a light-grey knob.
export const Toggle = ({ checked, onChange, label, disabled, dataId }: ToggleProps) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    aria-label={label}
    disabled={disabled}
    data-id={dataId}
    onClick={() => onChange(!checked)}
    className="hit-slop relative shrink-0 w-11 h-[26px] rounded-full ring-focus disabled:opacity-40 disabled:cursor-not-allowed transition-colors duration-150 motion-reduce:transition-none"
    style={{
      background: checked ? 'var(--stash-accent)' : 'var(--bg-track)',
    }}
  >
    <span
      className="absolute top-[3px] w-5 h-5 rounded-full transition-[left,background-color] duration-150 motion-reduce:transition-none"
      style={{
        left: checked ? 21 : 3,
        background: checked ? 'var(--accent-fg)' : 'var(--toggle-knob-off)',
        boxShadow: 'var(--shadow-sm)',
      }}
    />
  </button>
);
