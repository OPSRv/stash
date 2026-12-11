import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { openUrl } from '@tauri-apps/plugin-opener';

import { loadSettings, type WebChatService } from '../../settings/store';
import './web-animations.css';
import { userAgentFor } from '../../shared/browserUA';
import { accent } from '../../shared/theme/accent';
import { copyText } from '../../shared/util/clipboard';
import { MoreHorizontalIcon } from '../../shared/ui/icons';
import { Button } from '../../shared/ui/Button';
import { EmptyState } from '../../shared/ui/EmptyState';
import { IconButton } from '../../shared/ui/IconButton';
import { Spinner } from '../../shared/ui/Spinner';
import { Tooltip } from '../../shared/ui/Tooltip';
import { Input } from '../../shared/ui/Input';
import { useToast } from '../../shared/ui/Toast';

import { Favicon } from './Favicon';
import type { WebShortcutDetail } from './WebShell';
import { clampZoom, isEmbeddableUrl, ZOOM_STEP } from './webServiceUtils';
import {
  webchatBack,
  webchatClose,
  webchatCurrentUrl,
  webchatEmbed,
  webchatForward,
  webchatHide,
  webchatReload,
  webchatSetZoom,
  type WebchatNav,
} from './webchatApi';

type Props = {
  service: WebChatService;
  /// When set, the overflow menu shows a "Save as tab" entry that reads the
  /// current URL from the embedded webview and forwards it to the parent
  /// so it can prompt the user to pin it as a new `WebChatService`.
  onSaveAsTab?: (currentUrl: string) => void;
  /// Parent-side "pin the current URL as this tab's home URL" hook.
  onPinCurrentAsHome?: (currentUrl: string) => void;
  /// Force the native child webview off-screen. Needed whenever HTML
  /// overlays (dialogs, popovers) must appear on top — the native webview
  /// is its own layer and would otherwise cover them.
  suspended?: boolean;
  /// Called when the user bumps zoom via `⌘+ / ⌘- / ⌘0` so the host can
  /// persist the new value on the service record.
  onZoomChange?: (id: string, zoom: number) => void;
};

/// Resolve the "actual" URL we should treat as current. The embedded
/// webview briefly returns `about:blank` during navigation and never returns
/// anything when not yet attached — in both cases the home URL is still a
/// sensible fallback, so the toolbar stays useful.
const pickCurrentUrl = async (serviceId: string, homeUrl: string): Promise<string> => {
  try {
    const current = await webchatCurrentUrl(serviceId);
    return current && current.startsWith('http') ? current : homeUrl;
  } catch {
    return homeUrl;
  }
};

