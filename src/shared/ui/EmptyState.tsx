import type { ReactNode } from 'react';
import { Kbd } from './Kbd';

type Props = {
  title: ReactNode;
  description?: ReactNode;
  /** Inline icon shown above the title. Pair it with `glyph: true` to render
   *  the bento 64 px accent-soft circle as the wrapper. */
  icon?: ReactNode;
  /** Wrap the icon in a 64 px accent-soft circle (bento empty state inside a
   *  card). Opt-in so the lighter compact variant stays plain. */
  glyph?: boolean;
  /** Optional keyboard-shortcut hint row above the action cluster.
   *  E.g. `{ label: 'New note', kbd: '⌘⇧J' }`. */
  kbdHint?: { label: string; kbd: string };
  action?: ReactNode;
  variant?: 'default' | 'compact';
  className?: string;
};

export const EmptyState = ({
  title,
  description,
  icon,
  glyph = false,
  kbdHint,
  action,
  variant = 'default',
  className = '',
}: Props) => {
  const pad = variant === 'compact' ? 'py-6 px-4' : 'py-10 px-6';
  return (
    <div
      role="status"
      aria-live="polite"
      className={`flex flex-col items-center justify-center text-center gap-3.5 ${pad} ${className}`}
    >
      {icon ? (
        glyph ? (
          <div className="w-16 h-16 mb-1 rounded-full flex items-center justify-center accent-fg [background:var(--accent-soft)]">
            {icon}
          </div>
        ) : (
          <div className="t-tertiary mb-1 flex items-center justify-center opacity-70">
            {icon}
          </div>
        )
      ) : null}
      <div className="t-primary" style={{ font: 'var(--t-display)' }}>
        {title}
      </div>
      {description ? (
        <div className="t-secondary text-body max-w-[360px]">{description}</div>
      ) : null}
      {kbdHint ? (
        <div className="inline-flex items-center gap-1.5 text-meta t-tertiary">
          <span>{kbdHint.label}</span>
          <Kbd>{kbdHint.kbd}</Kbd>
        </div>
      ) : null}
      {action ? <div className="mt-1">{action}</div> : null}
    </div>
  );
};
