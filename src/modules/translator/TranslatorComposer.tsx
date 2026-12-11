import { type RefObject } from 'react';
import { AskAiButton } from '../../shared/ui/AskAiButton';
import { Button } from '../../shared/ui/Button';
import { EmptyState } from '../../shared/ui/EmptyState';
import { IconButton } from '../../shared/ui/IconButton';
import { Kbd } from '../../shared/ui/Kbd';
import { Select } from '../../shared/ui/Select';
import { Spinner } from '../../shared/ui/Spinner';
import { Textarea } from '../../shared/ui/Textarea';
import { CloseIcon, SpeakerIcon, SwapIcon, TranslateIcon } from '../../shared/ui/icons';
import { TARGET_LANGUAGES, isRtl, languageLabel } from './languages';
import { MAX_CHARS, WARN_CHARS } from './translator.constants';

interface TranslatorComposerProps {
  sourceRef: RefObject<HTMLTextAreaElement | null>;
  draft: string;
  onDraftChange: (next: string) => void;
  target: string;
  onTargetChange: (code: string) => void;
  sourceHint: string | null;
  detectedFrom: string | null;
  liveTranslation: string | null;
  liveTo: string | null;
  isBusy: boolean;
  canSwap: boolean;
  onSwap: () => void;
  onClearDraft: () => void;
  onCopy: (text: string) => void;
  onSpeak: (text: string, lang: string) => void;
  onTranslateNow: () => void;
}

