import { useState } from 'react';

import { accent } from '../../shared/theme/accent';
import { CardHeader } from '../../shared/ui/Card';
import { ConfirmDialog } from '../../shared/ui/ConfirmDialog';
import { IconButton } from '../../shared/ui/IconButton';
import { EmptyState } from '../../shared/ui/EmptyState';
import { Input } from '../../shared/ui/Input';
import { PlusIcon } from '../../shared/ui/icons';

import type { Session } from './api';

type Props = {
  sessions: Session[];
  activeId: string | null;
  expanded: boolean;
  onSelect: (id: string) => void;
  onCreate: () => void;
  onRename: (id: string, title: string) => Promise<void> | void;
  onDelete: (id: string) => Promise<void> | void;
};

const ChatGlyph = () => (
  <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.4A8 8 0 1 1 21 12z" />
  </svg>
);

const relativeDay = (ms: number): string => {
  const d = new Date(ms);
  const today = new Date();
  const sameDay =
    d.getFullYear() === today.getFullYear() &&
    d.getMonth() === today.getMonth() &&
    d.getDate() === today.getDate();
  if (sameDay) {
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
};

const initials = (title: string): string => {
  const t = title.trim();
  if (!t) return '·';
  const words = t.split(/\s+/).slice(0, 2);
  return words.map((w) => w[0]?.toUpperCase() ?? '').join('') || t[0]!.toUpperCase();
};

export const SessionSidebar = ({
  sessions,
  activeId,
  expanded,
  onSelect,
  onCreate,
  onRename,
  onDelete,
}: Props) => {
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const startRename = (s: Session) => {
    setRenamingId(s.id);
    setRenameValue(s.title);
  };

  const commitRename = async () => {
    if (!renamingId) return;
    const next = renameValue.trim();
    if (next) await onRename(renamingId, next);
    setRenamingId(null);
  };

  // Collapsed = fully hidden. The chevron in the thread card header is the
  // single entry point for toggling visibility.
  if (!expanded) {
    return (
      <ConfirmDialog
        open={deletingId !== null}
        title="Delete chat?"
        description="This removes the conversation and its messages. Cannot be undone."
        confirmLabel="Delete"
        tone="danger"
        onCancel={() => setDeletingId(null)}
        onConfirm={async () => {
          if (deletingId) await onDelete(deletingId);
          setDeletingId(null);
        }}
      />
    );
  }

  return (
    <>
      {/* Floating bento card: conversation list on the page canvas. */}
      <aside
        aria-label="Conversations"
        className="w-[280px] shrink-0 h-full min-h-0 flex flex-col @max-2xl:w-full @max-2xl:h-auto @max-2xl:max-h-[40%] rounded-[var(--r-card)] [background:var(--bg-pane)] p-3"
      >
        <div className="shrink-0 px-2 pt-1 pb-3">
          <CardHeader
            title="Chats"
            subtitle={`${sessions.length} ${sessions.length === 1 ? 'conversation' : 'conversations'}`}
            action={
              <IconButton onClick={onCreate} title="New chat (⌘N)" size="lg">
                <PlusIcon size={16} />
              </IconButton>
            }
          />
        </div>
        {sessions.length === 0 ? (
          <div className="flex-1 min-h-0 flex items-center justify-center">
            <EmptyState
              variant="compact"
              glyph
              icon={<ChatGlyph />}
              title="No chats yet"
              description="Start one with ⌘N."
            />
          </div>
        ) : (
        <ul className="flex-1 min-h-0 overflow-y-auto flex flex-col gap-0.5">
          {sessions.map((s) => {
            const isActive = s.id === activeId;
            const isRenaming = renamingId === s.id;
            return (
              <li key={s.id}>
                <div
                  className={`group flex items-center gap-3 pl-1.5 pr-2 py-1.5 cursor-pointer rounded-[var(--r-card-inner)] transition-colors ${
                    isActive ? '[background:var(--bg-elev)]' : 'hover:[background:var(--bg-hover)]'
                  }`}
                  onClick={() => !isRenaming && onSelect(s.id)}
                >
                  <div
                    className={`w-8 h-8 rounded-full flex items-center justify-center text-meta font-medium shrink-0 ${
                      isActive
                        ? '[background:var(--stash-accent)] [color:var(--accent-fg)]'
                        : '[background:var(--accent-soft)] accent-fg'
                    }`}
                  >
                    {initials(s.title)}
                  </div>
                  <div className="flex-1 min-w-0">
                    {isRenaming ? (
                      <Input
                        autoFocus
                        size="sm"
                        value={renameValue}
                        onChange={(e) => setRenameValue(e.currentTarget.value)}
                        onBlur={commitRename}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') commitRename();
                          else if (e.key === 'Escape') {
                            e.preventDefault();
                            setRenamingId(null);
                          }
                        }}
                        onClick={(e) => e.stopPropagation()}
                        aria-label="Rename chat"
                        className="w-full"
                      />
                    ) : (
                      <>
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="truncate t-primary text-body flex-1 min-w-0">
                            {s.title}
                          </span>
                          {s.kind && (
                            <span
                              className="shrink-0 px-1.5 py-0 rounded-full text-meta tabular-nums"
                              style={{
                                background: accent(0.16),
                                color: accent(1),
                                fontSize: 9,
                                letterSpacing: 0.3,
                                textTransform: 'uppercase',
                              }}
                              title={`From the ${s.kind} tab`}
                            >
                              {s.kind}
                            </span>
                          )}
                        </div>
                        <div className="truncate t-tertiary text-meta">
                          {relativeDay(s.updated_at)}
                        </div>
                      </>
                    )}
                  </div>
                  {!isRenaming && (
                    <div className="opacity-0 group-hover:opacity-100 focus-within:opacity-100 flex items-center gap-0.5 transition-opacity">
                      <IconButton
                        title="Rename"
                        onClick={(e) => {
                          e.stopPropagation();
                          startRename(s);
                        }}
                        tooltipSide="bottom"
                      >
                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                          <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
                          <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
                        </svg>
                      </IconButton>
                      <IconButton
                        title="Delete"
                        tone="danger"
                        onClick={(e) => {
                          e.stopPropagation();
                          setDeletingId(s.id);
                        }}
                        tooltipSide="bottom"
                      >
                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                          <line x1="18" y1="6" x2="6" y2="18" />
                          <line x1="6" y1="6" x2="18" y2="18" />
                        </svg>
                      </IconButton>
                    </div>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
        )}
      </aside>
      <ConfirmDialog
        open={deletingId !== null}
        title="Delete chat?"
        description="This removes the conversation and its messages. Cannot be undone."
        confirmLabel="Delete"
        tone="danger"
        onCancel={() => setDeletingId(null)}
        onConfirm={async () => {
          if (deletingId) await onDelete(deletingId);
          setDeletingId(null);
        }}
      />
    </>
  );
};
