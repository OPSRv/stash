import {
  Children,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type TransitionEvent,
} from 'react';

type CollapsibleSectionProps = {
  title: ReactNode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Optional right-aligned header content (status badge, etc.). Not part of
   *  the toggle button, so it may hold its own controls. */
  trailing?: ReactNode;
  /** Body. Collapsing hides it (it stays mounted); pass `null` while closed
   *  when the host wants it unmounted instead — the last content is then
   *  held until the close animation ends, so it doesn't pop out. */
  children?: ReactNode;
  /** Classes for the body (the `@container` element holding `children`). */
  bodyClassName?: string;
  /** The body grows to fill the section's height (the section itself must be
   *  height-constrained, e.g. a full-height pane). Default: sized to content. */
  fill?: boolean;
  className?: string;
};

type Phase = 'open' | 'opening-start' | 'opening' | 'closing' | 'closed';

/** Safety net when `transitionend` never fires (tab hidden, jsdom, the
 *  transition got interrupted): a bit longer than `--motion-accordion`. */
const SETTLE_FALLBACK_MS = 400;

const prefersReducedMotion = () =>
  typeof window !== 'undefined' &&
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const hasContent = (node: ReactNode) =>
  Children.toArray(node).length > 0;

/// Disclosure block: a full-width header button (`aria-expanded`) over a body
/// region. Independent — several sections may be open at once; the host owns
/// `open` (and its persistence). Bento look: the header is a flat pill on the
/// `--bg-pane` surface (card hover tint), so a collapsed section reads as a
/// slim card on the canvas; the body (usually the tool's own cards) sits
/// under it. The body is a CSS query container (responsive contract, see
/// PageCanvas).
/// Motion: the body's height + opacity animate (`grid-template-rows` 0fr ↔
/// 1fr, `--motion-accordion` / `--ease-out-soft`, chevron in sync); reduced
/// motion makes it instant. While closing / closed the body is `inert` +
/// `aria-hidden`; once closed it also gets `hidden`, so "am I visible?"
/// checks (`closest('[hidden]')`) keep working. Children stay mounted.
export const CollapsibleSection = ({
  title,
  open,
  onOpenChange,
  trailing,
  children,
  bodyClassName = '',
  fill = false,
  className = '',
}: CollapsibleSectionProps) => {
  const bodyId = useId();
  const regionRef = useRef<HTMLDivElement | null>(null);
  const [phase, setPhase] = useState<Phase>(open ? 'open' : 'closed');
  const [prevOpen, setPrevOpen] = useState(open);
  // React to `open` flips during render (no flash of the stale state).
  if (open !== prevOpen) {
    setPrevOpen(open);
    const reduce = prefersReducedMotion();
    setPhase(open ? (reduce ? 'open' : 'opening-start') : reduce ? 'closed' : 'closing');
  }

  // `opening-start` renders the body visible at 0fr; flush that style, then
  // switch to 1fr so the browser has a start value to transition from.
  useLayoutEffect(() => {
    if (phase !== 'opening-start') return;
    void regionRef.current?.offsetHeight;
    setPhase('opening');
  }, [phase]);

  useEffect(() => {
    if (phase !== 'opening' && phase !== 'closing') return;
    const id = setTimeout(
      () => setPhase(phase === 'opening' ? 'open' : 'closed'),
      SETTLE_FALLBACK_MS,
    );
    return () => clearTimeout(id);
  }, [phase]);

  const onTransitionEnd = (e: TransitionEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget || e.propertyName !== 'grid-template-rows') return;
    if (phase === 'opening') setPhase('open');
    else if (phase === 'closing') setPhase('closed');
  };

  // Content the host unmounts on close is held until the animation ends.
  const held = useRef<ReactNode>(null);
  const contentNow = hasContent(children);
  useLayoutEffect(() => {
    if (contentNow) held.current = children;
    else if (phase === 'closed') held.current = null;
  });
  const body = contentNow ? children : phase === 'closing' ? held.current : null;

  const shown = phase !== 'closed';
  return (
    <section className={`flex min-w-0 flex-col ${className}`}>
      <div className="flex items-center gap-2">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={() => onOpenChange(!open)}
          className="ring-focus flex h-11 min-w-0 flex-1 items-center gap-2.5 rounded-full px-4 text-left t-primary transition-colors motion-reduce:transition-none [background:var(--bg-pane)] hover:[background:color-mix(in_srgb,var(--bg-pane)_94%,var(--fg))]"
        >
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden
            className={`shrink-0 t-tertiary transition-transform duration-(--motion-accordion) ease-(--ease-out-soft) motion-reduce:transition-none ${open ? 'rotate-90' : ''}`}
          >
            <path d="m9 6 6 6-6 6" />
          </svg>
          <span className="truncate text-title font-medium">{title}</span>
        </button>
        {trailing}
      </div>
      <div
        ref={regionRef}
        id={bodyId}
        data-state={phase}
        hidden={!shown}
        inert={!open}
        aria-hidden={!open || undefined}
        onTransitionEnd={onTransitionEnd}
        className={`collapsible__region ${fill ? 'collapsible__region--fill' : 'shrink-0'}`}
      >
        <div className="collapsible__clip">
          {/* Query container: tools embedded here respond to the section's
              width via `@max-5xl:` / `@max-2xl:`. The top padding lives
              inside the animated region, so a closed section leaves no gap. */}
          <div className={`@container pt-3 ${bodyClassName}`}>{body}</div>
        </div>
      </div>
    </section>
  );
};
