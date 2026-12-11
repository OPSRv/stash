import type { ChangeEvent } from 'react';
import { Kbd } from './Kbd';

type SearchInputProps = {
  value: string;
  onChange: (next: string) => void;
  placeholder: string;
  shortcutHint?: string;
  autoFocus?: boolean;
  inputRef?: React.RefObject<HTMLInputElement | null>;
  compact?: boolean;
  /** Visual style. `underline` is the default top-of-column look (search at
   *  the head of a list, hairline below). `surface` is a self-contained
   *  rounded pill — use it when the search sits inside a sidebar header next
   *  to other controls and a flat hairline would look like a glued-on strip.
   *  `pill` is the bento hero search: a 48 px rounded-full field on
   *  `--bg-pane` that sits directly on a PageCanvas (top of a screen). */
  variant?: 'underline' | 'surface' | 'pill';
  trailing?: React.ReactNode;
  /** Show an inline clear (✕) button when the input has a non-empty value.
   *  Defaults to `true` for `surface`, `false` for `underline` (preserves
   *  existing layouts that compose their own trailing controls). */
  showClear?: boolean;
  /** Accessible name when the placeholder isn't descriptive enough. */
  ariaLabel?: string;
  /** Key handler on the input (e.g. ↑/↓ to move focus into a list). */
  onKeyDown?: React.KeyboardEventHandler<HTMLInputElement>;
};

export const SearchInput = ({
  value,
  onChange,
  placeholder,
  shortcutHint,
  autoFocus,
  inputRef,
  compact,
  variant = 'underline',
  trailing,
  showClear,
  ariaLabel,
  onKeyDown,
}: SearchInputProps) => {
  const iconSize = variant === 'pill' ? 18 : compact ? 12 : 14;
  // Shared focus halo for the self-contained variants (surface / pill):
  // accent hairline + accent-soft ring on the wrapper.
  const focusHalo =
    'focus-within:[box-shadow:0_0_0_1px_rgb(var(--stash-accent-rgb)),0_0_0_4px_var(--accent-soft)] transition-[background,box-shadow] duration-150';
  const rowCls =
    variant === 'pill'
      ? `search-surface flex items-center gap-3 h-12 px-5 rounded-full [background:var(--bg-pane)] ${focusHalo}`
      : variant === 'surface'
        ? compact
          ? `search-surface flex items-center gap-2 h-8 px-3 rounded-full [background:var(--bg-elev)] ${focusHalo}`
          : `search-surface flex items-center gap-2 h-9 px-3.5 rounded-full [background:var(--bg-elev)] ${focusHalo}`
        : compact
          ? 'flex items-center gap-2 pl-2.5 pr-1.5 py-1.5 border-b hair'
          : 'flex items-center gap-2.5 px-3 py-2.5 border-b hair';
  const showClearResolved = showClear ?? variant !== 'underline';
  const inputCls =
    variant === 'pill'
      ? 'flex-1 min-w-0 bg-transparent outline-none text-title t-primary placeholder:t-tertiary'
      : 'flex-1 min-w-0 bg-transparent outline-none text-body t-primary placeholder:t-tertiary';
  return (
    <div className={rowCls}>
      <svg
        width={iconSize}
        height={iconSize}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        className="t-tertiary shrink-0"
        aria-hidden
      >
        <circle cx="11" cy="11" r="7" />
        <path d="m20 20-3.5-3.5" />
      </svg>
      <input
        ref={inputRef}
        type="search"
        role="searchbox"
        value={value}
        autoFocus={autoFocus}
        onChange={(e: ChangeEvent<HTMLInputElement>) => onChange(e.currentTarget.value)}
        placeholder={placeholder}
        aria-label={ariaLabel}
        onKeyDown={onKeyDown}
        className={inputCls}
      />
      {showClearResolved && value && (
        <button
          type="button"
          aria-label="Clear search"
          onClick={() => onChange('')}
          className="search-clear shrink-0 w-6 h-6 rounded-full inline-flex items-center justify-center t-tertiary hover:t-primary hover:[background:var(--bg-hover)] transition-colors"
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
            <path d="m6 6 12 12M18 6 6 18" />
          </svg>
        </button>
      )}
      {shortcutHint && <Kbd>{shortcutHint}</Kbd>}
      {trailing}
    </div>
  );
};
