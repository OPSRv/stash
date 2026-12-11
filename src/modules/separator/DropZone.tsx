import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { accent } from '../../shared/theme/accent';
import { UploadIcon, WaveformIcon } from '../../shared/ui/icons';
import { ALL_SUPPORTED_EXTENSIONS, isSupportedMedia } from './api';

type DropZoneProps = {
  onPick: (path: string) => void;
  /** When the user navigated here from another module with a file
   *  pre-selected, surface it as a `data-pending-file` attr so a
   *  selector can drive Playwright. */
  pendingFile?: string | null;
};

export function DropZone({ onPick, pendingFile }: DropZoneProps) {
  const [over, setOver] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const pickFile = useCallback(async () => {
    setError(null);
    // The native file picker steals focus; without auto-hide off, the
    // popup's blur handler would dismiss us mid-pick. Mirrors the
    // pattern in `SettingsShell` folder picker.
    await invoke('set_popup_auto_hide', { enabled: false });
    try {
      const sel = await openDialog({
        multiple: false,
        directory: false,
        filters: [{ name: 'Audio / Video', extensions: ALL_SUPPORTED_EXTENSIONS }],
      });
      if (typeof sel === 'string' && sel) onPick(sel);
    } catch (e) {
      setError(String(e));
    } finally {
      await invoke('set_popup_auto_hide', { enabled: true });
    }
  }, [onPick]);

  // Tauri 2 OS-level drag-drop. HTML5 drop events don't carry the
  // absolute path in Tauri — `dataTransfer.files[0].path` is unreliable
  // and undefined under hardened WebView builds. The webview-level
  // `onDragDropEvent` is the only way to get real filesystem paths.
  // Mirrors `notes/useAudioFileDrop.ts`.
  const onPickRef = useRef(onPick);
  useEffect(() => {
    onPickRef.current = onPick;
  }, [onPick]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;

    void getCurrentWebview()
      .onDragDropEvent((event) => {
        const p = event.payload;
        if (p.type === 'enter') {
          const audioPaths = p.paths.filter(isSupportedMedia);
          if (audioPaths.length > 0) setOver(true);
        } else if (p.type === 'leave') {
          setOver(false);
        } else if (p.type === 'drop') {
          setOver(false);
          const audioPaths = p.paths.filter(isSupportedMedia);
          if (audioPaths.length === 0) {
            const first = p.paths[0];
            if (first) {
              const ext = first.split('.').pop() ?? '';
              setError(`Unsupported format: .${ext}`);
            }
            return;
          }
          setError(null);
          // First file wins — separator processes one job at a time.
          onPickRef.current(audioPaths[0]);
        }
      })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {
        /* outside Tauri (tests, vite preview) — drop is a no-op there */
      });

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  // Keyboard activation — `role="button"` without Enter / Space handlers
  // is a screen-reader trap. Both stick to the same WAI-ARIA convention.
  const onKey = useCallback(
    (e: KeyboardEvent<HTMLDivElement>) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        void pickFile();
      }
    },
    [pickFile],
  );

  const commonProps = {
    'data-testid': 'separator-dropzone',
    'data-pending-file': pendingFile ?? undefined,
    role: 'button' as const,
    tabIndex: 0,
    'aria-label': 'Drop or pick an audio file',
    onClick: pickFile,
    onKeyDown: onKey,
  };

  // Inner drop surface of the "New split" card: a recessed `--bg-elev`
  // well with a dashed edge that lights up in accent while a file hovers.
  return (
    <div
      {...commonProps}
      className="group relative flex flex-col items-center justify-center gap-3 rounded-[var(--r-card-inner)] border border-dashed px-6 py-6 text-center transition-colors duration-150 cursor-pointer ring-focus [background:var(--bg-elev)]"
      style={{
        borderColor: over ? 'rgb(var(--stash-accent-rgb))' : 'var(--hairline)',
        background: over ? accent(0.08) : undefined,
      }}
    >
      <div
        className="w-14 h-14 rounded-full flex items-center justify-center transition-transform duration-150 group-hover:scale-105 motion-reduce:transition-none accent-fg"
        style={{ background: over ? accent(0.26) : 'var(--accent-soft)' }}
        aria-hidden
      >
        {over ? <UploadIcon size={22} /> : <WaveformIcon size={22} />}
      </div>
      <div className="flex flex-col gap-1">
        <p className="t-primary text-body font-medium">
          {over ? 'Drop to start splitting' : 'Drop an audio file or click to pick'}
        </p>
        <p className="t-tertiary text-meta">
          Audio or video — the audio track is pulled out automatically
        </p>
      </div>
      {error && (
        <p
          role="alert"
          className="text-meta mt-1 px-3 py-1 rounded-full [color:var(--color-danger-fg)] [background:var(--color-danger-bg)]"
        >
          {error}
        </p>
      )}
    </div>
  );
}
