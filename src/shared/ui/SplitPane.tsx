import { useCallback, useRef, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';

type SplitPaneProps = {
  /** Left pane. */
  start: ReactNode;
  /** Right pane. */
  end: ReactNode;
  /** Width of the start pane in percent of the container. */
  ratio: number;
  /** Called with the new (already clamped) ratio while dragging / on arrow keys. */
  onRatioChange: (ratio: number) => void;
  /** Lower clamp for `ratio`, percent. */
  min?: number;
  /** Upper clamp for `ratio`, percent. */
  max?: number;
  /** Arrow-key step, percent. Shift multiplies it by 5. */
  step?: number;
  /** Accessible name of the separator. */
  label?: string;
  className?: string;
};

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/// Two side-by-side panes with a draggable, keyboard-operable separator.
/// Controlled: the host owns `ratio` (and its persistence). The separator is a
/// focusable `role="separator"` exposing `aria-valuenow`; ←/→ nudge it,
/// Home/End jump to the clamps. No animation on resize, so reduced-motion
/// needs no special casing beyond the hover-colour transition.
export const SplitPane = ({
  start,
  end,
  ratio,
  onRatioChange,
  min = 20,
  max = 80,
  step = 2,
  label = 'Resize panes',
  className = '',
}: SplitPaneProps) => {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const value = clamp(ratio, min, max);

  const ratioAt = useCallback(
    (clientX: number) => {
      const rect = rootRef.current?.getBoundingClientRect();
      if (!rect || rect.width === 0) return value;
      return clamp(((clientX - rect.left) / rect.width) * 100, min, max);
    },
    [min, max, value],
  );

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.focus();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    document.body.style.userSelect = 'none';
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!e.currentTarget.hasPointerCapture?.(e.pointerId)) return;
    onRatioChange(ratioAt(e.clientX));
  };
  const endDrag = (e: PointerEvent<HTMLDivElement>) => {
    if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    document.body.style.userSelect = '';
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const s = e.shiftKey ? step * 5 : step;
    let next: number | null = null;
    if (e.key === 'ArrowLeft') next = value - s;
    else if (e.key === 'ArrowRight') next = value + s;
    else if (e.key === 'Home') next = min;
    else if (e.key === 'End') next = max;
    if (next === null) return;
    e.preventDefault();
    e.stopPropagation();
    onRatioChange(clamp(next, min, max));
  };

  return (
    <div ref={rootRef} className={`flex h-full min-h-0 w-full min-w-0 ${className}`}>
      <div className="flex min-h-0 min-w-0 flex-col" style={{ flex: `0 0 ${value}%` }}>
        {start}
      </div>
      <div
        role="separator"
        tabIndex={0}
        aria-orientation="vertical"
        aria-label={label}
        aria-valuenow={Math.round(value)}
        aria-valuemin={min}
        aria-valuemax={max}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onKeyDown={onKeyDown}
        className="group relative w-2 shrink-0 cursor-col-resize touch-none outline-none"
      >
        <span
          aria-hidden
          className="absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-[var(--hairline-strong)] transition-colors motion-reduce:transition-none group-hover:bg-[rgba(var(--stash-accent-rgb),0.55)] group-focus-visible:w-0.5 group-focus-visible:bg-[rgba(var(--stash-accent-rgb),0.85)]"
        />
      </div>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">{end}</div>
    </div>
  );
};
