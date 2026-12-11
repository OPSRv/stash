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
/// `open` (and its persistence). The chevron rotation respects reduced motion.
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
          className="ring-focus flex min-w-0 flex-1 items-center gap-1.5 rounded-[var(--r-md)] px-1.5 py-1 text-left text-body text-inherit transition-colors motion-reduce:transition-none hover:[background:var(--bg-hover)]"
        >
          <svg
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden
            className={`shrink-0 opacity-70 transition-transform motion-reduce:transition-none ${open ? 'rotate-90' : ''}`}
          >
            <path d="m9 6 6 6-6 6" />
          </svg>
          <span className="truncate font-medium">{title}</span>
        </button>
        {trailing}
      </div>
      <div id={bodyId} hidden={!open} className={open ? `pt-2 ${bodyClassName}` : undefined}>
        {children}
      </div>
    </section>
  );
};
