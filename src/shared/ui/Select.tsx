import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ChevronIcon, SelectCheckIcon } from './Select.icons';
import { Tooltip } from './Tooltip';

export type SelectOption<T extends string> = { value: T; label: string };

type SelectProps<T extends string> = {
  value: T;
  onChange: (next: T) => void;
  options: SelectOption<T>[];
  label?: string;
  placeholder?: string;
  disabled?: boolean;
  /** Where the popup opens. `auto` flips up when there isn't enough room below. */
  placement?: 'bottom' | 'top' | 'auto';
  /** Trigger size. `sm` (32 px) for card-header / toolbar controls, `md` (40 px) for form rows. */
  size?: 'sm' | 'md';
  /** When set, the trigger renders as an icon-only button (no label text /
   *  chevron) styled like `IconButton`. The current selection is surfaced via
   *  a tooltip. Used where space is tight (e.g. the recorder source picker). */
  icon?: ReactNode;
  /** Auxiliary content pinned below the options list, inside the same popup
   *  but *outside* the `role="listbox"` (so it doesn't interfere with option
   *  navigation). Use for a related control that belongs with the choice —
   *  e.g. the recorder's input-gain slider sits under its mic list. */
  footer?: ReactNode;
};

/** Gap kept between the popup and the edge of whatever would clip it. */
const EDGE_MARGIN = 8;

/** Horizontal span the popup can occupy without being clipped or making a
 *  scroller scroll sideways: the viewport intersected with every ancestor
 *  that clips / scrolls on the x axis (e.g. a stacked page scroller). */
const horizontalBounds = (from: HTMLElement) => {
  let left = EDGE_MARGIN;
  let right = window.innerWidth - EDGE_MARGIN;
  for (let el = from.parentElement; el && el !== document.body; el = el.parentElement) {
    const cs = getComputedStyle(el);
    // `display: contents` boxes don't clip (and measure as 0 × 0).
    if (cs.overflowX === 'visible' || cs.display === 'contents') continue;
    const r = el.getBoundingClientRect();
    const inner = r.left + el.clientLeft;
    left = Math.max(left, inner + EDGE_MARGIN);
    right = Math.min(right, inner + el.clientWidth - EDGE_MARGIN);
  }
  return { left, right: Math.max(left, right) };
};