/// Two bento cards (source | target) with the language controls in
/// their headers. Rendered as grid children of the Translator canvas.
/// Pure presentation — state and side-effects live in TranslatorShell.
export const TranslatorComposer = ({
  sourceRef,
  draft,
  onDraftChange,
  target,
  onTargetChange,
  sourceHint,
  detectedFrom,
  liveTranslation,
  liveTo,
  isBusy,
  canSwap,
  onSwap,
  onClearDraft,
  onCopy,
  onSpeak,
  onTranslateNow,
}: TranslatorComposerProps) => {
  const isCharsOver = draft.length > MAX_CHARS;
  const isCharsWarn = draft.length > WARN_CHARS && !isCharsOver;
  const fromLabel = detectedFrom
    ? languageLabel(detectedFrom)
    : sourceHint
      ? languageLabel(sourceHint)
      : 'Auto-detect';
  const toLabel = languageLabel(target);
  const hasDraft = draft.trim().length > 0;
  const hasLiveResult = liveTranslation !== null;

  return (
    <>
      {/* Source card — the "From" pill (auto-detected language) and the
          swap control live in the card header; shortcuts + char counter
          form the card's bottom row instead of a window-wide footer. */}
      <section
        aria-label="Source text"
        className="min-h-0 h-full flex flex-col rounded-[var(--r-card)] [background:var(--bg-pane)] p-(--sp-card) @max-2xl:h-auto @max-2xl:min-h-[15rem]"
      >
        <div className="shrink-0 flex items-center gap-2 min-h-9 mb-4">
          <span className="h-8 px-3.5 rounded-full inline-flex items-center gap-2 min-w-0 [background:var(--bg-elev)]">
            <span className="t-tertiary text-meta">From</span>
            <span
              className={`text-meta font-medium truncate ${detectedFrom ? '' : 't-secondary'}`}
              style={detectedFrom ? { color: 'var(--stash-accent)' } : undefined}
            >
              {fromLabel}
            </span>
          </span>
          <div className="flex-1" />
          {hasDraft && (
            <IconButton onClick={onClearDraft} title="Clear (Esc)" size="lg">
              <CloseIcon size={14} />
            </IconButton>
          )}
          <IconButton
            onClick={onSwap}
            title={canSwap ? 'Swap languages (⌘⇧S)' : 'Translate something first to enable swap'}
            stopPropagation={false}
            disabled={!canSwap}
            size="lg"
          >
            <SwapIcon size={15} />
          </IconButton>
        </div>
        <Textarea
          bare
          ref={sourceRef}
          aria-label="Text to translate"
          value={draft}
          onChange={(e) => onDraftChange(e.currentTarget.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
              e.preventDefault();
              onTranslateNow();
            }
          }}
          dir={isRtl(detectedFrom ?? sourceHint) ? 'rtl' : 'auto'}
          placeholder="Paste or type — auto-translates"
          rows={4}
          maxLength={MAX_CHARS + 200}
          className="resize-none t-primary text-title leading-relaxed flex-1 min-h-0 overflow-y-auto"
        />
        <div className="shrink-0 flex items-center gap-3 mt-3 text-meta t-tertiary">
          <span className="flex items-center gap-1.5 flex-wrap">
            <Kbd>⌘K</Kbd> focus
            <Kbd>⌘↵</Kbd> translate
            {canSwap && (
              <>
                <Kbd>⌘⇧S</Kbd> swap
              </>
            )}
          </span>
          <div className="flex-1" />
          <span
            className={`text-meta tabular-nums ${isCharsOver || isCharsWarn ? '' : 't-tertiary'}`}
            style={
              isCharsOver
                ? { color: 'var(--color-danger-fg)' }
                : isCharsWarn
                  ? { color: 'var(--color-warning-fg)' }
                  : undefined
            }
          >
            {hasDraft ? `${draft.length.toLocaleString()} / ${MAX_CHARS.toLocaleString()}` : ''}
          </span>
          {hasDraft && (
            <IconButton
              onClick={() => onSpeak(draft, sourceHint ?? detectedFrom ?? 'en')}
              title="Listen to source"
              stopPropagation={false}
            >
              <SpeakerIcon size={13} />
            </IconButton>
          )}
        </div>
      </section>

      {/* Result card — target-language picker is the header pill; the
          card tints accent once a live translation is on screen. */}
      <section
        aria-label="Translation"
        className={`min-h-0 h-full flex flex-col rounded-[var(--r-card)] p-(--sp-card) transition-colors @max-2xl:h-auto @max-2xl:min-h-[13rem] ${
          hasLiveResult ? 'stash-card stash-card--accent' : '[background:var(--bg-pane)]'
        }`}
      >
        <div className="shrink-0 flex items-center gap-2 min-h-9 mb-4">
          <span className="t-tertiary text-meta pl-1">To</span>
          <Select
            label="Target language"
            value={target}
            onChange={onTargetChange}
            size="sm"
            options={TARGET_LANGUAGES.map((l) => ({ value: l.code, label: l.label }))}
          />
          <div className="flex-1" />
          {isBusy && (
            <span className="inline-flex items-center gap-1.5 t-tertiary text-meta">
              <Spinner size={12} /> Working…
            </span>
          )}
        </div>
        <div
          className="stash-selectable flex-1 min-h-0 @max-2xl:flex-none t-primary text-title leading-relaxed whitespace-pre-wrap break-words overflow-y-auto"
          dir={isRtl(target) ? 'rtl' : 'auto'}
          aria-live="polite"
          aria-label={`Translation in ${toLabel}`}
        >
          {liveTranslation ??
            (isBusy ? (
              <span className="t-tertiary">Translating…</span>
            ) : (
              <EmptyState
                glyph
                icon={<TranslateIcon size={26} />}
                title="Translation appears here"
                description={`Type or paste on the left — it translates to ${toLabel} as you type.`}
                className="h-full"
              />
            ))}
        </div>
        {hasLiveResult && liveTo && (
          <div className="shrink-0 flex items-center justify-end gap-1.5 mt-3">
            <IconButton
              onClick={() => onSpeak(liveTranslation ?? '', liveTo)}
              title="Listen"
              stopPropagation={false}
            >
              <SpeakerIcon size={13} />
            </IconButton>
            <AskAiButton
              text={() => liveTranslation ?? ''}
              title="Ask AI about this translation (opens a new chat)"
            />
            <Button
              size="sm"
              variant="solid"
              tone="accent"
              onClick={() => onCopy(liveTranslation ?? '')}
              title="Copy translation"
            >
              Copy
            </Button>
          </div>
        )}
      </section>
    </>
  );
};
