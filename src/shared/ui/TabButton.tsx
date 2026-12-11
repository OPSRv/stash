import { forwardRef, type ReactNode } from 'react';
import { Tooltip } from './Tooltip';

type TabButtonProps = {
  label: string;
  icon?: ReactNode;
  active: boolean;
  onClick: () => void;
  onHover?: () => void;
};

/// One tab of the floating pill nav (see PopupShell). Inactive tabs are
/// 40 px round icon-only buttons whose title lives in the shared Tooltip;
/// the active tab expands to icon + label. The lime fill itself is the
/// sliding indicator drawn by the shell behind the buttons, so the button
/// only switches its ink to `--accent-fg`. A tab without an icon always
/// shows its label (nothing else would identify it).
export const TabButton = forwardRef<HTMLButtonElement, TabButtonProps>(
  ({ label, icon, active, onClick, onHover }, ref) => {
    const showLabel = active || !icon;
    return (
      <Tooltip label={showLabel ? undefined : label} side="bottom">
        <button
          ref={ref}
          type="button"
          onClick={onClick}
          onMouseEnter={onHover}
          onFocus={onHover}
          aria-current={active ? 'true' : undefined}
          aria-label={label}
          className={`hit-slop relative h-10 rounded-full text-body font-semibold inline-flex shrink-0 items-center justify-center gap-2 whitespace-nowrap cursor-pointer ring-focus transition-colors duration-150 motion-reduce:transition-none [&_svg]:w-[18px] [&_svg]:h-[18px] ${
            showLabel ? 'pl-3 pr-4' : 'w-10'
          } ${
            active
              ? '[color:var(--accent-fg)]'
              : 't-secondary hover:t-primary hover:[background:var(--bg-hover)]'
          }`}
        >
          {icon && <span className="inline-flex shrink-0">{icon}</span>}
          {showLabel && <span>{label}</span>}
        </button>
      </Tooltip>
    );
  },
);
TabButton.displayName = 'TabButton';
