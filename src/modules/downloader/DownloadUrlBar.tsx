import { readText } from '@tauri-apps/plugin-clipboard-manager';
import { CloseIcon, LinkIcon } from '../../shared/ui/icons';
import { Button } from '../../shared/ui/Button';
import { IconButton } from '../../shared/ui/IconButton';
import { Spinner } from '../../shared/ui/Spinner';
import { useToast } from '../../shared/ui/Toast';

interface DownloadUrlBarProps {
  url: string;
  /** URL is non-empty but doesn't look like `http(s)://…`. Drives the
   *  red border + Detect-disabled state; the detect path itself still
   *  re-validates so programmatic entry points can't slip past. */
  invalid?: boolean;
  detecting: boolean;
  elapsedSec: number;
  onUrlChange: (next: string) => void;
  onDetect: () => void;
  onCancel: () => void;
  /** Wipe the URL input AND any queued detect cards. Only rendered when the
   *  user actually has something to clear, so the button doesn't take up
   *  space on an empty bar. */
  onClear?: () => void;
  canClear?: boolean;
}

export const DownloadUrlBar = ({
  url,
  invalid = false,
  detecting,
  elapsedSec,
  onUrlChange,
  onDetect,
  onCancel,
  onClear,
  canClear = false,
}: DownloadUrlBarProps) => {
  const { toast } = useToast();
  const pasteFromClipboard = async () => {
    try {
      const text = (await readText())?.trim();
      if (!text) {
        toast({
          title: 'Clipboard is empty',
          description: 'Copy a video URL first, then press Paste.',
          variant: 'default',
          durationMs: 1600,
        });
        return;
      }
      onUrlChange(text);
      onDetect();
    } catch (e) {
      console.error('paste failed', e);
      toast({
        title: 'Couldn\u2019t read clipboard',
        description: String(e),
        variant: 'error',
      });
    }
  };

  return (
    // Bento hero input: one large pill on the canvas (no edge-to-edge
    // toolbar). The invalid state recolours the pill itself.
    <div
      className={`shrink-0 h-14 flex items-center gap-3 pl-5 pr-2 @max-2xl:gap-2 @max-2xl:pl-4 rounded-full focus-within:[box-shadow:0_0_0_1px_rgb(var(--stash-accent-rgb)),0_0_0_4px_var(--accent-soft)] transition-[background,box-shadow] duration-150 ${
        invalid ? '[background:var(--color-danger-bg)]' : '[background:var(--bg-pane)]'
      }`}
    >
      <span
        className={`shrink-0 inline-flex @max-2xl:hidden ${invalid ? '[color:var(--color-danger-fg)]' : 'accent-fg'}`}
      >
        <LinkIcon size={18} />
      </span>
      <input
        type="url"
        value={url}
        onChange={(e) => onUrlChange(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') onDetect();
        }}
        placeholder="Paste a YouTube / TikTok / Instagram / X / Reddit URL"
        aria-label="Video URL"
        maxLength={2048}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        aria-invalid={invalid || undefined}
        // Tooltip mirrors the field so a long URL that's clipped visually
        // is still fully inspectable on hover.
        title={invalid ? 'Link must start with http:// or https://' : url || undefined}
        className={`flex-1 bg-transparent outline-none text-title min-w-0 placeholder:t-tertiary ${
          invalid ? '[color:var(--color-danger-fg)]' : 't-primary'
        }`}
      />
      {canClear && onClear && (
        <IconButton
          onClick={onClear}
          title="Clear URL and dismiss all detect cards"
          stopPropagation={false}
        >
          <CloseIcon size={12} />
        </IconButton>
      )}
      <Button size="md" variant="soft" onClick={pasteFromClipboard}>
        Paste
      </Button>
      {detecting ? (
        <Button
          size="md"
          variant="soft"
          tone="danger"
          onClick={onCancel}
          leadingIcon={<Spinner size={12} />}
          title="Cancel the latest detect"
        >
          Cancel · {elapsedSec}s
        </Button>
      ) : (
        <Button
          size="md"
          variant="solid"
          tone="accent"
          onClick={onDetect}
          disabled={!url.trim() || invalid}
          title={invalid ? 'Link must start with http:// or https://' : undefined}
        >
          Detect
        </Button>
      )}
    </div>
  );
};