/// Arc-style slim toolbar over the native webview: icon-only nav, a URL
/// pill (favicon + host, click to edit), zoom badge, and an overflow (⋯)
/// menu. All prior actions (Copy URL / Open / Pin as home / Save as tab /
/// Reset) moved into the overflow menu so the chrome stays minimal.
export const EmbeddedWebChat = ({
  service,
  onSaveAsTab,
  onPinCurrentAsHome,
  suspended = false,
  onZoomChange,
}: Props) => {
  const sizerRef = useRef<HTMLDivElement | null>(null);
  const urlInputRef = useRef<HTMLInputElement | null>(null);
  const [attached, setAttached] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [editingUrl, setEditingUrl] = useState(false);
  const [urlDraft, setUrlDraft] = useState('');
  // Track zoom locally so keyboard bumps feel instant without round-tripping
  // through a settings reload. Persistence still happens via `onZoomChange`.
  const [zoom, setZoom] = useState<number>(() => clampZoom(service.zoom ?? 1));
  // Live URL + title from the injected `webchat:nav` reporter. Seeded
  // with the home URL + label so the toolbar has something to render
  // before the first nav tick arrives.
  const [currentUrl, setCurrentUrl] = useState<string>(service.url);
  const [currentTitle, setCurrentTitle] = useState<string>(service.label);
  const { toast } = useToast();
  // Overflow menu is now native (NSMenu via `@tauri-apps/api/menu`),
  // so no open-state ref or outside-click bookkeeping lives here.

  // Reset zoom when switching services — each service keeps its own band.
  useEffect(() => {
    setZoom(clampZoom(service.zoom ?? 1));
  }, [service.id, service.zoom]);

  // Re-seed URL/title when switching to a different service so we don't
  // briefly display the previous tab's page metadata.
  useEffect(() => {
    setCurrentUrl(service.url);
    setCurrentTitle(service.label);
  }, [service.id, service.url, service.label]);

  // Subscribe to live nav ticks for this service. `webchat:nav` also
  // fires on the initial load, so we don't need a separate poll on
  // mount — the first tick lands right after the page is ready.
  useEffect(() => {
    let unlisten: UnlistenFn | null = null;
    listen<WebchatNav>('webchat:nav', (evt) => {
      const p = evt.payload;
      if (!p || p.service !== service.id) return;
      if (p.url && p.url.startsWith('http')) setCurrentUrl(p.url);
      if (p.title) setCurrentTitle(p.title);
    })
      .then((fn) => {
        unlisten = fn;
      })
      .catch(() => {});
    return () => {
      unlisten?.();
    };
  }, [service.id]);

  const syncBounds = useCallback(async () => {
    const el = sizerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return;
    try {
      const settings = await loadSettings();
      const userAgent =
        (service.userAgent && service.userAgent.trim()) ||
        userAgentFor(settings.cookiesFromBrowser);
      await webchatEmbed({
        service: service.id,
        url: service.url,
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        userAgent,
        initialZoom: clampZoom(service.zoom ?? 1),
      });
      setAttached(true);
      setError(null);
    } catch (e) {
      setError(String(e));
    }
  }, [service.id, service.url, service.zoom, service.userAgent]);

  useEffect(() => {
    let raf = requestAnimationFrame(() => {
      raf = requestAnimationFrame(() => {
        void syncBounds();
      });
    });

    const el = sizerRef.current;
    const ro = el
      ? new ResizeObserver(() => {
          void syncBounds();
        })
      : null;
    ro?.observe(el!);
    window.addEventListener('resize', syncBounds);

    const io = el
      ? new IntersectionObserver(
          (entries) => {
            const visible = entries[0]?.isIntersecting ?? false;
            if (visible) {
              void syncBounds();
            } else {
              setAttached(false);
              void webchatHide(service.id).catch(() => {});
            }
          },
          { threshold: 0 },
        )
      : null;
    io?.observe(el!);

    return () => {
      cancelAnimationFrame(raf);
      ro?.disconnect();
      io?.disconnect();
      window.removeEventListener('resize', syncBounds);
      void webchatHide(service.id).catch(() => {});
    };
  }, [service.id, syncBounds]);

  useEffect(() => {
    if (suspended) {
      setAttached(false);
      void webchatHide(service.id).catch(() => {});
    } else {
      void syncBounds();
    }
  }, [suspended, service.id, syncBounds]);

  const reload = useCallback(async () => {
    try {
      await webchatReload(service.id, service.url);
      setError(null);
    } catch (e) {
      setError(String(e));
    }
  }, [service.id, service.url]);

  const goBack = useCallback(() => {
    void webchatBack(service.id).catch(() => {});
  }, [service.id]);

  const goForward = useCallback(() => {
    void webchatForward(service.id).catch(() => {});
  }, [service.id]);

  const copyUrl = useCallback(async () => {
    const current = await pickCurrentUrl(service.id, service.url);
    try {
      if (!(await copyText(current))) throw new Error('clipboard unavailable');
      toast({ title: 'URL copied', description: current, variant: 'success' });
    } catch (e) {
      toast({
        title: 'Could not copy URL',
        description: e instanceof Error ? e.message : String(e),
        variant: 'error',
      });
    }
  }, [service.id, service.url, toast]);

  const openCurrentInBrowser = useCallback(async () => {
    const current = await pickCurrentUrl(service.id, service.url);
    await openUrl(current).catch(() => {});
  }, [service.id, service.url]);

  const saveAsTab = useCallback(async () => {
    if (!onSaveAsTab) return;
    onSaveAsTab(await pickCurrentUrl(service.id, service.url));
  }, [onSaveAsTab, service.id, service.url]);

  const pinAsHome = useCallback(async () => {
    if (!onPinCurrentAsHome) return;
    onPinCurrentAsHome(await pickCurrentUrl(service.id, service.url));
  }, [onPinCurrentAsHome, service.id, service.url]);

  const applyZoom = useCallback(
    (next: number) => {
      const clamped = clampZoom(next);
      setZoom(clamped);
      webchatSetZoom(service.id, clamped).catch(() => {});
      onZoomChange?.(service.id, clamped);
    },
    [onZoomChange, service.id],
  );

  const startEditingUrl = useCallback(async () => {
    const current = await pickCurrentUrl(service.id, service.url);
    setUrlDraft(current);
    setEditingUrl(true);
    // Wait a tick so the input has mounted before we try to select it.
    requestAnimationFrame(() => {
      urlInputRef.current?.focus();
      urlInputRef.current?.select();
    });
  }, [service.id, service.url]);

  const submitUrl = useCallback(async () => {
    const raw = urlDraft.trim();
    if (!raw) {
      setEditingUrl(false);
      return;
    }
    // Let the user type "example.com" without a scheme — same UX as a real
    // browser. Everything else goes through the strict validator.
    const prefixed = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    if (!isEmbeddableUrl(prefixed)) {
      toast({
        title: 'Invalid URL',
        description: 'Must be http:// or https://',
        variant: 'error',
      });
      return;
    }
    try {
      await webchatReload(service.id, prefixed);
      setEditingUrl(false);
    } catch (e) {
      toast({
        title: 'Could not navigate',
        description: e instanceof Error ? e.message : String(e),
        variant: 'error',
      });
    }
  }, [service.id, toast, urlDraft]);

  // Progress bar — driven by `webchat:loading` events emitted from the
  // injected script. We scope by service id so a reload in Gemini does not
  // flicker the bar on the ChatGPT tab if it's in the background.
  useEffect(() => {
    let unlisten: UnlistenFn | null = null;
    let endTimer: ReturnType<typeof setTimeout> | null = null;
    listen<{ service: string; state: string }>('webchat:loading', (evt) => {
      if (evt.payload.service !== service.id) return;
      if (evt.payload.state === 'start') {
        if (endTimer) {
          clearTimeout(endTimer);
          endTimer = null;
        }
        setLoading(true);
      } else if (evt.payload.state === 'end') {
        // Delay the hide so the 100% sliver is visible even on fast pages.
        if (endTimer) clearTimeout(endTimer);
        endTimer = setTimeout(() => setLoading(false), 180);
      }
    })
      .then((fn) => {
        unlisten = fn;
      })
      .catch(() => {});
    return () => {
      if (endTimer) clearTimeout(endTimer);
      unlisten?.();
    };
  }, [service.id]);

  // Host-level shortcut handler. Covers two paths:
  //   1. native webview focused → key forwarded as `stash:web-shortcut`
  //   2. React toolbar focused → window keydown
  // Both converge here so the behaviour stays identical regardless of
  // which layer had focus when the user pressed the combo.
  useEffect(() => {
    const handle = (key: string, shift: boolean, preventDefault?: () => void) => {
      switch (key) {
        case 'r':
          preventDefault?.();
          reload().catch(() => {});
          return true;
        case '[':
          preventDefault?.();
          goBack();
          return true;
        case ']':
          preventDefault?.();
          goForward();
          return true;
        case 'l':
          preventDefault?.();
          startEditingUrl().catch(() => {});
          return true;
        case '=':
        case '+':
          preventDefault?.();
          applyZoom(zoom + ZOOM_STEP);
          return true;
        case '-':
          preventDefault?.();
          // Shift+- is still `-` after lowercasing; treat both the same.
          applyZoom(zoom - ZOOM_STEP);
          return true;
        case '0':
          preventDefault?.();
          applyZoom(1);
          return true;
        default:
          return false;
      }
      // `shift` is unused today but forwarded for future shortcut variants.
      void shift;
    };

    const onDom = (e: Event) => {
      const detail = (e as CustomEvent<WebShortcutDetail>).detail;
      if (!detail || detail.service !== service.id) return;
      handle(detail.key.toLowerCase(), detail.shift);
    };
    const onKey = (e: KeyboardEvent) => {
      if (!e.metaKey) return;
      const k = e.key.toLowerCase();
      if (handle(k, e.shiftKey, () => e.preventDefault())) {
        e.stopPropagation();
      }
    };
    window.addEventListener('stash:web-shortcut', onDom);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('stash:web-shortcut', onDom);
      window.removeEventListener('keydown', onKey);
    };
  }, [applyZoom, goBack, goForward, reload, service.id, startEditingUrl, zoom]);

  // Native NSMenu handles its own dismissal (outside click, Escape,
  // item pick), so no window-level keydown/mousedown listener is
  // needed. Left here as a marker that the previous HTML-dropdown
  // logic moved to `openOverflowMenu` via `@tauri-apps/api/menu`.

  const zoomLabel = useMemo(() => `${Math.round(zoom * 100)}%`, [zoom]);

  const hardReset = useCallback(async () => {
    try {
      await webchatClose(service.id);
      setAttached(false);
      await syncBounds();
    } catch (e) {
      setError(String(e));
    }
  }, [service.id, syncBounds]);

  const inTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

  const host = (() => {
    try {
      return new URL(currentUrl).hostname;
    } catch {
      return currentUrl;
    }
  })();

  /// Build + popup a native NSMenu anchored at the More button. This
  /// is the ONLY reliable way to render a dropdown over a WKWebView
  /// child — NSMenu is a separate native surface and always sits on
  /// top. HTML dropdowns were either hidden behind the webview or
  /// forced us to shrink the webview (visible UI jump).
  const openOverflowMenu = useCallback(
    async (anchorEl: HTMLElement) => {
      const rect = anchorEl.getBoundingClientRect();
      const [{ Menu }, { LogicalPosition }] = await Promise.all([
        import('@tauri-apps/api/menu'),
        import('@tauri-apps/api/dpi'),
      ]);
      const items: { id: string; text: string; action: () => void; }[] = [
        { id: 'copy-url', text: 'Copy URL', action: () => void copyUrl() },
        {
          id: 'open-browser',
          text: 'Open in browser',
          action: () => void openCurrentInBrowser(),
        },
      ];
      if (onPinCurrentAsHome) {
        items.push({ id: 'pin-home', text: 'Pin as home', action: () => void pinAsHome() });
      }
      if (onSaveAsTab) {
        items.push({ id: 'save-tab', text: 'Save as tab', action: () => void saveAsTab() });
      }
      items.push({ id: 'reset', text: 'Reset session', action: () => void hardReset() });

      const menu = await Menu.new({ items });
      // Anchor the menu just under the button's bottom-left corner in
      // logical pixels — LogicalPosition is relative to the window's
      // top-left, matching our DOM rect.
      await menu.popup(new LogicalPosition(rect.left, rect.bottom + 4));
    },
    [copyUrl, openCurrentInBrowser, onPinCurrentAsHome, onSaveAsTab, pinAsHome, saveAsTab, hardReset],
  );

  return (
    <div className="flex-1 min-h-0 flex flex-col gap-2.5">
      {/* Floating toolbar row inside the card — no strip, no divider. Tooltips
          open upward: a bottom bubble would sit under the native webview,
          which paints over all DOM. */}
      <div className="shrink-0 flex items-center gap-1">
        <IconButton onClick={goBack} title="Back (⌘[)" tooltipSide="top">
          <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
            <path d="M9 2 L4 7 L9 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </IconButton>
        <IconButton onClick={goForward} title="Forward (⌘])" tooltipSide="top">
          <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
            <path d="M5 2 L10 7 L5 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </IconButton>
        <IconButton
          onClick={() => {
            reload().catch(() => {});
          }}
          title="Reload (⌘R)"
          tooltipSide="top"
        >
          <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
            <path
              d="M11.5 4.5 A4 4 0 1 0 12 8"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.4"
              strokeLinecap="round"
            />
            <path d="M11.5 2 V5 H8.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </IconButton>

        <div className="relative overflow-hidden flex-1 min-w-0 mx-1 px-1 h-9 flex items-center rounded-full [background:var(--bg-elev)]">
          {/* Load progress rides the address pill's bottom edge — the sizer
              below is covered by the native webview, so a bar there would
              never be seen. */}
          {loading && (
            <div
              role="progressbar"
              aria-label="Loading"
              className="absolute left-0 bottom-0 h-0.5 w-full overflow-hidden pointer-events-none"
            >
              <div
                className="h-full w-2/5 rounded-full motion-reduce:w-full"
                style={{
                  background: accent(0.9),
                  animation: 'stash-web-progress 1.1s linear infinite',
                }}
              />
            </div>
          )}
          {editingUrl ? (
            <Input
              ref={urlInputRef}
              aria-label="Address bar"
              className="h-8 text-body flex-1 min-w-0 !bg-transparent border-none"
              value={urlDraft}
              onChange={(e) => setUrlDraft(e.currentTarget.value)}
              onBlur={() => setEditingUrl(false)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  submitUrl().catch(() => {});
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  setEditingUrl(false);
                }
              }}
            />
          ) : (
            <Tooltip label="Edit URL (⌘L)" side="top">
              <button
                type="button"
                onClick={() => {
                  startEditingUrl().catch(() => {});
                }}
                className="flex items-center gap-2 flex-1 min-w-0 h-8 px-2 text-body t-secondary hover:t-primary rounded-full text-left ring-focus"
              >
                <Favicon url={currentUrl} label={currentTitle || service.label} size={14} />
                <span className="t-primary font-medium shrink-0">{service.label}</span>
                <span className="t-tertiary truncate" title={currentUrl}>{host}</span>
                {zoom !== 1 && (
                  <Tooltip label="Zoom — ⌘0 to reset" side="top">
                    <span className="ml-auto pl-2 t-tertiary tabular-nums shrink-0">
                      {zoomLabel}
                    </span>
                  </Tooltip>
                )}
              </button>
            </Tooltip>
          )}
        </div>

        <IconButton
          title="More actions"
          tooltipSide="top"
          onClick={(e) => void openOverflowMenu(e.currentTarget as HTMLElement)}
        >
          <MoreHorizontalIcon />
        </IconButton>
      </div>
      {/* The sizer IS the webview region: Rust places the native child
          webview exactly over this element's getBoundingClientRect(), so it
          sits inset inside the card padding. The overlays below are only
          visible while the webview is detached. */}
      <div
        ref={sizerRef}
        className="flex-1 min-h-0 relative rounded-[var(--r-card-inner)] overflow-hidden [background:var(--bg-elev)]"
      >
        {!attached && !error && (
          <div className="absolute inset-0 flex items-center justify-center">
            <EmptyState
              glyph
              icon={<Spinner size={24} />}
              title={`Loading ${service.label}…`}
              description={host}
            />
          </div>
        )}
        {error && (
          <div className="absolute inset-0 flex items-center justify-center">
            <EmptyState
              glyph
              icon={<Favicon url={currentUrl} label={service.label} size={28} />}
              title={inTauri ? `Couldn't embed ${service.label}` : 'Available in the desktop app'}
              description={
                inTauri
                  ? error
                  : `${service.label} opens in a native webview that only exists inside Stash.`
              }
              action={
                inTauri ? (
                  <Button size="sm" variant="soft" onClick={() => void syncBounds()}>
                    Try again
                  </Button>
                ) : undefined
              }
            />
          </div>
        )}
      </div>
    </div>
  );
};

