import { useEffect, useRef, useState } from 'react';
import { IconButton } from '../../../shared/ui/IconButton';
import { Tooltip } from '../../../shared/ui/Tooltip';

import { MAX_TABS, type DropPosition, type Tab } from '../types';
import { defaultTabLabel, tabLabel } from '../state/tabStorage';

export type TabBarProps = {
  tabs: Tab[];
  activeId: string;
  /// Id of the tab currently under the drag pointer, or `''` when no
  /// drag is in progress. Driven by the shell's drag manager.
  dropOverTab: string;
  /// Resolved drop zone for tab-on-tab drags (`'left' | 'right'`), used
  /// to render the accent drop-line on the correct edge. `'center'` or
  /// null suppresses the line (pane→tab drops paint the whole tab).
  dropZone?: DropPosition | null;
  onActivate: (tabId: string) => void;
  onClose: (tabId: string) => void;
  onAdd: () => void;
  onRename: (tabId: string, nextLabel: string | undefined) => void;
  /// Pointer-down factory from the shell's drag manager.
  onTabDragStart: (
    tabId: string,
    label: string,
  ) => (e: React.PointerEvent) => void;
};

/// Floating pill group of terminal sessions, sitting on the page canvas
/// above the terminal card. Tabs live in a horizontally scrollable
/// flex row — native scrollbar hidden, edge fades hint at overflow. The
/// "+" button stays fixed outside the scroll area so it's always
/// reachable. Drop target via `data-drop-target` so `useDrag` routes both
/// tab-reorder (tab → tab) and pane-move (pane → tab) through a single
/// gesture path.
export const TabBar = ({
  tabs,
  activeId,
  dropOverTab,
  dropZone = null,
  onActivate,
  onClose,
  onAdd,
  onRename,
  onTabDragStart,
}: TabBarProps) => {
  // Inline rename state is tab-bar-local — the shell doesn't care which
  // tab is mid-rename, only the committed label.
  const [editingId, setEditingId] = useState<string>('');
  const [draft, setDraft] = useState<string>('');

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [fadeLeft, setFadeLeft] = useState(false);
  const [fadeRight, setFadeRight] = useState(false);

  const beginEdit = (tab: Tab, defaultLabel: string) => {
    setEditingId(tab.id);
    setDraft(tab.label ?? defaultLabel);
  };
  const commit = () => {
    if (!editingId) return;
    const raw = draft.trim();
    onRename(editingId, raw.length > 0 ? raw.slice(0, 32) : undefined);
    setEditingId('');
    setDraft('');
  };
  const cancel = () => {
    setEditingId('');
    setDraft('');
  };

  // Watch the scroll container so the edge fades only show when content
  // actually overflows. Listens to both scroll events and resize (tab
  // add/close) via ResizeObserver.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const update = () => {
      const max = el.scrollWidth - el.clientWidth;
      setFadeLeft(el.scrollLeft > 2);
      setFadeRight(max > 2 && el.scrollLeft < max - 2);
    };
    update();
    el.addEventListener('scroll', update, { passive: true });
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => {
      el.removeEventListener('scroll', update);
      ro.disconnect();
    };
  }, [tabs.length]);

  // Keep the active tab visible after activation via keyboard shortcut.
  useEffect(() => {
    const el = scrollRef.current?.querySelector<HTMLElement>(
      `[data-testid="terminal-tab-${activeId}"]`,
    );
    el?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [activeId]);

  return (
    <div
      className="inline-flex items-center gap-1 max-w-full min-w-0 shrink-0 rounded-full p-1 [background:var(--bg-pane)]"
      data-testid="terminal-tab-bar"
      role="tablist"
      aria-label="Terminal sessions"
    >
      <div className="relative min-w-0 flex">
        <div
          ref={scrollRef}
          className="terminal-tabbar-scroll flex items-center gap-1 min-w-0 overflow-x-auto overflow-y-hidden"
        >
          {tabs.map((t, idx) => {
            const active = t.id === activeId;
            const label = tabLabel(t, idx);
            return (
              <div
                key={t.id}
                role="tab"
                aria-selected={active}
                data-drop-target={`tab:${t.id}`}
                onClick={() => onActivate(t.id)}
                onPointerDown={onTabDragStart(t.id, label)}
                className="group relative flex items-center gap-1 h-9 pl-4 pr-1.5 rounded-full text-body font-medium cursor-pointer select-none shrink-0"
                style={{
                  maxWidth: 220,
                  color:
                    dropOverTab === t.id && dropZone === 'center'
                      ? 'var(--accent-fg)'
                      : active
                        ? 'var(--fg)'
                        : 'var(--fg-mute)',
                  background:
                    // Pane→tab drops flood the whole tab (move-into-tab);
                    // tab→tab drops use a thin edge line instead (handled
                    // via the overlay div below).
                    dropOverTab === t.id && dropZone === 'center'
                      ? 'var(--stash-accent)'
                      : active
                        ? 'var(--bg-elev)'
                        : 'transparent',
                  transition: 'background 120ms, color 120ms',
                }}
                data-testid={`terminal-tab-${t.id}`}
              >
                {editingId === t.id ? (
                  <input
                    autoFocus
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    onBlur={commit}
                    onKeyDown={(e) => {
                      e.stopPropagation();
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        commit();
                      } else if (e.key === 'Escape') {
                        e.preventDefault();
                        cancel();
                      }
                    }}
                    onClick={(e) => e.stopPropagation()}
                    onFocus={(e) => e.currentTarget.select()}
                    className="bg-transparent outline-none t-primary text-body"
                    style={{
                      border: '1px solid var(--stash-accent)',
                      borderRadius: 999,
                      padding: '0 8px',
                      width: Math.max(60, draft.length * 8 + 20),
                    }}
                    maxLength={32}
                    data-testid={`terminal-tab-rename-${t.id}`}
                  />
                ) : (
                  <Tooltip
                    label={`${label} — double-click to rename`}
                    side="bottom"
                  >
                    <span
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        beginEdit(t, defaultTabLabel(t, idx));
                      }}
                      style={{
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        minWidth: 0,
                      }}
                    >
                      {label}
                    </span>
                  </Tooltip>
                )}
                {dropOverTab === t.id &&
                  (dropZone === 'left' || dropZone === 'right') && (
                    <span
                      aria-hidden
                      style={{
                        position: 'absolute',
                        top: 6,
                        bottom: 6,
                        [dropZone === 'left' ? 'left' : 'right']: -3,
                        width: 2,
                        borderRadius: 999,
                        background: 'var(--stash-accent)',
                        pointerEvents: 'none',
                      }}
                    />
                  )}
                {tabs.length > 1 ? (
                  <span
                    className={`shrink-0 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity${active ? ' !opacity-100' : ''}`}
                  >
                    <IconButton
                      onClick={() => onClose(t.id)}
                      title={`Close ${label}`}
                      tooltipSide="bottom"
                      data-testid={`terminal-tab-close-${t.id}`}
                      size="sm"
                    >
                      ×
                    </IconButton>
                  </span>
                ) : (
                  <span aria-hidden className="w-2.5 shrink-0" />
                )}
              </div>
            );
          })}
        </div>
        <div
          className="terminal-tabbar-fade terminal-tabbar-fade-left"
          data-visible={fadeLeft}
        />
        <div
          className="terminal-tabbar-fade terminal-tabbar-fade-right"
          data-visible={fadeRight}
        />
      </div>
      <IconButton
        onClick={onAdd}
        disabled={tabs.length >= MAX_TABS}
        title={
          tabs.length >= MAX_TABS
            ? `Max ${MAX_TABS} tabs`
            : 'New shell (open another terminal session)'
        }
        tooltipSide="bottom"
        data-testid="terminal-tab-new"
        size="lg"
      >
        +
      </IconButton>
    </div>
  );
};
