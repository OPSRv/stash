import {
  useCallback,
  useRef,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from 'react';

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
  /** Minimum height of the start pane once stacked (CSS length, default
   *  `24rem`). */
  stackMinHeight?: string;
  className?: string;
};

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/// Two side-by-side panes with a draggable, keyboard-operable separator. The
/// separator is a `--sp-gap` wide gutter, so cards in the two panes sit at
/// the canonical bento gap.
/// Controlled: the host owns `ratio` (and its persistence). The separator is a
/// focusable `role="separator"` exposing `aria-valuenow`; ←/→ nudge it,
/// Home/End jump to the clamps. No animation on resize, so reduced-motion
/// needs no special casing beyond the hover-colour transition.
/// Responsive: an outer host is the query container, so below the medium
/// tier of the SplitPane's own width (< 1024 px) the panes stack (start
/// above end), the separator hides, `ratio` is ignored and the stack
/// scrolls. Both panes are query containers for their content.
type SplitSeparatorProps = {
  /** Current (already clamped) width of the start pane, percent. */
  value: number;
  /** Called with the new (clamped) ratio while dragging / on arrow keys. */
  onRatioChange: (ratio: number) => void;
  /** The element whose width the ratio is a percentage of. */
  containerRef: RefObject<HTMLElement | null>;
  min: number;
  max: number;
  step: number;
  label: string;
  className?: string;
};

/// The draggable, keyboard-operable gutter of `SplitPane`, exported for
/// hosts that lay the panes out themselves (e.g. Studio's single grid, which
/// must re-place its panes by CSS without remounting them). Pointer-drag maps
/// the pointer X onto `containerRef`'s width; ←/→ nudge by `step` (Shift ×5),
/// Home/End jump to the clamps.
export const SplitSeparator = ({
  value,
  onRatioChange,
  containerRef,
  min,
  max,
  step,
  label,
  className = '',
}: SplitSeparatorProps) => {
  const ratioAt = useCallback(
    (clientX: number) => {
      const rect = containerRef.current?.getBoundingClientRect();
      if (!rect || rect.width === 0) return value;
      return clamp(((clientX - rect.left) / rect.width) * 100, min, max);
    },
    [containerRef, min, max, value],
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
      className={`group relative w-(--sp-gap) shrink-0 cursor-col-resize touch-none outline-none ${className}`}
    >
      {/* Bento: the gutter is the card gap itself — no full-height hairline,
          just a short pill grip centred in it that lights up on hover /
          keyboard focus. */}
      <span
        aria-hidden
        className="absolute top-1/2 left-1/2 h-10 w-1 -translate-x-1/2 -translate-y-1/2 rounded-full bg-[var(--bg-track)] transition-colors motion-reduce:transition-none group-hover:bg-[rgba(var(--stash-accent-rgb),0.7)] group-focus-visible:w-1.5 group-focus-visible:bg-[rgb(var(--stash-accent-rgb))]"
      />
    </div>
  );
};

export const SplitPane = ({
  start,
  end,
  ratio,
  onRatioChange,
  min = 20,
  max = 80,
  step = 2,
  label = 'Resize panes',
  stackMinHeight,
  className = '',
}: SplitPaneProps) => {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const value = clamp(ratio, min, max);

  return (
    <div className="@container h-full min-h-0 w-full min-w-0">
      <div
        ref={rootRef}
        className={`split-pane flex h-full min-h-0 w-full min-w-0 ${className}`}
        style={
          {
            '--split-ratio': `${value}%`,
            ...(stackMinHeight != null && { '--split-stack-min-h': stackMinHeight }),
          } as CSSProperties
        }
      >
        <div className="split-pane__start @container flex min-h-0 min-w-0 flex-col">{start}</div>
        <SplitSeparator
          value={value}
          onRatioChange={onRatioChange}
          containerRef={rootRef}
          min={min}
          max={max}
          step={step}
          label={label}
          className="split-pane__sep"
        />
        <div className="split-pane__end @container flex min-h-0 min-w-0 flex-col">{end}</div>
      </div>
    </div>
  );
};
