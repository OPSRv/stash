import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { listen } from '@tauri-apps/api/event';
import { appDataDir, join } from '@tauri-apps/api/path';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { invoke } from '@tauri-apps/api/core';

import { requestSettingsSection } from '../../../settings/pendingSettingsSection';
import { Badge } from '../../../shared/ui/Badge';
import { TelegramKindBadge } from '../TelegramKindBadge';
import { IconButton } from '../../../shared/ui/IconButton';
import { SearchInput } from '../../../shared/ui/SearchInput';
import { Button } from '../../../shared/ui/Button';
import { Card, CardHeader } from '../../../shared/ui/Card';
import { EmptyState } from '../../../shared/ui/EmptyState';
import { NoteIcon, SearchIcon } from '../../../shared/ui/icons';
import * as api from '../api';
import type { ConnectionStatus, InboxItem } from '../types';
import {
  DocumentItem,
  PhotoItem,
  TextItem,
  VideoItem,
  VideoNoteItem,
} from './inbox/MediaItems';
import { VoiceItem } from './inbox/VoiceItem';
import { TranscriptArea } from '../../../shared/ui/TranscriptArea';

type Group = {
  label: string;
  items: InboxItem[];
};

const ONE_DAY = 24 * 60 * 60;

const startOfDay = (unix: number) => {
  const d = new Date(unix * 1000);
  d.setHours(0, 0, 0, 0);
  return Math.floor(d.getTime() / 1000);
};

const basenameFromPath = (p: string | null): string =>
  p ? p.replace(/^.*[\\/]/, '') : '';

