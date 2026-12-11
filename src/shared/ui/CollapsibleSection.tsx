import { useId, type ReactNode } from 'react';

type CollapsibleSectionProps = {
  title: ReactNode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Optional right-aligned header content (status badge, etc.). Not part of
   *  the toggle button, so it may hold its own controls. */
  trailing?: ReactNode;
  /** Body. Collapsing hides it with `hidden` (it stays mounted); pass `null`
   *  while closed when the host wants it unmounted instead. */
  children?: ReactNode;
  /** Classes for the body wrapper while open. */
  bodyClassName?: string;
  className?: string;
};

/// Disclosure block: a full-width header button (`aria-expanded`) over a body
/// region. Independent — several sections may be open at once; the host owns
/// `open` (and its persistence). Bento look: the header is a flat pill on the
/// `--bg-pane` surface (card hover tint), so a collapsed section reads as a
/// slim card on the canvas; the body (usually the tool's own cards) sits
/// under it. The chevron rotation respects reduced motion. The body is a
/// CSS query container (responsive contract, see PageCanvas).
export const CollapsibleSection = ({
  title,
  open,
  onOpenChange,
  trailing,
  children,
  bodyClassName = '',
  className = '',
}: CollapsibleSectionProps) => {
  const bodyId = useId();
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
            className={`shrink-0 t-tertiary transition-transform motion-reduce:transition-none ${open ? 'rotate-90' : ''}`}
          >
            <path d="m9 6 6 6-6 6" />
          </svg>
          <span className="truncate text-title font-medium">{title}</span>
        </button>
        {trailing}
      </div>
      {/* Query container: tools embedded here respond to the section's
          width via `@max-5xl:` / `@max-2xl:`. */}
      <div id={bodyId} hidden={!open} className={open ? `@container pt-3 ${bodyClassName}` : '@container'}>
        {children}
      </div>
    </section>
  );
};
