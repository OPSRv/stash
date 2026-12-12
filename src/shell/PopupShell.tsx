import { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import { invoke } from '@tauri-apps/api/core';
import { readText } from '@tauri-apps/plugin-clipboard-manager';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { modules } from '../modules/registry';
import { resolveVisibleModules } from '../modules/visibility';
import { SUPPORTED_VIDEO_URL } from '../modules/downloader/downloads.constants';
import { setPendingDownloaderUrl } from '../modules/downloader/pendingUrl';
import {
  DEV_OPEN_TOOL_EVENT,
  setPendingDevTool,
} from '../modules/dev/pendingTool';
import { looksLikeJwt, stripBearer } from '../modules/dev/tools/jwt/jwt';
import { TabButton } from '../shared/ui/TabButton';
import { IconButton } from '../shared/ui/IconButton';
import { PinIcon } from '../shared/ui/icons';
import { loadSettings } from '../settings/store';
import { npmSetProjects } from '../settings/npmScriptsApi';
import { loadPopupSize, savePopupSize, setPopupWindowSize } from '../settings/windowApi';

import { TAB_ICONS } from './tabIcons';
import { pushPlayerArtwork, pushPlayerIcons, pushTrayMenu } from './trayMenu';
import {
  pruneHistory,
  setCookiesBrowser,
  setDownloadsDir,
  setMaxParallel,
  setRateLimit,
} from '../modules/downloader/api';
import { setTranslatorSettings } from '../modules/translator/api';
import { canvasSetCaptureShortcuts } from '../modules/canvas/api';
import { lightOff, subscribeLightOn } from '../modules/light/api';
import { Cheatsheet } from '../shared/ui/Cheatsheet';
import { GlobeLoader } from '../shared/ui/GlobeLoader';
import { GlobalSearch } from '../shared/ui/GlobalSearch';
import { TranslationBanner } from '../modules/clipboard/TranslationBanner';
import { NowPlayingBar } from '../modules/music/NowPlayingBar';
import { musicHide, type NowPlaying } from '../modules/music/api';
import { WebchatNowPlayingBar } from '../modules/web/WebchatNowPlayingBar';
import { webchatCloseAll, type WebchatNowPlaying } from '../modules/web/webchatApi';
import { applyTheme, subscribeTheme } from '../settings/theme';
import { UpdateAvailableModal } from './UpdateAvailableModal';
import { ActivityStrip } from './ActivityStrip';
import { useShellActivities } from './useShellActivities';

// Chevron glyph for the tab-rail scroll arrows. Kept local — it's the only
// place in the app that needs a bare directional chevron at this size.
const TabChevron = ({ dir }: { dir: 'left' | 'right' }) => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path
      d={dir === 'left' ? 'M10 4l-4 4 4 4' : 'M6 4l4 4-4 4'}
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

export const PopupShell = () => {
  // Module visibility & order live in `settings.json` via the cached
  // `loadSettings()` — read once on cold-start, kept in memory across every
  // ⌘⇧V toggle so we never re-stat the file when the user reopens the popup.
  // We refresh the slice live on `stash:settings-changed` so the Modules
  // tab can flip a toggle and see the tab bar update immediately.
  const [modulePrefs, setModulePrefs] = useState<{
    hidden: readonly string[];
    order: readonly string[];
  }>({ hidden: [], order: [] });
  const visibleModules = useMemo(
    () =>
      resolveVisibleModules(modules, {
        hiddenModules: modulePrefs.hidden,
        moduleOrder: modulePrefs.order,
      }),
    [modulePrefs],
  );
  const [activeId, setActiveId] = useState(modules[0]?.id ?? '');
  const tabRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const stripRef = useRef<HTMLDivElement>(null);
  const [indicator, setIndicator] = useState<{ left: number; width: number }>({
    left: 0,
    width: 0,
  });
  // Whether the tab rail can scroll further in each direction. Drives the
  // flanking arrow buttons (shown only when the rail overflows, each disabled
  // once that edge is reached). The rail itself never shows a scrollbar.
  const [railScroll, setRailScroll] = useState({ left: false, right: false });
  const updateRailScroll = useCallback(() => {
    const el = stripRef.current;
    if (!el) return;
    setRailScroll({
      left: el.scrollLeft > 1,
      right: el.scrollLeft + el.clientWidth < el.scrollWidth - 1,
    });
  }, []);
  const scrollRail = (dir: -1 | 1) => {
    const el = stripRef.current;
    if (!el) return;
    el.scrollBy({
      left: dir * Math.max(120, el.clientWidth * 0.6),
      behavior: 'smooth',
    });
  };
  const railOverflows = railScroll.left || railScroll.right;
  const [cheatsheetOpen, setCheatsheetOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  // Soft-lazy: once a tab is opened its view stays mounted (hidden when
  // inactive) to preserve state and avoid re-fetches. Tabs that were never
  // opened are never loaded — their JS chunk stays off-heap.
  const [visitedIds, setVisitedIds] = useState<Set<string>>(
    () => new Set(activeId ? [activeId] : []),
  );
  const [translation, setTranslation] = useState<null | {
    original: string;
    translated: string;
    to: string;
  }>(null);
  // Clicking the banner pins it open, cancelling the auto-dismiss timer.
  const [translationPinned, setTranslationPinned] = useState(false);
  const [nowPlaying, setNowPlaying] = useState<NowPlaying | null>(null);
  const [webchatNp, setWebchatNp] = useState<WebchatNowPlaying | null>(null);
  const [webchatServices, setWebchatServices] = useState<
    { id: string; url: string }[]
  >([]);

  // Long-lived listeners (clipboard auto-jump, now-playing bars) capture
  // `openTab` once and may reach for ids that the user has since hidden.
  // Read the current visibility through a ref so `openTab` always honours
  // the latest setting without having to re-subscribe each effect.
  const visibleIds = useMemo(() => new Set(visibleModules.map((m) => m.id)), [visibleModules]);
  const visibleIdsRef = useRef<Set<string>>(visibleIds);
  useEffect(() => {
    visibleIdsRef.current = visibleIds;
  }, [visibleIds]);

  // Rust-owned running states (light, plugin FX, pomodoro, stems) for the
  // "Active now" strip; module-owned ones report themselves.
  useShellActivities();

  const openTab = (id: string) => {
    if (!visibleIdsRef.current.has(id)) return;
    setActiveId(id);
    setVisitedIds((prev) => (prev.has(id) ? prev : new Set(prev).add(id)));
  };

  // If the user hides the currently-active tab from Settings → Modules,
  // fall back to the first visible module so the popup never lands on a
  // module that no longer exists in the bar.
  useEffect(() => {
    if (visibleModules.length === 0) return;
    if (visibleModules.some((m) => m.id === activeId)) return;
    setActiveId(visibleModules[0].id);
  }, [visibleModules, activeId]);

  // Position the active-tab pill. Uses layout effect so the indicator moves
  // on the same paint as the highlight changes — no flash on switch. Labels
  // are always visible now, so a single measurement matches the tab's final
  // width (no expansion transition to wait out). `offsetLeft` is relative to
  // the scroll strip, so the pill scrolls with the rail for free. We also
  // nudge the active tab into the viewport when a ⌘⌥n switch lands on a tab
  // that's currently scrolled off-screen, and refresh the arrow state.
  useLayoutEffect(() => {
    const el = tabRefs.current.get(activeId);
    if (!el) return;
    setIndicator({ left: el.offsetLeft, width: el.offsetWidth });
    const strip = stripRef.current;
    if (strip) {
      const start = el.offsetLeft;
      const end = start + el.offsetWidth;
      if (start < strip.scrollLeft) {
        strip.scrollTo({ left: Math.max(0, start - 8), behavior: 'smooth' });
      } else if (end > strip.scrollLeft + strip.clientWidth) {
        strip.scrollTo({
          left: end - strip.clientWidth + 8,
          behavior: 'smooth',
        });
      }
    }
    updateRailScroll();
  }, [activeId, visibleModules, updateRailScroll]);

  // Keep the arrow state in sync when the window resizes — a wider popup may
  // fit every tab (arrows vanish), a narrower one re-introduces overflow.
  // Also observe the strip itself: the active tab expands to icon + label,
  // so the rail's content width changes on every switch, and the arrows
  // appearing/disappearing changes its box — without this the arrow state
  // could latch onto a transient overflow measured mid-relayout.
  useLayoutEffect(() => {
    updateRailScroll();
    window.addEventListener('resize', updateRailScroll);
    const strip = stripRef.current;
    const ro =
      strip && typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => updateRailScroll())
        : null;
    if (strip && ro) {
      ro.observe(strip);
      for (const child of Array.from(strip.children)) ro.observe(child);
    }
    return () => {
      window.removeEventListener('resize', updateRailScroll);
      ro?.disconnect();
    };
  }, [visibleModules, updateRailScroll]);

  // Restore persisted popup size on first mount. Tauri's window defaults to
  // the size declared in tauri.conf.json; if the user resized it in a
  // previous session (larger or smaller), apply the saved logical size here.
  // Saving is wired in a separate effect below, debounced so dragging the
  // edge doesn't hammer the settings file.
  useEffect(() => {
    loadPopupSize()
      .then(async (size) => {
        if (!size) return;
        try {
          await setPopupWindowSize(size);
        } catch {
          // Best-effort: the window may not be ready or the API may be
          // unavailable in tests.
        }
      })
      .catch(() => {});
  }, []);

  // Save size on resize, debounced. Tauri emits a Resized event for every
  // frame of a drag, so we coalesce to one settings write ~250ms after the
  // user stops moving the edge. The whole block is wrapped defensively —
  // test stubs of getCurrentWindow() don't implement onResized/scaleFactor.
  useEffect(() => {
    let timer: number | null = null;
    let unlisten: (() => void) | null = null;
    try {
      const win = getCurrentWindow();
      if (typeof win.onResized !== 'function') return;
      win
        .onResized(({ payload }) => {
          if (timer !== null) window.clearTimeout(timer);
          timer = window.setTimeout(async () => {
            try {
              const scale = await win.scaleFactor();
              await savePopupSize({
                width: payload.width / scale,
                height: payload.height / scale,
              });
            } catch {
              // ignore — resize is a nice-to-have
            }
          }, 250);
        })
        .then((fn) => {
          unlisten = fn;
        })
        .catch(() => {});
    } catch {
      // window API unavailable in this environment
    }
    return () => {
      if (timer !== null) window.clearTimeout(timer);
      unlisten?.();
    };
  }, []);

  // Prefetch the *neighbouring* tabs' chunks (active ± 1) in idle time so a
  // keyboard-driven ⌘⌥← / ⌘⌥→ switch feels instant, while less-likely tabs
  // remain lazy. Previously we preloaded all 12 modules on mount which
  // defeated code-splitting — users who never open the Metronome still paid
  // for its JS on every cold start. Hover on TabButton continues to warm
  // any other tab on demand. Skipped in tests for deterministic behaviour.
  useEffect(() => {
    if (import.meta.env.MODE === 'test') return;
    const idx = visibleModules.findIndex((m) => m.id === activeId);
    if (idx < 0) return;
    const neighbours = [
      visibleModules[idx - 1],
      visibleModules[idx + 1],
    ].filter(Boolean) as typeof visibleModules;
    const preloadNeighbours = () => {
      neighbours.forEach((m) => m.preloadPopup?.().catch(() => {}));
    };
    type IdleWindow = Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (handle: number) => void;
    };
    const w = window as IdleWindow;
    if (typeof w.requestIdleCallback === 'function') {
      const id = w.requestIdleCallback(preloadNeighbours, { timeout: 2000 });
      return () => w.cancelIdleCallback?.(id);
    }
    const t = window.setTimeout(preloadNeighbours, 800);
    return () => window.clearTimeout(t);
  }, [activeId, visibleModules]);

  useEffect(() => {
    let cancelled = false;
    const read = () => {
      loadSettings()
        .then((s) => {
          if (cancelled) return;
          setWebchatServices(
            s.aiWebServices.map((w) => ({ id: w.id, url: w.url })),
          );
          setModulePrefs({ hidden: s.hiddenModules, order: s.moduleOrder });
          applyTheme({
            mode: s.themeMode,
            blur: s.themeBlur,
            paneOpacity: s.themePaneOpacity,
            accent: s.themeAccent,
          });
          return Promise.all([
            setDownloadsDir(s.downloadsFolder),
            setCookiesBrowser(s.cookiesFromBrowser),
            setMaxParallel(s.maxParallelDownloads),
            setRateLimit(s.downloadRateLimit),
            pruneHistory(s.historyRetentionDays),
            setTranslatorSettings({
              enabled: s.translateEnabled,
              target: s.translateTarget,
              minChars: s.translateMinChars,
            }),
            // Apply the user's (possibly rebound) Canvas capture shortcuts.
            canvasSetCaptureShortcuts(
              s.canvasCaptureImageShortcut,
              s.canvasCaptureTextShortcut,
            ).catch(() => {}),
            // Seed the tray "npm scripts" submenus.
            npmSetProjects(s.npmProjects).catch(() => {}),
          ]);
        })
        .catch(() => {});
    };
    read();
    // Live-refresh the visibility prefs when the Modules tab toggles a
    // module off/on or drags a row — Settings broadcasts this event after
    // every `saveSetting`. Cheap to re-read; the cache hands back the same
    // object on subsequent calls.
    const onChanged = (e: Event) => {
      const detail = (e as CustomEvent<string>).detail;
      if (detail === 'npmProjects') {
        loadSettings()
          .then((s) => npmSetProjects(s.npmProjects))
          .catch(() => {});
        return;
      }
      if (detail !== 'hiddenModules' && detail !== 'moduleOrder') return;
      loadSettings()
        .then((s) => {
          if (cancelled) return;
          setModulePrefs({ hidden: s.hiddenModules, order: s.moduleOrder });
        })
        .catch(() => {});
    };
    window.addEventListener('stash:settings-changed', onChanged);
    return () => {
      cancelled = true;
      window.removeEventListener('stash:settings-changed', onChanged);
    };
  }, []);

  // Suspend popup auto-hide while the AI tab is active. Chat state
  // transitions (send, stream, disable-while-streaming) briefly blur the
  // popup, and the Rust blur handler would otherwise hide it mid-message.
  useEffect(() => {
    if (activeId === 'ai') {
      invoke('set_popup_auto_hide', { enabled: false }).catch(() => {});
      return () => {
        invoke('set_popup_auto_hide', { enabled: true }).catch(() => {});
      };
    }
  }, [activeId]);

  useEffect(() => {
    const unlisten = subscribeTheme(applyTheme);
    return () => {
      unlisten.then((fn) => fn()).catch(() => {});
    };
  }, []);

  // Screen fill light: while it's on, Esc turns it off instead of hiding the
  // popup (a ref, so the keydown handler stays synchronous).
  const lightOnRef = useRef(false);
  useEffect(
    () =>
      subscribeLightOn((on) => {
        lightOnRef.current = on;
      }),
    [],
  );

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const typingInInput =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable);
      if (e.key === 'Escape') {
        if (cheatsheetOpen) {
          setCheatsheetOpen(false);
          return;
        }
        // A local handler already absorbed the Escape (cancel rename,
        // clear search, dismiss banner, modal close, etc.) — defer to it.
        if (e.defaultPrevented) return;
        // Light on → the first Esc puts it out; the next one hides as usual.
        if (lightOnRef.current) {
          e.preventDefault();
          lightOnRef.current = false;
          void lightOff().catch(() => {});
          return;
        }
        // Esc always dismisses the popup, regardless of focus target —
        // including inside inputs / textareas. Use Tab or click-out to
        // blur without hiding.
        e.preventDefault();
        invoke('hide_popup').catch(() => {});
        return;
      }
      // ⌘W also hides the popup. `e.code === 'KeyW'` is layout-independent
      // so Ukrainian/Cyrillic keyboards (where Cmd+W produces `ц`) still
      // work. Module-local handlers (Web/Terminal close-tab) may want to
      // keep ⌘W for themselves; defer the dismiss to a microtask so their
      // sync listeners get a chance to preventDefault first.
      if (e.metaKey && !e.shiftKey && !e.altKey && !e.ctrlKey && e.code === 'KeyW') {
        queueMicrotask(() => {
          if (e.defaultPrevented) return;
          invoke('hide_popup').catch(() => {});
        });
        return;
      }
      // ⌘⌥1/2/3 switch modules. Each module declares a stable
      // `tabShortcutDigit` so inserting/reordering modules in registry.ts
      // never shifts muscle memory for existing users. Falls back to the
      // positional default for modules that haven't been migrated.
      if (e.metaKey && e.altKey && /^[1-9]$/.test(e.key)) {
        const digit = Number(e.key);
        const target =
          visibleModules.find((m) => m.tabShortcutDigit === digit) ??
          visibleModules[digit - 1];
        if (target) {
          e.preventDefault();
          openTab(target.id);
        }
        return;
      }
      // ? or ⌘/ opens the keyboard cheatsheet.
      if (!typingInInput && (e.key === '?' || (e.metaKey && e.key === '/'))) {
        e.preventDefault();
        setCheatsheetOpen((v) => !v);
      }
      // ⌘⇧F opens unified search across clipboard + downloads + notes.
      if (e.metaKey && e.shiftKey && (e.key === 'f' || e.key === 'F')) {
        e.preventDefault();
        setSearchOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [cheatsheetOpen, visibleModules]);

  // Rust can ask us to activate a specific tab (e.g. ⌘⇧J opens Notes).
  // Hidden tabs are not eligible — if the user disabled Notes, ⌘⇧J is a
  // no-op rather than a jump to an invisible module.
  useEffect(() => {
    const unlisten = listen<string>('nav:activate', (e) => {
      if (visibleModules.some((m) => m.id === e.payload)) openTab(e.payload);
    });
    return () => {
      unlisten.then((fn) => fn()).catch(() => {});
    };
  }, [visibleModules]);

  // Rebuild the tray context menu to mirror the current tab set. When a
  // future Settings toggle lets the user hide or reorder modules, pushing
  // the new `visibleModules` here keeps the tray in lock-step for free.
  useEffect(() => {
    pushTrayMenu(
      visibleModules.map((m) => ({
        id: m.id,
        title: m.title,
        tabShortcutDigit: m.tabShortcutDigit,
      }))
    );
  }, [visibleModules]);

  // Seed the tray with rasterised transport icons once — they're static so
  // Rust reuses the bytes across every future menu rebuild.
  useEffect(() => {
    pushPlayerIcons();
  }, []);

  // Mirror the YT-Music thumbnail into the tray player block. We push the
  // bytes when the artwork URL *changes*, not on every poll tick, so we
  // don't re-fetch the same image every 2 seconds while a track plays.
  const lastArtworkRef = useRef<string | null>(null);
  useEffect(() => {
    const next = nowPlaying?.artwork || null;
    if (next === lastArtworkRef.current) return;
    lastArtworkRef.current = next;
    pushPlayerArtwork(next);
  }, [nowPlaying?.artwork]);

  // In-app navigation requests (e.g. clipboard → notes after "Save to note").
  // Skip hidden tabs — emitting `stash:navigate` for a disabled module is
  // a programmer error elsewhere; better to no-op than to land on a tab
  // that is not in the bar.
  //
  // Two `detail` shapes flow through this channel:
  //   - `string` — bare tab id (`'ai'`, `'translator'`, …). Used by simple
  //     "go there" buttons.
  //   - `{ tabId: string, file?: string }` — payload-bearing hand-off
  //     (downloader → separator with a file path the receiver pre-fills).
  // We accept both; the receiving tab itself listens to `stash:navigate`
  // again for the file payload (see SeparatorShell).
  useEffect(() => {
    const onNavigate = (e: Event) => {
      const detail = (e as CustomEvent<unknown>).detail;
      const id =
        typeof detail === 'string'
          ? detail
          : detail && typeof detail === 'object' && 'tabId' in detail &&
              typeof (detail as { tabId: unknown }).tabId === 'string'
            ? (detail as { tabId: string }).tabId
            : null;
      if (id && visibleModules.some((m) => m.id === id)) {
        openTab(id);
      }
    };
    window.addEventListener('stash:navigate', onNavigate);
    return () => window.removeEventListener('stash:navigate', onNavigate);
  }, [visibleModules]);

  // When a new clipboard entry is a downloadable social-media URL, jump the
  // user into the Downloader tab and prefill the URL bar. We re-read the
  // clipboard ourselves because `clipboard:changed` only carries the new row
  // id — reading raw text keeps the handshake simple.
  //
  // The prefill is handed off two ways so the Downloader catches it whether
  // it was already mounted or only lazy-loads *after* we flip the tab:
  //   1. `setPendingDownloaderUrl` — module-level slot the Downloader reads
  //      on mount, so a late mount still sees the URL.
  //   2. `stash:downloader-prefill` event — wins when the Downloader is
  //      already mounted and just needs to re-run detect.
  useEffect(() => {
    let pending: number | null = null;
    const unlisten = listen<number>('clipboard:changed', () => {
      // Collapse rapid copy bursts into one readText() + one regex check.
      if (pending !== null) window.clearTimeout(pending);
      pending = window.setTimeout(async () => {
        pending = null;
        try {
          const text = (await readText())?.trim();
          if (!text) return;
          if (SUPPORTED_VIDEO_URL.test(text)) {
            setPendingDownloaderUrl(text);
            openTab('downloads');
            window.dispatchEvent(
              new CustomEvent('stash:downloader-prefill', { detail: text }),
            );
            return;
          }
          // JWTs in the clipboard auto-open the Dev tab → JWT decoder,
          // same handoff pattern as the Downloader URL prefill above.
          // `looksLikeJwt` verifies the segments actually parse so we
          // don't trip on random `a.b.c` strings.
          if (looksLikeJwt(text)) {
            // Drop any leading `Bearer ` so the textarea shows just
            // the token — looksLikeJwt already verified the stripped
            // form parses, so this is safe.
            const token = stripBearer(text);
            const payload = { toolId: 'jwt', payload: { token } };
            setPendingDevTool(payload);
            openTab('dev');
            window.dispatchEvent(
              new CustomEvent(DEV_OPEN_TOOL_EVENT, { detail: payload }),
            );
            return;
          }
        } catch {
          // ignore clipboard read failures — this is a nice-to-have.
        }
      }, 150);
    });
    return () => {
      if (pending !== null) window.clearTimeout(pending);
      unlisten.then((fn) => fn()).catch(() => {});
    };
  }, []);

  // Global listener: translation banner lives at shell level so it renders
  // on every tab, regardless of which module is active when the translation
  // lands. We also unconditionally fire a native notification so the user
  // sees the result even while the popup is hidden.
  useEffect(() => {
    type Payload = {
      id: number;
      original: string;
      translated: string;
      from: string;
      to: string;
    };
    const unlisten = listen<Payload>('clipboard:translated', async (e) => {
      setTranslationPinned(false);
      setTranslation({
        original: e.payload.original,
        translated: e.payload.translated,
        to: e.payload.to,
      });
      try {
        const s = await loadSettings();
        if (!s.translateShowNotification) return;
        const {
          isPermissionGranted,
          requestPermission,
          sendNotification,
        } = await import('@tauri-apps/plugin-notification');
        const granted =
          (await isPermissionGranted()) ||
          (await requestPermission()) === 'granted';
        if (granted) {
          sendNotification({
            title: `Translation → ${e.payload.to.toUpperCase()}`,
            body: e.payload.translated,
          });
        }
      } catch (err) {
        console.error('translate notify failed', err);
      }
    });
    return () => {
      unlisten.then((fn) => fn()).catch(() => {});
    };
  }, []);

  // Auto-dismiss the banner after a comfortable read — but only if the user
  // hasn't dismissed it manually first or pinned it open by clicking. Resets
  // on every new translation.
  useEffect(() => {
    if (!translation || translationPinned) return;
    const t = window.setTimeout(() => setTranslation(null), 12_000);
    return () => window.clearTimeout(t);
  }, [translation, translationPinned]);

  // Music is a native child webview overlay — the React `hidden` attribute
  // collapses its sizer but the native surface keeps rendering over whatever
  // tab is now active. Force-hide it here the moment the user leaves the
  // Music tab so the overlay does not bleed through e.g. Translator.
  useEffect(() => {
    if (activeId !== 'music') {
      musicHide().catch(() => {});
    }
  }, [activeId]);

  // Music webview reports now-playing state every few seconds via the
  // injected poller. We keep the latest snapshot and render a compact bar
  // on every tab (except Music itself) whenever a track is playing.
  useEffect(() => {
    const unlisten = listen<NowPlaying>('music:nowplaying', (e) => {
      setNowPlaying(e.payload);
    });
    return () => {
      unlisten.then((fn) => fn()).catch(() => {});
    };
  }, []);

  useEffect(() => {
    const unlisten = listen<WebchatNowPlaying>('webchat:nowplaying', (e) => {
      setWebchatNp(e.payload);
    });
    return () => {
      unlisten.then((fn) => fn()).catch(() => {});
    };
  }, []);

  return (
    <div className="pane h-full w-full rounded-2xl overflow-hidden flex flex-col relative">
      <header
        data-tauri-drag-region
        onMouseDown={(e) => {
          // Only suppress auto-hide for actual drag-region mousedowns, not
          // clicks on the buttons inside (TabButton, IconButton, etc.).
          // Tauri starts a window drag only when the exact mousedown target
          // carries the attribute, so we mirror that test — this also covers
          // the tab rail strip below, which is its own drag region.
          if (!(e.target as HTMLElement).hasAttribute('data-tauri-drag-region')) return;
          invoke('set_popup_auto_hide', { enabled: false }).catch(() => {});
          const restore = () => {
            invoke('set_popup_auto_hide', { enabled: true }).catch(() => {});
            window.removeEventListener('mouseup', restore);
            window.removeEventListener('blur', restore);
          };
          window.addEventListener('mouseup', restore);
          window.addEventListener('blur', restore);
        }}
        // Scope reflow caused by the active-tab pill sweep and rail
        // scrolling to the header itself, so panning the tabs never re-lays
        // out the tab content or native overlays below. Phone (`max-sm:`):
        // containment off — it would trap the fixed bottom tab bar — and the
        // header shrinks to the right-aligned action cluster.
        className="relative shrink-0 grid items-center gap-3 px-(--sp-canvas) pt-3 cursor-grab active:cursor-grabbing [contain:layout_style] max-sm:flex max-sm:justify-end max-sm:[contain:none]"
        style={{
          // Three-column header: drag spacer | floating pill nav | actions.
          // The side columns reserve room for the two round actions so the
          // pill stays visually centred; the middle column shrinks (and the
          // rail scrolls) only when the window is narrower than the tabs.
          gridTemplateColumns: 'minmax(84px, 1fr) minmax(0, auto) minmax(84px, 1fr)',
        }}
      >
        {/* Left drag spacer — balances the action cluster on the right. */}
        <div data-tauri-drag-region className="h-full max-sm:hidden" />
        {/*
          Floating pill nav. A rounded-full `--bg-pane` container inset from
          the window edges; inactive tabs are round icon buttons, the active
          one expands to icon + label on the sliding lime pill. Its padding
          is a drag region too, so the window can still be moved by grabbing
          the bar between tabs.
        */}
        <nav
          aria-label="Modules"
          data-tauri-drag-region
          // Phone: a floating pill bar at the bottom of the window (the root
          // padding keeps it above the safe-area inset), centred, swipeable.
          className="min-w-0 flex items-center gap-1 rounded-full p-1 [background:var(--bg-pane)] max-sm:fixed max-sm:inset-x-3 max-sm:bottom-3 max-sm:z-40 max-sm:mx-auto max-sm:w-fit max-sm:max-w-[calc(100%-24px)] max-sm:[box-shadow:var(--sh-floating)]"
        >
          {/*
            Left scroll arrow — fallback only: shown when the rail overflows
            (narrow window), disabled once scrolled to the start. Navigation
            is via these arrows (and ⌘⌥n / hover), never a scrollbar.
          */}
          {railOverflows && (
            // Hidden on phone: the bar is swiped there.
            <span className="contents max-sm:hidden">
            <IconButton
              title="Scroll tabs left"
              disabled={!railScroll.left}
              stopPropagation={false}
              onClick={() => scrollRail(-1)}
            >
              <TabChevron dir="left" />
            </IconButton>
            </span>
          )}
          {/*
            Scrollable tab rail. `overflow-x-auto` + `.no-scrollbar` gives a
            horizontally-pannable strip with no visible scrollbar; `min-w-0`
            lets the flex child shrink so it can scroll instead of pushing
            the arrows out of the pill. Mousedowns land on the buttons (not
            the strip) as their exact target, so tab clicks still select
            instead of dragging.
          */}
          <div
            ref={stripRef}
            data-tauri-drag-region
            onScroll={updateRailScroll}
            className="no-scrollbar relative flex min-w-0 items-center gap-1 overflow-x-auto"
          >
            {/*
              Active-tab pill. Sits BEHIND the buttons (earlier in DOM →
              lower paint order for absolute siblings) and echoes each
              button's `rounded-full h-10` geometry. Solid accent fill; the
              active tab switches its ink to `--accent-fg` (see TabButton).
            */}
            <span
              aria-hidden
              className="pointer-events-none absolute top-0 h-10 rounded-full motion-reduce:!transition-none"
              style={{
                background: 'var(--stash-accent)',
                left: 0,
                // translate3d forces a dedicated compositor layer so the
                // sweep paints on the GPU instead of re-rasterising the
                // header every frame. Big win on Intel iGPUs.
                transform: `translate3d(${indicator.left}px, 0, 0)`,
                width: indicator.width,
                willChange: 'transform, width',
                transition:
                  'transform 260ms var(--easing-emphasized), width 260ms var(--easing-emphasized), opacity 150ms ease',
                opacity: indicator.width > 0 ? 1 : 0,
              }}
            />
            {visibleModules.map((m) => (
              <TabButton
                key={m.id}
                ref={(el) => {
                  if (el) tabRefs.current.set(m.id, el);
                  else tabRefs.current.delete(m.id);
                }}
                label={m.title}
                icon={
                  TAB_ICONS[m.id] ? (
                    <span
                      className="inline-flex"
                      data-playing={m.id === 'music' && nowPlaying?.playing ? 'true' : undefined}
                    >
                      {TAB_ICONS[m.id]}
                    </span>
                  ) : undefined
                }
                active={m.id === activeId}
                onClick={() => openTab(m.id)}
                onHover={() => m.preloadPopup?.().catch(() => {})}
              />
            ))}
          </div>
          {/* Right scroll arrow — mirror of the left one. */}
          {railOverflows && (
            <span className="contents max-sm:hidden">
            <IconButton
              title="Scroll tabs right"
              disabled={!railScroll.right}
              stopPropagation={false}
              onClick={() => scrollRail(1)}
            >
              <TabChevron dir="right" />
            </IconButton>
            </span>
          )}
        </nav>
        <div data-tauri-drag-region className="flex items-center justify-end gap-2">
          <IconButton
            size="lg"
            title="Unload inactive tabs"
            disabled={visitedIds.size <= 1}
            stopPropagation={false}
            onClick={() => {
              // Reset the visited set to just the active tab. Inactive tab
              // components unmount (their JS stays loaded, but all component
              // state — streaming buffers, virtualised lists, polls — is
              // released).
              setVisitedIds(new Set(activeId ? [activeId] : []));
              // React unmount alone doesn't destroy webchat webviews —
              // they're attached at the Tauri window level and survive a
              // React teardown. Close them explicitly here. If the AI tab is
              // the active one, keep the current service's webview so we
              // don't log the user out mid-session.
              let keep: string | null = null;
              if (activeId === 'ai') {
                try {
                  const m = localStorage.getItem('stash.ai.lastMode');
                  if (m && m !== 'api' && m !== '') keep = m;
                } catch {
                  // localStorage may be unavailable in some contexts
                }
              }
              void webchatCloseAll(keep).catch(() => {});
            }}
          >
            <svg width="16" height="16" viewBox="0 0 14 14" aria-hidden="true">
              <path
                d="M11.5 7 A4.5 4.5 0 1 1 7 2.5"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.3"
                strokeLinecap="round"
              />
              <path
                d="M8.5 1 L11.5 2.5 L10 5.5"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.3"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </IconButton>
          <IconButton
            size="lg"
            active={pinned}
            title={pinned ? 'Unpin window' : 'Pin window on top'}
            stopPropagation={false}
            onClick={async () => {
              const next = !pinned;
              setPinned(next);
              // One Rust command bundles: NSPanel window level, the pinned
              // flag the blur handler checks, and the cross-platform
              // `set_always_on_top` fallback. The pin is independent of
              // `set_popup_auto_hide`, so drags and dialogs can't undo it.
              await invoke('set_popup_pinned', { pinned: next }).catch(
                () => {},
              );
            }}
          >
            <PinIcon size={16} filled={pinned} />
          </IconButton>
        </div>
      </header>
      {/* "Active now" chips — renders nothing while nothing runs. Sits right
          above the translation / now-playing bars so they read as one
          status region under the header. */}
      <ActivityStrip visibleTabs={visibleIds} />
      {(translation ||
        (nowPlaying && nowPlaying.title && activeId !== 'music') ||
        (webchatNp && webchatNp.title && activeId !== 'web')) && (
        <div className="shrink-0 flex flex-col gap-2 px-(--sp-canvas) pt-2">
          {translation && (
            <TranslationBanner
              original={translation.original}
              translated={translation.translated}
              to={translation.to}
              pinned={translationPinned}
              onPin={() => setTranslationPinned(true)}
              onDismiss={() => setTranslation(null)}
            />
          )}
          {nowPlaying && nowPlaying.title && activeId !== 'music' && (
            <NowPlayingBar
              state={nowPlaying}
              onOpen={() => openTab('music')}
              onClose={() => setNowPlaying(null)}
              onOptimistic={(patch) =>
                setNowPlaying((prev) => (prev ? { ...prev, ...patch } : prev))
              }
            />
          )}
          {webchatNp && webchatNp.title && activeId !== 'web' && (
            <WebchatNowPlayingBar
              state={webchatNp}
              serviceUrl={webchatServices.find((w) => w.id === webchatNp.service)?.url}
              onOpen={() => {
                openTab('web');
                // Tell WebShell which tab to surface when it mounts.
                try {
                  localStorage.setItem('stash.web.lastTab', webchatNp.service);
                } catch {
                  // ignore
                }
                window.dispatchEvent(
                  new CustomEvent('stash:web-open-service', {
                    detail: webchatNp.service,
                  }),
                );
              }}
              onClose={() => setWebchatNp(null)}
              onOptimistic={(patch) =>
                setWebchatNp((prev) => (prev ? { ...prev, ...patch } : prev))
              }
            />
          )}
        </div>
      )}
      {/* Phone: bottom padding keeps content clear of the floating tab bar. */}
      <main className="flex-1 overflow-hidden relative max-sm:pb-(--shell-bottom-nav-space)">
        {visibleModules
          .filter((m) => visitedIds.has(m.id) && m.PopupView)
          .map((m) => {
            const View = m.PopupView!;
            const isActive = m.id === activeId;
            return (
              <div
                key={m.id}
                hidden={!isActive}
                // Query container: module layouts outside a PageCanvas can
                // still use `@max-5xl:` / `@max-2xl:` against the tab width.
                className={isActive ? '@container h-full w-full' : ''}
              >
                <Suspense
                  fallback={
                    <GlobeLoader
                      scale={0.6}
                      caption={`Opening ${m.title}…`}
                    />
                  }
                >
                  <View />
                </Suspense>
              </div>
            );
          })}
        {!visibleModules.some((m) => m.id === activeId && m.PopupView) && (
          <div className="p-4 t-tertiary text-meta">No view.</div>
        )}
      </main>
      <Cheatsheet
        open={cheatsheetOpen}
        onClose={() => setCheatsheetOpen(false)}
        tab={activeId}
      />
      <GlobalSearch
        open={searchOpen}
        onClose={() => setSearchOpen(false)}
        onNavigate={(tab) => openTab(tab)}
      />
      <UpdateAvailableModal />
    </div>
  );
};