export const Select = <T extends string>({
  value,
  onChange,
  options,
  label,
  placeholder,
  disabled,
  placement = 'bottom',
  size = 'md',
  icon,
  footer,
}: SelectProps<T>) => {
  const listId = useId();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  // `popupRef` is the popup *container* (used for outside-click + placement
  // measurement); `listRef` is the inner `<ul role="listbox">` (focus + scroll
  // bookkeeping). They split so an optional footer can live in the container
  // without being part of the listbox.
  const popupRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);
  const [open, setOpen] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const [resolvedPlacement, setResolvedPlacement] = useState<'bottom' | 'top'>(
    placement === 'top' ? 'top' : 'bottom',
  );
  // Horizontal fit: the popup opens left-aligned under the trigger, then
  // shifts / narrows so it never leaves the visible area (narrow popup,
  // phone, a trigger near the right edge).
  const [fit, setFit] = useState<{ shift: number; maxWidth: number } | null>(null);

  const selectedIndex = useMemo(
    () => Math.max(0, options.findIndex((o) => o.value === value)),
    [options, value]
  );
  const selected = options[selectedIndex];

  const openMenu = useCallback(() => {
    if (disabled) return;
    setHighlight(selectedIndex);
    setOpen(true);
  }, [disabled, selectedIndex]);

  const close = useCallback(() => {
    setOpen(false);
    triggerRef.current?.focus();
  }, []);

  const commit = useCallback(
    (idx: number) => {
      const opt = options[idx];
      if (!opt) return;
      onChange(opt.value);
      setOpen(false);
      triggerRef.current?.focus();
    },
    [options, onChange]
  );

  // Close when clicking outside.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (triggerRef.current?.contains(t) || popupRef.current?.contains(t)) return;
      setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  // Resolve placement whenever the popup opens (auto = flip up if the popup
  // would otherwise overflow the viewport below the trigger).
  useLayoutEffect(() => {
    if (!open) return;
    if (placement !== 'auto') {
      setResolvedPlacement(placement);
      return;
    }
    const trigger = triggerRef.current;
    const popup = popupRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const popupHeight = popup?.offsetHeight ?? 0;
    const spaceBelow = window.innerHeight - rect.bottom;
    const spaceAbove = rect.top;
    const fitsBelow = spaceBelow >= popupHeight + 8;
    setResolvedPlacement(fitsBelow || spaceBelow >= spaceAbove ? 'bottom' : 'top');
  }, [open, placement, options.length]);

  useLayoutEffect(() => {
    if (!open) {
      setFit(null);
      return;
    }
    const measure = () => {
      const trigger = triggerRef.current;
      const popup = popupRef.current;
      if (!trigger || !popup) return;
      const b = horizontalBounds(trigger);
      const maxWidth = b.right - b.left;
      const width = Math.min(popup.offsetWidth, maxWidth);
      const start = trigger.getBoundingClientRect().left;
      let shift = Math.min(0, b.right - (start + width));
      if (start + shift < b.left) shift = b.left - start;
      setFit((f) =>
        f && f.shift === shift && f.maxWidth === maxWidth ? f : { shift, maxWidth },
      );
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [open, options.length]);

  // Move focus to listbox when it opens (without scrolling ancestors), and
  // keep the highlighted option in view inside the popup only.
  useLayoutEffect(() => {
    if (!open) return;
    listRef.current?.focus({ preventScroll: true });
  }, [open]);
  useLayoutEffect(() => {
    const ul = listRef.current;
    if (!open || !ul) return;
    const li = ul.querySelector<HTMLLIElement>(`[data-idx="${highlight}"]`);
    if (!li) return;
    const top = li.offsetTop;
    const bottom = top + li.offsetHeight;
    if (top < ul.scrollTop) ul.scrollTop = top;
    else if (bottom > ul.scrollTop + ul.clientHeight) ul.scrollTop = bottom - ul.clientHeight;
  }, [open, highlight]);

  const onTriggerKey = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openMenu();
      return;
    }
  };

  const onListKey = (e: React.KeyboardEvent<HTMLUListElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setHighlight((h) => Math.min(options.length - 1, h + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setHighlight((h) => Math.max(0, h - 1));
    } else if (e.key === 'Home') {
      e.preventDefault();
      setHighlight(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      setHighlight(options.length - 1);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      commit(highlight);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      close();
    } else if (e.key === 'Tab') {
      setOpen(false);
    }
  };

  const sharedTriggerProps = {
    ref: triggerRef,
    type: 'button' as const,
    role: 'combobox' as const,
    'aria-haspopup': 'listbox' as const,
    'aria-expanded': open,
    'aria-controls': open ? listId : undefined,
    'aria-disabled': disabled || undefined,
    disabled,
    onClick: () => (open ? setOpen(false) : openMenu()),
    onKeyDown: onTriggerKey,
  };

  return (
    <div className="relative inline-block">
      {icon ? (
        <Tooltip
          label={label ? `${label}: ${selected?.label ?? ''}` : selected?.label}
          side="top"
        >
          <button
            {...sharedTriggerProps}
            aria-label={label ? `${label}: ${selected?.label ?? ''}` : selected?.label}
            className="icon-btn ring-focus icon-btn-default"
          >
            {icon}
          </button>
        </Tooltip>
      ) : (
        <button
          {...sharedTriggerProps}
          aria-label={label}
          className={`input-field ring-focus rounded-full inline-flex items-center gap-2 text-left disabled:opacity-40 disabled:cursor-not-allowed ${
            size === 'sm'
              ? 'h-8 pl-3.5 pr-2.5 text-meta min-w-[96px]'
              : 'h-10 pl-4 pr-3 text-body min-w-[140px]'
          }`}
        >
          <span className="truncate flex-1">{selected?.label ?? placeholder ?? ''}</span>
          <ChevronIcon open={open} />
        </button>
      )}
      {open && (
        <div
          ref={popupRef}
          className={`select-popup absolute z-50 left-0 rounded-[var(--r-card-inner)] overflow-hidden outline-none ${
            size === 'sm' ? 'text-meta' : 'text-body'
          } ${resolvedPlacement === 'top' ? 'bottom-full mb-1' : 'mt-1'}`}
          style={{
            minWidth: Math.min(
              icon ? 180 : (triggerRef.current?.offsetWidth ?? 0),
              fit?.maxWidth ?? Infinity,
            ),
            maxWidth: fit?.maxWidth,
            left: fit?.shift ?? 0,
          }}
        >
          <ul
            ref={listRef}
            id={listId}
            role="listbox"
            tabIndex={-1}
            onKeyDown={onListKey}
            className="max-h-72 overflow-y-auto nice-scroll p-1.5 outline-none"
          >
            {options.map((o, idx) => {
              const isSelected = o.value === value;
              const isActive = idx === highlight;
              return (
                <li
                  key={o.value || `__empty_${idx}`}
                  role="option"
                  aria-selected={isSelected}
                  data-idx={idx}
                  onMouseEnter={() => setHighlight(idx)}
                  onMouseDown={(e) => {
                    e.preventDefault(); // keep focus on list
                    commit(idx);
                  }}
                  className={`cursor-pointer flex items-center gap-2 rounded-[10px] ${
                    size === 'sm' ? 'px-2.5 py-1.5' : 'px-3 py-2'
                  }`}
                  style={{
                    background: isActive ? 'var(--bg-row-active)' : 'transparent',
                  }}
                >
                  <span className="truncate flex-1">{o.label}</span>
                  {isSelected && <SelectCheckIcon />}
                </li>
              );
            })}
          </ul>
          {footer != null && <div className="select-popup-footer">{footer}</div>}
        </div>
      )}
    </div>
  );
};
