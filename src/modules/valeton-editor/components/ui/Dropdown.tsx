import { type ReactNode, useEffect, useRef, useState } from 'react';
import { Tooltip } from '../../../../shared/ui/Tooltip';

interface Props {
  label: ReactNode;
  disabled?: boolean;
  buttonClass?: string;
  dataId?: string;
  title?: string;
  align?: 'left' | 'right';
  children: (close: () => void) => ReactNode;
}

/** Дропдаун на React (замість Bootstrap JS): клік відкриває меню,
   клік поза межами / по пункту — закриває. */
export const Dropdown = ({
  label,
  disabled,
  buttonClass = 'btn btn-soft',
  dataId,
  title,
  align = 'left',
  children,
}: Props) => {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node))
        setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  return (
    <div className="relative" ref={ref}>
      {/* Shared CSS Tooltip instead of the native `title=` — the label also
          doubles as the accessible name for icon-only triggers. */}
      <Tooltip label={open ? undefined : title} side="bottom">
        <button
          type="button"
          data-id={dataId}
          className={buttonClass}
          disabled={disabled}
          aria-label={title}
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          {label}
        </button>
      </Tooltip>
      {open && (
        <ul
          className={`ve-menu absolute z-40 mt-1 w-max min-w-[13rem] rounded-xl p-1 ${
            align === 'right' ? 'right-0' : 'left-0'
          }`}
        >
          {children(() => setOpen(false))}
        </ul>
      )}
    </div>
  );
};

interface ItemProps {
  onClick: () => void;
  dataId?: string;
  children: ReactNode;
}

export const DropdownItem = ({ onClick, dataId, children }: ItemProps) => (
  <li>
    <button
      type="button"
      data-id={dataId}
      className="block w-full cursor-pointer rounded-lg px-3 py-1.5 text-left text-body whitespace-nowrap text-ve-text hover:bg-[var(--bg-hover)]"
      onClick={onClick}
    >
      {children}
    </button>
  </li>
);
