import type { ReactNode } from 'react';
import './Row.css';

type RowProps = {
  primary: ReactNode;
  secondary?: ReactNode;
  icon?: ReactNode;
  iconTint?: string;
  iconColor?: string;
  meta?: ReactNode;
  actions?: ReactNode;
  active?: boolean;
  pinned?: boolean;
  onSelect?: (e?: React.MouseEvent) => void;
  /// Right-click handler. Receives the original event so callers can
  /// call `preventDefault()` to suppress the native menu (the global
  /// `contextMenuGuard` already does that for non-editable targets,
  /// but row-level context menus should still consume the event so it
  /// doesn't bubble to window-level listeners).
  onContextMenu?: (e: React.MouseEvent) => void;
  selected?: boolean;
  /// Touch layout for action-heavy rows: on a coarse pointer inside a
  /// compact container (< 672 px) the actions move to a second line under
  /// the text, while `meta` stays on the first line beside it. Default
  /// (off) keeps the single-line layout everywhere.
  stackActions?: boolean;
  className?: string;
};

export const Row = ({
  primary,
  secondary,
  icon,
  iconTint = 'var(--color-surface-raised)',
  iconColor = 'var(--fg)',
  meta,
  actions,
  active = false,
  pinned = false,
  onSelect,
  onContextMenu,
  selected = false,
  stackActions = false,
  className = '',
}: RowProps) => {
  const classes = [
    'group row-base relative mx-2 rounded-[var(--r-card-inner)] flex items-center gap-3.5 px-3 py-2.5 min-h-14 cursor-pointer select-none',
    selected ? 'row-selected' : '',
    stackActions ? 'row-stack' : '',
    active ? 'row-active' : pinned ? 'row-pinned' : '',
    className,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div
      role="option"
      aria-selected={active ? 'true' : 'false'}
      onClick={(e) => onSelect?.(e)}
      onContextMenu={onContextMenu}
      className={classes}
    >
      {icon && (
        <div
          className="row-icon w-9 h-9 rounded-xl flex items-center justify-center shrink-0 overflow-hidden"
          style={{ background: iconTint, color: iconColor }}
        >
          {icon}
        </div>
      )}
      <div className="row-text flex-1 min-w-0">
        <div className="t-primary text-body truncate">{primary}</div>
        {secondary && <div className="t-tertiary text-meta truncate">{secondary}</div>}
      </div>
      {actions && (
        <div className="row-actions flex items-center gap-1 shrink-0 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity duration-150 motion-reduce:transition-none">
          {actions}
        </div>
      )}
      {meta && <div className="row-meta flex items-center gap-2 shrink-0">{meta}</div>}
    </div>
  );
};
