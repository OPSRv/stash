import { useRef, type KeyboardEvent } from 'react';
import { Button } from '../../shared/ui/Button';
import { CardHeader } from '../../shared/ui/Card';
import { EmptyState } from '../../shared/ui/EmptyState';
import { SearchInput } from '../../shared/ui/SearchInput';
import { HistoryIcon, SearchIcon } from '../../shared/ui/icons';
import { TranslationHistoryList } from './TranslationHistoryList';
import type { TranslationRow as TranslationRowData } from './api';

interface TranslatorHistoryPanelProps {
  rows: TranslationRowData[];
  query: string;
  onQueryChange: (query: string) => void;
  onCopy: (text: string) => void;
  onDelete: (id: number) => void;
  onSpeak: (text: string, lang: string) => void;
  onReuse: (row: TranslationRowData) => void;
  onClearAll: () => void;
}

/// History card in the right column of the Translator canvas. Always
/// visible at the 1500 px popup width (it used to be a slide-in drawer):
/// header (title, count, Clear all), search field, then the date-grouped
/// list scrolling inside the card.
export const TranslatorHistoryPanel = ({
  rows,
  query,
  onQueryChange,
  onCopy,
  onDelete,
  onSpeak,
  onReuse,
  onClearAll,
}: TranslatorHistoryPanelProps) => {
  const hasQuery = query.trim().length > 0;
  const isEmptyList = rows.length === 0;
  const listRef = useRef<HTMLDivElement | null>(null);

  /// ↑/↓ on the search input moves focus into the grouped list.
  const onSearchKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const rowButtons = listRef.current?.querySelectorAll<HTMLButtonElement>(
      'button[aria-label="Reuse translation as source"]',
    );
    if (!rowButtons || rowButtons.length === 0) return;
    e.preventDefault();
    const target = e.key === 'ArrowDown' ? rowButtons[0] : rowButtons[rowButtons.length - 1];
    target.focus();
  };

  return (
    <section
      aria-label="Translation history"
      className="min-h-0 h-full flex flex-col rounded-[var(--r-card)] [background:var(--bg-pane)] overflow-hidden @max-5xl:col-span-2 @max-2xl:col-span-1 @max-2xl:h-auto @max-2xl:min-h-[60dvh]"
    >
      <div className="shrink-0 px-(--sp-card) pt-(--sp-card) pb-3 flex flex-col gap-3">
        <CardHeader
          title="History"
          subtitle={`${rows.length} ${rows.length === 1 ? 'translation' : 'translations'}`}
          action={
            <Button size="sm" variant="soft" onClick={onClearAll} disabled={isEmptyList}>
              Clear all
            </Button>
          }
        />
        <SearchInput
          variant="surface"
          value={query}
          onChange={onQueryChange}
          onKeyDown={onSearchKeyDown}
          placeholder="Search history"
          ariaLabel="Search translation history"
        />
      </div>
      {isEmptyList ? (
        <div className="flex-1 min-h-0 flex items-center justify-center px-(--sp-card)">
          <EmptyState
            glyph
            icon={hasQuery ? <SearchIcon size={24} /> : <HistoryIcon size={24} />}
            title={hasQuery ? 'No matches' : 'No translations yet'}
            description={
              hasQuery
                ? 'Try a different search.'
                : 'Translate on the left, or enable auto-translate in Settings → Clipboard and copy foreign text.'
            }
          />
        </div>
      ) : (
        <div ref={listRef} className="flex-1 min-h-0 flex flex-col">
          <TranslationHistoryList
            rows={rows}
            onCopy={onCopy}
            onDelete={onDelete}
            onSpeak={onSpeak}
            onReuse={onReuse}
          />
        </div>
      )}
    </section>
  );
};
