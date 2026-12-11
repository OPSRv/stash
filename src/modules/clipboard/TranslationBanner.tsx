import { Button } from '../../shared/ui/Button';
import { IconButton } from '../../shared/ui/IconButton';
import { CloseIcon } from '../../shared/ui/icons';
import { copyText } from '../../shared/util/clipboard';

interface TranslationBannerProps {
  original: string;
  translated: string;
  to: string;
  pinned: boolean;
  onPin: () => void;
  onDismiss: () => void;
}

export const TranslationBanner = ({
  original,
  translated,
  to,
  pinned,
  onPin,
  onDismiss,
}: TranslationBannerProps) => {
  const copyTranslation = () => {
    void copyText(translated);
  };

  return (
    <div
      className="p-2.5 rounded-[var(--r-card)] flex items-start gap-2 cursor-default [background:var(--bg-pane)]"
      onClick={pinned ? undefined : onPin}
      title={pinned ? undefined : 'Click to keep this translation open'}
    >
      <span
        className="px-2 py-0.5 rounded-full tracking-wider accent-fg [background:var(--accent-soft)] shrink-0 uppercase"
        style={{ font: 'var(--t-label)' }}
      >
        → {to}
      </span>
      <div className="flex-1 min-w-0">
        <div className="t-primary text-body leading-snug break-words">
          {translated}
        </div>
        <div className="t-tertiary text-meta truncate mt-0.5">{original}</div>
      </div>
      <Button
        size="xs"
        variant="ghost"
        onClick={copyTranslation}
        title="Copy translation to clipboard"
      >
        Copy
      </Button>
      <IconButton onClick={onDismiss} title="Dismiss">
        <CloseIcon size={12} />
      </IconButton>
    </div>
  );
};