/// Text haystack for the in-inbox search field. Hits on message body,
/// transcript, caption and attached filename — everything a user
/// would type to find an item.
const haystack = (item: InboxItem): string =>
  [
    item.text_content ?? '',
    item.transcript ?? '',
    item.caption ?? '',
    basenameFromPath(item.file_path),
    item.kind,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();

const groupByDay = (items: InboxItem[]): Group[] => {
  if (items.length === 0) return [];
  const today = startOfDay(Math.floor(Date.now() / 1000));
  const yesterday = today - ONE_DAY;
  const buckets = new Map<number, InboxItem[]>();
  for (const it of items) {
    const day = startOfDay(it.received_at);
    const bucket = buckets.get(day) ?? [];
    bucket.push(it);
    buckets.set(day, bucket);
  }
  const out: Group[] = [];
  for (const [day, bucket] of buckets) {
    let label: string;
    if (day === today) label = 'Today';
    else if (day === yesterday) label = 'Yesterday';
    else {
      const d = new Date(day * 1000);
      label = d.toLocaleDateString(undefined, {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
      });
    }
    out.push({ label, items: bucket });
  }
  return out;
};

const formatTime = (unix: number) =>
  new Date(unix * 1000).toLocaleTimeString(undefined, {
    hour: '2-digit',
    minute: '2-digit',
  });

const navigateTo = (tab: string) => {
  window.dispatchEvent(new CustomEvent('stash:navigate', { detail: tab }));
};

const openSettingsTelegram = () => {
  // See `pendingSettingsSection` for why we don't dispatch the
  // section event here directly — the lazy Settings tab mount runs
  // *after* the microtask, so a fresh section listener never sees it.
  requestSettingsSection('telegram');
  navigateTo('settings');
};

const isPaired = (s: ConnectionStatus | null) => s?.kind === 'paired';

export function InboxPanel() {
  const [items, setItems] = useState<InboxItem[] | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [transcribing, setTranscribing] = useState<Set<number>>(new Set());
  const [failed, setFailed] = useState<Set<number>>(new Set());
  const [query, setQuery] = useState('');
  const [selection, setSelection] = useState<Set<number>>(new Set());
  const [connection, setConnection] = useState<ConnectionStatus | null>(null);
  const panelRef = useRef<HTMLElement | null>(null);

  const refresh = useCallback(async () => {
    try {
      const rows = await api.listInbox();
      // Backend stores `file_path` relative to the app data dir. The
      // asset protocol (used by <img>, <audio>, <video>) needs an
      // absolute path, so we resolve once and rewrite the field in
      // place before handing the list to the renderer.
      const base = await appDataDir();
      const resolved = await Promise.all(
        rows.map(async (row): Promise<InboxItem> => {
          if (!row.file_path) return row;
          if (row.file_path.startsWith('/')) return row;
          const abs = await join(base, row.file_path);
          return { ...row, file_path: abs };
        }),
      );
      setItems(resolved);
      // Prune selections that no longer refer to existing rows —
      // happens after a bulk-delete round-trip.
      setSelection((prev) => {
        const next = new Set<number>();
        for (const r of resolved) if (prev.has(r.id)) next.add(r.id);
        return next;
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void refresh();
    // Pull connection status once so the empty-state can steer the user
    // to Settings when the bot isn't paired yet.
    void api
      .status()
      .then(setConnection)
      .catch(() => setConnection(null));
    let unlisten: (() => void) | undefined;
    Promise.all([
      listen<number>('telegram:inbox_added', () => refresh()),
      listen<number>('telegram:inbox_updated', (e) => {
        setTranscribing((prev) => {
          if (!prev.has(e.payload)) return prev;
          const next = new Set(prev);
          next.delete(e.payload);
          return next;
        });
        setFailed((prev) => {
          if (!prev.has(e.payload)) return prev;
          const next = new Set(prev);
          next.delete(e.payload);
          return next;
        });
        void refresh();
      }),
      listen<number>('telegram:transcribing', (e) => {
        setTranscribing((prev) => new Set(prev).add(e.payload));
      }),
      listen<number>('telegram:transcribe_failed', (e) => {
        setTranscribing((prev) => {
          const next = new Set(prev);
          next.delete(e.payload);
          return next;
        });
        setFailed((prev) => new Set(prev).add(e.payload));
      }),
    ]).then((unsubs) => {
      unlisten = () => unsubs.forEach((u) => u());
    });
    return () => {
      unlisten?.();
    };
  }, [refresh]);

  // Drag-and-drop: dropping a file onto the panel creates a fresh
  // note with that file attached. Telegram inbox is the right surface
  // for this because the whole point of the panel is "things coming in
  // from outside".
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let active = true;
    // Outside the Tauri webview (Vite-only dev / e2e) there is no webview
    // handle — skip drag-and-drop instead of crashing the tab.
    let webview: ReturnType<typeof getCurrentWebview>;
    try {
      webview = getCurrentWebview();
    } catch {
      return;
    }
    webview
      .onDragDropEvent(async (event) => {
        if (!active || event.payload.type !== 'drop') return;
        const paths = event.payload.paths;
        if (!paths || paths.length === 0) return;
        setError(null);
        try {
          // Create a lightweight note per file, attach the file. We
          // route through the Notes commands directly — the same
          // backend logic that Telegram inbox → note uses.
          for (const p of paths) {
            const filename = p.replace(/^.*[\\/]/, '');
            const noteId = await invoke<number>('notes_create', {
              title: filename || 'Dropped file',
              body: '',
            });
            await invoke('notes_add_attachment', {
              noteId,
              sourcePath: p,
            });
          }
          navigateTo('notes');
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e));
        }
      })
      .then((u) => {
        unlisten = u;
      });
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  const visibleItems = useMemo(() => {
    if (!items) return [];
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter((it) => haystack(it).includes(q));
  }, [items, query]);

  const groups = useMemo(() => groupByDay(visibleItems), [visibleItems]);

  const runOn = async (id: number, fn: () => Promise<unknown>) => {
    setBusyId(id);
    setError(null);
    try {
      await fn();
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId(null);
    }
  };

  const toggleSelect = (id: number) => {
    setSelection((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const clearSelection = () => setSelection(new Set());

  // Esc clears the inbox selection without dismissing the entire Stash
  // popup. Capture-phase + stopImmediatePropagation so PopupShell's
  // window-level Esc handler — which would otherwise hide the popup —
  // doesn't run while there's something selected. Same pattern as the
  // shared `Modal`/`Lightbox` Esc fix.
  useEffect(() => {
    if (selection.size === 0) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      e.stopImmediatePropagation();
      e.preventDefault();
      clearSelection();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [selection.size]);

  const bulkDelete = async () => {
    setError(null);
    const ids = Array.from(selection);
    for (const id of ids) {
      try {
        await api.deleteInboxItem(id);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    }
    clearSelection();
    await refresh();
  };

  const bulkSaveToNotes = async () => {
    setError(null);
    const ids = Array.from(selection);
    for (const id of ids) {
      try {
        await api.sendInboxToNotes(id);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    }
    clearSelection();
    await refresh();
    navigateTo('notes');
  };

  const loaded = items !== null;
  const allItems = items ?? [];
  const hasItems = allItems.length > 0;
  const noMatches = hasItems && visibleItems.length === 0;
  const selCount = selection.size;

  return (
    // Medium: the summary column becomes a row of cards under the thread;
    // compact: everything stacks (thread first) and the canvas scrolls.
    <div className="flex-1 min-h-0 flex gap-(--sp-gap) @max-5xl:flex-col @max-2xl:flex-none">
      <InboxSummary items={allItems} loaded={loaded} connection={connection} />

      {/* Thread card: header row (title + search, or the bulk actions
          while rows are selected) and the scrolling message stream. */}
      <section
        ref={panelRef}
        aria-label="Telegram inbox"
        className="flex-1 min-w-0 min-h-0 flex flex-col rounded-[var(--r-card)] [background:var(--bg-pane)] overflow-hidden @max-2xl:flex-none @max-2xl:h-[75dvh]"
      >
        <div className="shrink-0 px-(--sp-card) pt-(--sp-card) pb-3">
          {selCount > 0 ? (
            <CardHeader
              title={`${selCount} selected`}
              subtitle="Bulk actions apply to every selected message · Esc to clear"
              action={
                <>
                  <Button size="sm" variant="ghost" onClick={clearSelection}>
                    Clear
                  </Button>
                  <Button
                    size="sm"
                    variant="soft"
                    tone="accent"
                    onClick={() => void bulkSaveToNotes()}
                  >
                    Save to Notes
                  </Button>
                  <Button
                    size="sm"
                    variant="soft"
                    tone="danger"
                    onClick={() => void bulkDelete()}
                  >
                    Delete
                  </Button>
                </>
              }
            />
          ) : (
            <CardHeader
              title="Messages"
              subtitle={
                !loaded
                  ? error
                    ? 'Unavailable'
                    : 'Loading…'
                  : query.trim()
                    ? `${visibleItems.length} of ${allItems.length} match`
                    : 'Everything you send the bot lands here'
              }
              action={
                hasItems ? (
                  <div className="w-[300px] max-w-full">
                    <SearchInput
                      variant="surface"
                      value={query}
                      onChange={setQuery}
                      placeholder="Search inbox"
                    />
                  </div>
                ) : undefined
              }
            />
          )}
        </div>
        {error && loaded && (
          <p
            role="alert"
            className="shrink-0 mx-(--sp-card) mb-3 text-meta [color:var(--color-danger-fg)] [background:var(--color-danger-bg)] rounded-[var(--r-card-inner)] px-4 py-2.5"
          >
            {error}
          </p>
        )}
        {!loaded ? (
          error ? (
            <div role="alert" className="flex-1 min-h-0 flex items-center justify-center">
              <EmptyState
                glyph
                icon={<PlaneGlyph size={26} />}
                title="Inbox unavailable"
                description={error}
              />
            </div>
          ) : (
            <div className="flex-1" aria-busy="true" />
          )
        ) : !hasItems ? (
          <div className="flex-1 min-h-0 overflow-y-auto flex items-center justify-center">
            <InboxEmpty connection={connection} />
          </div>
        ) : noMatches ? (
          <div className="flex-1 min-h-0 overflow-y-auto flex items-center justify-center">
            <EmptyState
              glyph
              icon={<SearchIcon size={26} />}
              title="No matches"
              description={`Nothing in the inbox matches “${query}”.`}
            />
          </div>
        ) : visibleItems.length >= INBOX_VIRTUALIZE_THRESHOLD ? (
          <VirtualInboxList
            groups={groups}
            selection={selection}
            busyId={busyId}
            transcribing={transcribing}
            failed={failed}
            onToggleSelect={toggleSelect}
            onAction={runOn}
          />
        ) : (
          <div className="flex-1 min-h-0 overflow-y-auto px-(--sp-card) pb-(--sp-card)">
            {groups.map((group) => (
              <div key={group.label} className="flex flex-col">
                <DaySeparator label={group.label} />
                <ul className="flex flex-col gap-2" aria-label={`Inbox — ${group.label}`}>
                  {group.items.map((item) => (
                    <InboxRow
                      key={item.id}
                      item={item}
                      selected={selection.has(item.id)}
                      busy={busyId === item.id}
                      transcribing={transcribing.has(item.id)}
                      failed={failed.has(item.id)}
                      onToggleSelect={() => toggleSelect(item.id)}
                      onAction={(fn) => runOn(item.id, fn)}
                      onEditTranscript={async (next) => {
                        await api.setInboxTranscript(item.id, next);
                      }}
                    />
                  ))}
                </ul>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

/// Day label between message groups — a centred quiet pill, the way chat
/// apps mark dates, instead of a hairline rule.
const DaySeparator = ({ label }: { label: string }) => (
  <div className="flex justify-center pt-4 pb-3">
    <span className="h-6 px-3 inline-flex items-center rounded-full text-meta font-medium t-tertiary [background:var(--bg-elev)]">
      {label}
    </span>
  </div>
);

const KIND_ORDER: InboxItem['kind'][] = [
  'text',
  'voice',
  'audio',
  'photo',
  'video',
  'video_note',
  'document',
  'sticker',
];

const CONNECTION_COPY: Record<ConnectionStatus['kind'], { label: string; hint: string }> = {
  paired: { label: 'Paired', hint: 'The bot forwards everything you send it.' },
  pairing: { label: 'Pairing', hint: 'Finish pairing in Telegram settings.' },
  token_only: { label: 'Not paired', hint: 'Token saved — pair your chat to receive messages.' },
  no_token: { label: 'Offline', hint: 'Add a bot token in Telegram settings.' },
};

type InboxSummaryProps = {
  items: InboxItem[];
  loaded: boolean;
  connection: ConnectionStatus | null;
};

/// Left column: the inbox at a glance (total in display type, today's
/// count, a per-kind breakdown) and the bot connection card with the
/// shortcut into Settings → Telegram.
const InboxSummary = ({ items, loaded, connection }: InboxSummaryProps) => {
  const today = startOfDay(Math.floor(Date.now() / 1000));
  const todayCount = items.filter((i) => i.received_at >= today).length;
  const counts = new Map<string, number>();
  for (const it of items) counts.set(it.kind, (counts.get(it.kind) ?? 0) + 1);
  const kinds = KIND_ORDER.filter((k) => counts.has(k));
  const conn = connection
    ? CONNECTION_COPY[connection.kind]
    : { label: 'Unknown', hint: 'Connection status could not be read.' };

  return (
    <aside
      aria-label="Inbox summary"
      className="w-[340px] shrink-0 min-h-0 flex flex-col gap-(--sp-gap) overflow-y-auto @max-5xl:order-last @max-5xl:w-full @max-5xl:max-h-[40%] @max-5xl:grid @max-5xl:grid-cols-3 @max-5xl:items-start @max-2xl:grid-cols-1 @max-2xl:max-h-none @max-2xl:overflow-visible"
    >
      <Card rounded="card" padding="lg" heading="Inbox" headerIcon={<PlaneGlyph />}>
        <div className="flex items-end justify-between gap-3">
          <div>
            <div className="t-primary text-display tabular-nums">{loaded ? items.length : '—'}</div>
            <div className="t-tertiary text-body">
              {items.length === 1 ? 'message' : 'messages'}
            </div>
          </div>
          <div className="text-right">
            <div className="t-primary text-heading font-semibold tabular-nums">{todayCount}</div>
            <div className="t-tertiary text-meta">today</div>
          </div>
        </div>
        {kinds.length > 0 && (
          <ul aria-label="Messages by kind" className="mt-5 flex flex-col gap-1.5">
            {kinds.map((k) => (
              <li
                key={k}
                className="h-10 px-3 flex items-center justify-between rounded-[var(--r-card-inner)] [background:var(--bg-elev)]"
              >
                <TelegramKindBadge kind={k} />
                <span className="t-primary text-body font-medium tabular-nums">{counts.get(k)}</span>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card
        rounded="card"
        padding="lg"
        heading="Bot"
        headerAction={
          <IconButton size="lg" title="Telegram settings" onClick={openSettingsTelegram}>
            <GearGlyph />
          </IconButton>
        }
      >
        <div className="flex items-center gap-2.5">
          <span
            aria-hidden
            className={`w-2.5 h-2.5 rounded-full ${
              !connection
                ? '[background:var(--fg-faint)]'
                : isPaired(connection)
                  ? '[background:var(--color-success-fg)]'
                  : '[background:var(--color-warning-fg)]'
            }`}
          />
          <span className="t-primary text-heading font-semibold">{conn.label}</span>
        </div>
        <p className="mt-1.5 t-tertiary text-body">{conn.hint}</p>
      </Card>

      <Card rounded="card" padding="lg" heading="Drop to save" headerIcon={<NoteIcon size={16} />}>
        <p className="t-tertiary text-body">
          Drop a file anywhere on this tab to turn it into a new note with the file attached.
        </p>
      </Card>
    </aside>
  );
};

const PlaneGlyph = ({ size = 16 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M21.5 4.5 2.5 11.5l6 2m13-9-10 14-3-5m13-9-10 7" />
  </svg>
);

const GearGlyph = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <circle cx="12" cy="12" r="3" />
    <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" />
  </svg>
);

/// Below this many visible items we render the plain stacked list —
/// virtualization adds layout overhead that's not worth it for the
/// common "couple-dozen-rows" case. Kicks in for hundreds of items
/// where DOM weight starts to lag scrolling.
const INBOX_VIRTUALIZE_THRESHOLD = 40;

type VirtualEntry =
  | { kind: 'header'; label: string }
  | { kind: 'item'; item: InboxItem };

type VirtualInboxListProps = {
  groups: Group[];
  selection: Set<number>;
  busyId: number | null;
  transcribing: Set<number>;
  failed: Set<number>;
  onToggleSelect: (id: number) => void;
  onAction: (id: number, fn: () => Promise<unknown>) => Promise<void>;
};

/// react-virtual scroller for the inbox. Group labels live in the
/// same virtual list as the rows so they stick at the right position
/// while scrolling without us having to render off-screen items.
/// Estimated heights err on the larger side (180 px) since dynamic
/// measurement corrects the layout on the first paint anyway.
const VirtualInboxList = ({
  groups,
  selection,
  busyId,
  transcribing,
  failed,
  onToggleSelect,
  onAction,
}: VirtualInboxListProps) => {
  const parentRef = useRef<HTMLDivElement | null>(null);
  const entries = useMemo<VirtualEntry[]>(() => {
    const out: VirtualEntry[] = [];
    for (const g of groups) {
      out.push({ kind: 'header', label: g.label });
      for (const it of g.items) out.push({ kind: 'item', item: it });
    }
    return out;
  }, [groups]);

  const virtualizer = useVirtualizer({
    count: entries.length,
    getScrollElement: () => parentRef.current,
    estimateSize: (i) => (entries[i]?.kind === 'header' ? 36 : 180),
    overscan: 6,
    getItemKey: (i) => {
      const e = entries[i];
      return e?.kind === 'header' ? `h:${e.label}` : `i:${(e as { item: InboxItem }).item.id}`;
    },
  });
  const items = virtualizer.getVirtualItems();
  const totalSize = virtualizer.getTotalSize();

  return (
    <div ref={parentRef} className="flex-1 min-h-0 overflow-y-auto px-(--sp-card) pb-(--sp-card)">
      <div style={{ height: totalSize, width: '100%', position: 'relative' }}>
        {items.map((virtualItem) => {
          const entry = entries[virtualItem.index];
          if (!entry) return null;
          return (
            <div
              key={virtualItem.key}
              data-index={virtualItem.index}
              ref={virtualizer.measureElement}
              style={{
                position: 'absolute',
                top: 0,
                left: 0,
                right: 0,
                transform: `translateY(${virtualItem.start}px)`,
              }}
            >
              {entry.kind === 'header' ? (
                <DaySeparator label={entry.label} />
              ) : (
                <div className="pb-2">
                <InboxRow
                  item={entry.item}
                  selected={selection.has(entry.item.id)}
                  busy={busyId === entry.item.id}
                  transcribing={transcribing.has(entry.item.id)}
                  failed={failed.has(entry.item.id)}
                  onToggleSelect={() => onToggleSelect(entry.item.id)}
                  onAction={(fn) => onAction(entry.item.id, fn)}
                  onEditTranscript={async (next) => {
                    await api.setInboxTranscript(entry.item.id, next);
                  }}
                />
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
};

type InboxRowProps = {
  item: InboxItem;
  selected: boolean;
  busy: boolean;
  transcribing: boolean;
  failed: boolean;
  onToggleSelect: () => void;
  onAction: (fn: () => Promise<unknown>) => void;
  onEditTranscript: (next: string) => Promise<void>;
};

const InboxRow = ({
  item,
  selected,
  busy,
  transcribing,
  failed,
  onToggleSelect,
  onAction,
  onEditTranscript,
}: InboxRowProps) => (
  <li
    data-testid={`inbox-item-${item.id}`}
    role="option"
    aria-selected={selected}
    tabIndex={0}
    onClick={(e) => {
      // Clicks on interactive children (RowAction buttons, voice
      // player, transcript editor, links) must not double as a select
      // toggle. Anything inside an explicit control element is ignored.
      const t = e.target as HTMLElement;
      if (t.closest('button, input, textarea, audio, a, [data-no-select]')) return;
      onToggleSelect();
    }}
    onKeyDown={(e) => {
      if (e.key === ' ' || e.key === 'Enter') {
        const t = e.target as HTMLElement;
        if (t.closest('button, input, textarea, audio, a, [data-no-select]')) return;
        e.preventDefault();
        onToggleSelect();
      }
    }}
    className={`w-full max-w-[820px] px-4 py-3 rounded-[var(--r-card-inner)] transition-colors flex flex-col gap-2.5 group cursor-pointer outline-none ring-focus ${
      selected
        ? '[background:var(--accent-soft)] [box-shadow:inset_0_0_0_1px_rgba(var(--stash-accent-rgb),0.45)]'
        : '[background:var(--bg-elev)] hover:[box-shadow:inset_0_0_0_1px_var(--hairline-strong)]'
    }`}
  >
    <div className="flex flex-wrap items-center gap-2 text-meta t-tertiary">
      {/* Hidden checkbox kept purely for assistive tech + form
          semantics — the visible "click anywhere on the row" affordance
          is the li itself. `sr-only` removes it from the layout while
          keeping it in the accessibility tree. */}
      <input
        type="checkbox"
        checked={selected}
        onChange={onToggleSelect}
        className="sr-only"
        aria-label={`Select item ${item.id}`}
      />
      <TelegramKindBadge kind={item.kind} />
      <span className="font-mono tabular-nums">{formatTime(item.received_at)}</span>
      {item.routed_to && <Badge tone="neutral">→ {item.routed_to}</Badge>}
      <div className="ml-auto flex items-center gap-0.5 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
        <RowAction
          label="Save to Notes"
          disabled={busy || item.routed_to === 'notes'}
          onClick={() =>
            onAction(async () => {
              await api.sendInboxToNotes(item.id);
              navigateTo('notes');
            })
          }
          icon={
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M4 4h12l4 4v12a2 2 0 0 1-2 2H4z" />
              <path d="M16 4v4h4" />
              <path d="M8 12h8M8 16h6" />
            </svg>
          }
        />
        {item.kind === 'text' && (
          <RowAction
            label="Route to Clipboard"
            disabled={busy || !!item.routed_to}
            onClick={() => onAction(() => api.markInboxRouted(item.id, 'clipboard'))}
            icon={
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <rect x="8" y="2" width="8" height="4" rx="1" />
                <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" />
              </svg>
            }
          />
        )}
        {item.file_path && (
          <RowAction
            label="Reveal in Finder"
            disabled={busy}
            onClick={() => onAction(() => api.revealInboxFile(item.id))}
            icon={
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <path d="M3 7h6l2 2h10v10a2 2 0 0 1-2 2H3z" />
              </svg>
            }
          />
        )}
        <RowAction
          label="Delete"
          tone="danger"
          disabled={busy}
          onClick={() => onAction(() => api.deleteInboxItem(item.id))}
          icon={
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M6 6v14a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V6" />
            </svg>
          }
        />
      </div>
    </div>
    <InboxBody
      item={item}
      transcribing={transcribing}
      failed={failed}
      onRetryTranscribe={async () => {
        await api.retryTranscribe(item.id);
      }}
      onEditTranscript={onEditTranscript}
    />
  </li>
);

type InboxBodyProps = {
  item: InboxItem;
  transcribing: boolean;
  failed: boolean;
  onRetryTranscribe: () => Promise<void>;
  onEditTranscript: (next: string) => Promise<void>;
};

const InboxBody = ({
  item,
  transcribing,
  failed,
  onRetryTranscribe,
  onEditTranscript,
}: InboxBodyProps) => {
  switch (item.kind) {
    case 'text':
      return <TextItem content={item.text_content ?? ''} />;
    case 'voice':
    case 'audio':
      return item.file_path ? (
        <VoiceItem
          filePath={item.file_path}
          durationSec={item.duration_sec}
          transcript={item.transcript}
          transcribing={transcribing}
          failed={failed}
          onRetry={() => void onRetryTranscribe()}
          onEditTranscript={onEditTranscript}
        />
      ) : (
        <TextItem content={`[${item.kind} file missing]`} />
      );
    case 'photo':
      return item.file_path ? (
        <div className="flex flex-col gap-2">
          <PhotoItem filePath={item.file_path} caption={item.caption} />
          {(item.transcript || transcribing || failed) && (
            <TranscriptArea
              transcript={item.transcript}
              transcribing={transcribing}
              failed={failed}
              onRetry={onRetryTranscribe}
              onEdit={onEditTranscript}
            />
          )}
        </div>
      ) : (
        <TextItem content="[photo file missing]" />
      );
    case 'video':
      return item.file_path ? (
        <div className="flex flex-col gap-2">
          <VideoItem
            filePath={item.file_path}
            caption={item.caption}
            durationSec={item.duration_sec}
          />
          <TranscriptArea
            transcript={item.transcript}
            transcribing={transcribing}
            failed={failed}
            onRetry={onRetryTranscribe}
            onEdit={onEditTranscript}
          />
        </div>
      ) : (
        <TextItem content="[video file missing]" />
      );
    case 'video_note':
      return item.file_path ? (
        <div className="flex flex-col gap-2">
          <VideoNoteItem
            filePath={item.file_path}
            durationSec={item.duration_sec}
          />
          <TranscriptArea
            transcript={item.transcript}
            transcribing={transcribing}
            failed={failed}
            onRetry={onRetryTranscribe}
            onEdit={onEditTranscript}
          />
        </div>
      ) : (
        <TextItem content="[video note file missing]" />
      );
    case 'document':
    case 'sticker': {
      if (!item.file_path) return <TextItem content={`[${item.kind}]`} />;
      const mime = (item.mime_type ?? '').toLowerCase();
      // Documents that ran through OCR (image/* or application/pdf)
      // get a transcript area underneath, same affordance as voice.
      const ocrEligible =
        item.kind === 'document' &&
        (mime.startsWith('image/') || mime === 'application/pdf');
      return (
        <div className="flex flex-col gap-2">
          <DocumentItem
            filePath={item.file_path}
            mimeType={item.mime_type}
            caption={item.caption}
          />
          {ocrEligible && (item.transcript || transcribing || failed) && (
            <TranscriptArea
              transcript={item.transcript}
              transcribing={transcribing}
              failed={failed}
              onRetry={onRetryTranscribe}
              onEdit={onEditTranscript}
            />
          )}
        </div>
      );
    }
    default:
      return <TextItem content={item.text_content ?? `[${item.kind}]`} />;
  }
};

const InboxEmpty = ({ connection }: { connection: ConnectionStatus | null }) => {
  const paired = isPaired(connection);
  return (
    <EmptyState
      glyph
      icon={<PlaneGlyph size={26} />}
      title={paired ? 'Inbox is empty' : 'Connect Telegram first'}
      description={
        paired
          ? 'Send the bot a message, voice note, photo, video, or document and it will land here.'
          : 'Pair a Telegram bot in Settings to start receiving messages in Stash.'
      }
      action={
        paired ? undefined : (
          <Button size="md" variant="solid" tone="accent" onClick={openSettingsTelegram}>
            Open Telegram settings
          </Button>
        )
      }
    />
  );
};

type RowActionProps = {
  label: string;
  icon: React.ReactNode;
  disabled?: boolean;
  tone?: 'default' | 'danger';
  onClick: () => void;
};

const RowAction = ({ label, icon, disabled, tone, onClick }: RowActionProps) => (
  <IconButton title={label} disabled={disabled} tone={tone} onClick={onClick}>
    {icon}
  </IconButton>
);
