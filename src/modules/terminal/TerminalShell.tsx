import { useCallback, useEffect, useRef, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import { invoke } from '@tauri-apps/api/core';
import { PageCanvas } from '../../shared/ui/PageCanvas';

import {
  ptyClose,
  ptyGetCwd,
  ptyWrite,
  shellQuote,
  terminalBindRun,
  terminalTakePendingRuns,
  type PendingRun,
} from './api';
import { encodeBase64 } from './ui/xtermTheme';
import { useDrag } from './hooks/useDrag';
import { loadSettings } from '../../settings/store';
import {
  allLeafIds,
  clampFontSize,
  DEFAULT_FONT_SIZE,
  loadStoredActive,
  loadStoredFontSize,
  loadStoredTabs,
  newPaneId,
  newTabId,
  saveFontSize,
  saveTabs,
  tabLabel,
} from './state/tabStorage';
import {
  applyRatioDrag,
  closePane as closePaneOp,
  closeTab as closeTabOp,
  dropPaneOnPane,
  movePaneToTab,
  reorderTabs,
  splitPane as splitPaneOp,
} from './state/tabOps';
import { collectLeafIds, countLeaves, leaf } from './state/paneTree';
import {
  MAX_PANES_PER_TAB,
  MAX_TABS,
  type DropPosition,
  type Orientation,
  type Tab,
} from './types';
import { TabContent } from './TabContent';
import { DragGhost } from './ui/DragGhost';
import { TabBar } from './ui/TabBar';

/// Public terminal entrypoint. Thin orchestrator: owns the tab state,
/// persistence, drag manager, keyboard shortcuts, and popup-auto-hide
/// suppression. All rendering (tab bar, pane bodies, compose strip) is
/// delegated to split-out components under `./ui/` and `./TerminalPane`.
export const TerminalShell = () => {
  const [tabs, setTabs] = useState<Tab[]>(loadStoredTabs);
  const [activeId, setActiveId] = useState<string>(() =>
    loadStoredActive(loadStoredTabs()[0]?.id ?? 'tab-1'),
  );
  const [focusedPane, setFocusedPane] = useState<string>(() => {
    const first = loadStoredTabs()[0];
    return first ? collectLeafIds(first.root)[0] : 'pane-1';
  });
  const [revision, setRevision] = useState(0);
  const bumpRevision = useCallback(() => setRevision((n) => n + 1), []);
  /// Seed cwd for panes created via split, keyed by new pane id.
  /// Populated in `splitPane`, read by `TabContent` to feed each
  /// `TerminalPane`'s `initialCwd` prop on its very first boot.
  /// Entries are one-shot: a pane only uses its seed once.
  const initialCwdsRef = useRef<Map<string, string>>(new Map());
  const getInitialCwd = useCallback(
    (paneId: string) => initialCwdsRef.current.get(paneId),
    [],
  );
  /// One-shot startup command per new pane id (tray npm scripts,
  /// assistant). `TerminalPane` takes it right after its PTY spawns;
  /// taking deletes the entry so a remount never re-runs it.
  const initialCommandsRef = useRef<Map<string, string>>(new Map());
  const takeInitialCommand = useCallback((paneId: string) => {
    const cmd = initialCommandsRef.current.get(paneId);
    initialCommandsRef.current.delete(paneId);
    return cmd;
  }, []);
  /// Terminal font size shared by every pane. Persisted so users don't
  /// have to re-adjust after reopening the popup. ⌘+/⌘−/⌘0 mutate this
  /// from the keyboard handler below.
  const [fontSize, setFontSize] = useState<number>(loadStoredFontSize);
  useEffect(() => {
    saveFontSize(fontSize);
  }, [fontSize]);
  const bumpFontSize = useCallback((delta: number) => {
    setFontSize((prev) => clampFontSize(prev + delta));
  }, []);
  const resetFontSize = useCallback(() => setFontSize(DEFAULT_FONT_SIZE), []);
  /// Leaf id that temporarily takes over the whole tab (hides its
  /// siblings via a full-cover overlay). Null → normal tiling. Toggled
  /// by `⌘E` and by the pane context menu's "Maximize" item. Clears
  /// automatically when the maximized leaf no longer exists in the
  /// active tab (close, drag across tabs).
  const [maximizedPane, setMaximizedPane] = useState<string | null>(null);
  const maximizedPaneRef = useRef(maximizedPane);
  useEffect(() => {
    maximizedPaneRef.current = maximizedPane;
  }, [maximizedPane]);

  // Refs kept in sync with state so the document-level keyboard
  // listener (bound once on mount) always sees current values.
  const rootRef = useRef<HTMLDivElement>(null);
  const tabsRef = useRef(tabs);
  const activeIdRef = useRef(activeId);
  const focusedPaneRef = useRef(focusedPane);
  useEffect(() => {
    tabsRef.current = tabs;
  }, [tabs]);
  useEffect(() => {
    activeIdRef.current = activeId;
  }, [activeId]);
  useEffect(() => {
    focusedPaneRef.current = focusedPane;
  }, [focusedPane]);

  useEffect(() => {
    saveTabs(tabs, activeId);
  }, [tabs, activeId]);

  // Snap `activeId` to a tab that actually exists — guards against a
  // closed active tab leaving the shell pointing at a missing id.
  useEffect(() => {
    if (!tabs.some((t) => t.id === activeId) && tabs[0]) {
      setActiveId(tabs[0].id);
    }
  }, [tabs, activeId]);

  // Keep focusedPane inside the active tab.
  useEffect(() => {
    const active = tabs.find((t) => t.id === activeId);
    if (!active) return;
    const leaves = collectLeafIds(active.root);
    if (!leaves.includes(focusedPane)) setFocusedPane(leaves[0]);
  }, [tabs, activeId, focusedPane]);

  // Open a fresh tab in `cwd` that runs `command` once its shell is up.
  // When the tab cap is reached, fall back to the focused pane: `cd` there
  // and run the command in place rather than silently dropping it.
  // Returns the pane id the command landed in.
  const openTabRunning = useCallback(
    (cwd: string, command: string, label: string | null): string => {
      const prev = tabsRef.current;
      if (prev.length >= MAX_TABS) {
        const paneId = focusedPaneRef.current;
        ptyWrite(paneId, encodeBase64(`cd ${shellQuote(cwd)} && ${command}\r`)).catch(
          () => {},
        );
        return paneId;
      }
      const tabId = newTabId(new Set(prev.map((t) => t.id)));
      const paneId = newPaneId(allLeafIds(prev));
      initialCwdsRef.current.set(paneId, cwd);
      initialCommandsRef.current.set(paneId, command);
      const next: Tab[] = [...prev, { id: tabId, root: leaf(paneId), label: label ?? undefined }];
      // Update the ref eagerly so several queued runs drained in one batch
      // get distinct tab/pane ids.
      tabsRef.current = next;
      setTabs(next);
      setActiveId(tabId);
      setFocusedPane(paneId);
      return paneId;
    },
    [],
  );

  const runInNewTab = useCallback(
    (run: PendingRun) => {
      const paneId = openTabRunning(run.cwd, run.command, run.label);
      terminalBindRun(run.runId, paneId).catch(() => {});
    },
    [openTabRunning],
  );

  // Bridge for /claude_code Telegram + CLI command. Backend fires
  // `terminal:launch_claude` with an optional folder. With a folder (from
  // the command or Settings → Terminal → Working folder) Claude gets a
  // fresh tab there — a new shell starts in $HOME, which Claude Code
  // would otherwise stop on with its workspace-trust prompt. Without one
  // we forward a CustomEvent scoped to the focused pane so exactly one
  // pane runs the launcher.
  useEffect(() => {
    let dispose: (() => void) | null = null;
    let disposed = false;
    listen<{ cwd?: string | null } | null>('terminal:launch_claude', async (evt) => {
      const settings = await loadSettings().catch(() => null);
      const cwd = evt.payload?.cwd || settings?.terminalClaudeCwd || '';
      if (cwd) {
        openTabRunning(cwd, (settings?.terminalClaudeCommand || 'claude').trim(), 'Claude');
        return;
      }
      const paneId = focusedPaneRef.current;
      if (!paneId) return;
      window.dispatchEvent(
        new CustomEvent('stash:terminal-launch-claude', { detail: paneId }),
      );
    })
      .then((fn) => {
        if (disposed) fn();
        else dispose = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      dispose?.();
    };
  }, [openTabRunning]);

  // Rust parks run requests in a queue (the tab is lazy, so an event fired
  // before mount would be lost). Drain on mount, and again on every
  // `terminal:run_command` ping. Both paths go through the same
  // take-once command, so a request can never run twice.
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    // Apply results even if this effect was torn down meanwhile: a taken
    // request is gone from the Rust queue, and under StrictMode's
    // mount→unmount→mount the component instance (and its refs) survive.
    const drain = () => {
      terminalTakePendingRuns()
        .then((runs) => runs.forEach(runInNewTab))
        .catch(() => {});
    };
    listen('terminal:run_command', drain)
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    drain();
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [runInNewTab]);

  // Tray "Show in Terminal" for a running npm script: activate the tab
  // holding that pane and focus it.
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    listen<string>('terminal:focus_pane', ({ payload: paneId }) => {
      const tab = tabsRef.current.find((t) =>
        collectLeafIds(t.root).includes(paneId),
      );
      if (!tab) return;
      setActiveId(tab.id);
      setFocusedPane(paneId);
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  // Auto-clear maximize when its pane no longer exists in the active
  // tab (could have been closed or dragged elsewhere).
  useEffect(() => {
    if (!maximizedPane) return;
    const active = tabs.find((t) => t.id === activeId);
    if (!active || !collectLeafIds(active.root).includes(maximizedPane)) {
      setMaximizedPane(null);
    }
  }, [tabs, activeId, maximizedPane]);

  const toggleMaximize = useCallback((paneId: string) => {
    setMaximizedPane((cur) => (cur === paneId ? null : paneId));
    bumpRevision();
  }, [bumpRevision]);

  // Suppress popup auto-hide once while the Terminal tab is mounted.
  // Shells (Claude Code especially) steal focus when children spawn;
  // without this the popup would dismiss itself mid-session.
  useEffect(() => {
    invoke('set_popup_auto_hide', { enabled: false }).catch(() => {});
    return () => {
      invoke('set_popup_auto_hide', { enabled: true }).catch(() => {});
    };
  }, []);

  // Re-fit on tab switch / tab count change so the newly-revealed
  // pane knows its real size.
  useEffect(() => {
    bumpRevision();
  }, [activeId, tabs.length, bumpRevision]);

  // ---- tab/pane mutators ------------------------------------------
  const addTab = useCallback(() => {
    setTabs((prev) => {
      if (prev.length >= MAX_TABS) return prev;
      const tabIds = new Set(prev.map((t) => t.id));
      const paneIds = allLeafIds(prev);
      const tabId = newTabId(tabIds);
      const paneId = newPaneId(paneIds);
      setActiveId(tabId);
      setFocusedPane(paneId);
      return [...prev, { id: tabId, root: leaf(paneId) }];
    });
  }, []);

  const closeTab = useCallback((tabId: string) => {
    setTabs((prev) => {
      const target = prev.find((t) => t.id === tabId);
      if (!target) return prev;
      const next = closeTabOp(prev, tabId);
      if (next === prev) return prev;
      // Kill each pane's PTY so its shell child exits with the UI.
      for (const p of collectLeafIds(target.root)) {
        ptyClose(p).catch(() => {});
        initialCwdsRef.current.delete(p);
        initialCommandsRef.current.delete(p);
      }
      if (tabId === activeIdRef.current) {
        const idx = prev.findIndex((t) => t.id === tabId);
        const fallback = next[Math.max(0, idx - 1)] ?? next[0];
        setActiveId(fallback.id);
      }
      return next;
    });
  }, []);

  const splitPane = useCallback(
    (
      tabId: string,
      paneId: string,
      orientation: Orientation,
      sourceCwd?: string,
    ) => {
      setTabs((prev) => {
        const { tabs: next, newPaneId: created } = splitPaneOp(
          prev,
          tabId,
          paneId,
          orientation,
        );
        if (next !== prev && created) {
          if (sourceCwd && sourceCwd.trim().length > 0) {
            initialCwdsRef.current.set(created, sourceCwd);
          }
          setFocusedPane(created);
        }
        return next;
      });
      bumpRevision();
    },
    [bumpRevision],
  );

  const closePane = useCallback(
    (tabId: string, paneId: string) => {
      setTabs((prev) => {
        const next = closePaneOp(prev, tabId, paneId);
        if (next === prev) return prev;
        ptyClose(paneId).catch(() => {});
        initialCwdsRef.current.delete(paneId);
        initialCommandsRef.current.delete(paneId);
        const target = next.find((t) => t.id === tabId);
        if (target) {
          const leaves = collectLeafIds(target.root);
          if (!leaves.includes(focusedPaneRef.current)) {
            setFocusedPane(leaves[0]);
          }
        }
        return next;
      });
      bumpRevision();
    },
    [bumpRevision],
  );

  const setRatios = useCallback(
    (tabId: string, path: number[], index: number, absolutePct: number) => {
      setTabs((prev) => applyRatioDrag(prev, tabId, path, index, absolutePct));
    },
    [],
  );

  const renameTab = useCallback((tabId: string, label: string | undefined) => {
    setTabs((prev) =>
      prev.map((t) => (t.id === tabId ? { ...t, label } : t)),
    );
  }, []);

  // ---- drag dispatcher --------------------------------------------
  const commitDrop = useCallback(
    (source: `tab:${string}` | `pane:${string}`, target: string, zone: DropPosition) => {
      if (source.startsWith('tab:') && target.startsWith('tab:')) {
        setTabs((prev) =>
          reorderTabs(
            prev,
            source.slice('tab:'.length),
            target.slice('tab:'.length),
            zone,
          ),
        );
        return;
      }
      if (source.startsWith('pane:')) {
        const pid = source.slice('pane:'.length);
        if (target.startsWith('tab:')) {
          const destTabId = target.slice('tab:'.length);
          setTabs((prev) => {
            const res = movePaneToTab(prev, pid, destTabId);
            if (res.tabs === prev) return prev;
            if (res.activateTabId) setActiveId(res.activateTabId);
            if (res.focusPaneId) setFocusedPane(res.focusPaneId);
            return res.tabs;
          });
          bumpRevision();
          return;
        }
        if (target.startsWith('pane:')) {
          const destPaneId = target.slice('pane:'.length);
          setTabs((prev) => {
            const res = dropPaneOnPane(prev, pid, destPaneId, zone);
            if (res.tabs === prev) return prev;
            if (res.activateTabId) setActiveId(res.activateTabId);
            if (res.focusPaneId) setFocusedPane(res.focusPaneId);
            return res.tabs;
          });
          bumpRevision();
        }
      }
    },
    [bumpRevision],
  );

  const { dragState, beginDrag, dropOverTab } = useDrag(commitDrop);

  // ---- keyboard shortcuts -----------------------------------------
  // ⌘T new tab, ⌘W close pane-if-split-else-tab, ⌘1..⌘8 switch,
  // ⌘D / ⌘⇧D split, ⌘⌥←/→ cycle pane focus. Captured at document
  // level so browser defaults (⌘T opens a new browser tab in dev)
  // never steal the keypress.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // macOS convention: Cmd is the chord modifier; Ctrl must pass
      // through so the shell still receives ^C / ^Z / ^D / ^T etc.
      // Treating `ctrlKey` as interchangeable with `metaKey` here would
      // hijack those canonical terminal chords.
      if (!e.metaKey) return;
      // PopupShell keeps visited tabs mounted under `hidden`; without this
      // guard ⌘W on another tab would close terminal tabs instead of
      // hiding the popup.
      if (rootRef.current?.closest('[hidden]')) return;
      // Letters via `e.code` so chords work on any layout (Cmd+W on a
      // Ukrainian layout reports `e.key === 'ц'`).
      const key = /^Key[A-Z]$/.test(e.code)
        ? e.code.slice(3).toLowerCase()
        : e.key.toLowerCase();

      if (e.altKey && (key === 'arrowleft' || key === 'arrowright')) {
        const curTabs = tabsRef.current;
        const curTab = curTabs.find((t) => t.id === activeIdRef.current);
        if (curTab) {
          const leaves = collectLeafIds(curTab.root);
          if (leaves.length > 1) {
            e.preventDefault();
            e.stopPropagation();
            const idx = leaves.indexOf(focusedPaneRef.current);
            const next =
              key === 'arrowright'
                ? leaves[(idx + 1) % leaves.length]
                : leaves[(idx - 1 + leaves.length) % leaves.length];
            setFocusedPane(next);
          }
        }
        return;
      }
      if (e.altKey) return;

      if (key === 't') {
        e.preventDefault();
        e.stopPropagation();
        addTab();
        return;
      }
      if (key === 'w') {
        e.preventDefault();
        e.stopPropagation();
        const curTabs = tabsRef.current;
        const curTab = curTabs.find((t) => t.id === activeIdRef.current);
        if (curTab && countLeaves(curTab.root) > 1) {
          closePane(curTab.id, focusedPaneRef.current);
          return;
        }
        if (curTabs.length > 1) {
          closeTab(activeIdRef.current);
          return;
        }
        // Last tab + last pane: mirror native macOS ⌘W by hiding the popup.
        // Same path as Escape / tray toggle, so focus bookkeeping is right
        // across the embedded webviews.
        invoke('hide_popup').catch(() => {});
        return;
      }
      if (key === 'd') {
        const curTabs = tabsRef.current;
        const curTab = curTabs.find((t) => t.id === activeIdRef.current);
        if (!curTab || countLeaves(curTab.root) >= MAX_PANES_PER_TAB) return;
        e.preventDefault();
        e.stopPropagation();
        const orientation: Orientation = e.shiftKey ? 'column' : 'row';
        const sourcePane = focusedPaneRef.current;
        // Rust is authoritative for cwd (OSC 7 → last_cwd). Fetch
        // before mutating state so the new pane inherits the exact
        // directory the focused shell is in right now.
        ptyGetCwd(sourcePane)
          .catch(() => null)
          .then((cwd) => {
            splitPane(curTab.id, sourcePane, orientation, cwd ?? undefined);
          });
        return;
      }
      if (key === 'e' && !e.shiftKey) {
        // ⌘E toggles maximize on the focused pane. ⌘⇧E is compose (pane-local).
        const curTabs = tabsRef.current;
        const curTab = curTabs.find((t) => t.id === activeIdRef.current);
        if (!curTab || countLeaves(curTab.root) < 2) return;
        e.preventDefault();
        e.stopPropagation();
        toggleMaximize(focusedPaneRef.current);
        return;
      }
      // ⌘+ / ⌘= / ⌘− / ⌘0 — terminal font size. macOS produces `=` for
      // the plus key without shift, and `+` with shift; accept both so
      // the chord works regardless of which the user presses.
      if (key === '=' || key === '+') {
        e.preventDefault();
        e.stopPropagation();
        bumpFontSize(1);
        return;
      }
      if (key === '-' || key === '_') {
        e.preventDefault();
        e.stopPropagation();
        bumpFontSize(-1);
        return;
      }
      if (key === '0') {
        e.preventDefault();
        e.stopPropagation();
        resetFontSize();
        return;
      }
      if (key >= '1' && key <= '8') {
        const n = Number(key);
        const curTabs = tabsRef.current;
        if (curTabs[n - 1]) {
          e.preventDefault();
          e.stopPropagation();
          setActiveId(curTabs[n - 1].id);
        }
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [addTab, closePane, closeTab, splitPane, toggleMaximize, bumpFontSize, resetFontSize]);

  return (
    <div ref={rootRef} className="h-full min-h-0">
      <PageCanvas scroll={false} ariaLabel="Terminal">
        {/* Floating session pill on the canvas, above the terminal card. */}
        <div className="shrink-0 flex min-w-0">
          <TabBar
            tabs={tabs}
            activeId={activeId}
            dropOverTab={dropOverTab}
            dropZone={
              dragState && dropOverTab && dragState.source.startsWith('tab:')
                ? dragState.zone
                : null
            }
            onActivate={setActiveId}
            onClose={closeTab}
            onAdd={addTab}
            onRename={renameTab}
            onTabDragStart={(tabId, label) => beginDrag(`tab:${tabId}`, label)}
          />
        </div>
        {/* The terminal card. The inner `relative` box is the definite-size
            container every TabContent overlays (`absolute inset-0`), so
            xterm's FitAddon always measures a concrete rect. */}
        <div className="flex-1 min-h-0 flex flex-col rounded-[var(--r-card)] [background:var(--bg-pane)] p-2">
          <div className="flex-1 relative" style={{ minHeight: 0 }}>
            {tabs.map((t) => (
              <TabContent
                key={t.id}
                tab={t}
                visible={t.id === activeId}
                focusedPane={focusedPane}
                setFocusedPane={setFocusedPane}
                onSplit={(paneId, orientation, sourceCwd) =>
                  splitPane(t.id, paneId, orientation, sourceCwd)
                }
                getInitialCwd={getInitialCwd}
                takeInitialCommand={takeInitialCommand}
                fontSize={fontSize}
                onClosePane={(paneId) => closePane(t.id, paneId)}
                onRatios={(path, index, pct) => setRatios(t.id, path, index, pct)}
                onPaneDragStart={(pid, label) => beginDrag(`pane:${pid}`, label)}
                maximizedPane={t.id === activeId ? maximizedPane : null}
                onToggleMaximize={toggleMaximize}
                revision={revision}
              />
            ))}
            {dragState && (
              <DragGhost
                x={dragState.x}
                y={dragState.y}
                label={dragState.label}
                zone={dragState.zone}
                hasTarget={!!dragState.target}
              />
            )}
          </div>
        </div>
      </PageCanvas>
    </div>
  );
};

// Explicit tabLabel re-export so module-level consumers that read
// labels (e.g. future e2e hooks) don't need to reach into `state/`.
export { tabLabel };
