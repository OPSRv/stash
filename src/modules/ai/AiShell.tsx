import { useCallback, useEffect, useRef, useState } from 'react';
import { streamText } from 'ai';
import { listen } from '@tauri-apps/api/event';

import { EmptyState } from '../../shared/ui/EmptyState';
import { IconButton } from '../../shared/ui/IconButton';
import { PageCanvas } from '../../shared/ui/PageCanvas';
import { useToast } from '../../shared/ui/Toast';
import { useVoiceRecorder } from '../../shared/hooks/useVoiceRecorder';

import {
  aiAppendMessage,
  aiCreateSession,
  aiDeleteSession,
  aiListMessages,
  aiListSessions,
  aiRenameSession,
  type Message,
  type Session,
} from './api';
import { ChatComposer } from './ChatComposer';
import { ChatThread } from './ChatThread';
import { buildModel, providerNeedsKey, providerNeedsModel } from './provider';
import { SessionSidebar } from './SessionSidebar';
import { useAiSettings } from './useAiSettings';

const autoTitleFrom = (prompt: string): string => {
  const first = prompt.trim().split('\n')[0] ?? '';
  return first.slice(0, 40) || 'New chat';
};

const SparkGlyph = () => (
  <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z" />
    <path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z" />
  </svg>
);

const modelLabel = (provider: string, model: string): string =>
  `${provider} · ${model || '—'}`;

/// API-chat tab. Embedded web services (Claude/ChatGPT/Gemini/…) moved to
/// their own `web` module — this shell is just sessions + streaming chat.
export const AiShell = () => {
  const settings = useAiSettings();
  const { toast } = useToast();

  const [sessions, setSessions] = useState<Session[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState('');
  const [streamingContent, setStreamingContent] = useState<string | null>(null);
  const [isStreaming, setIsStreaming] = useState(false);
  const [sidebarExpanded, setSidebarExpanded] = useState(true);

  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    let cancelled = false;
    aiListSessions()
      .then((list) => {
        if (cancelled) return;
        setSessions(list);
        if (list.length > 0) setActiveId(list[0].id);
      })
      .catch((e) => {
        if (!cancelled) console.error('load sessions failed', e);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!activeId) {
      setMessages([]);
      return;
    }
    // Guard against rapid session switching: a slow IPC for an old session
    // mustn't overwrite messages we already loaded for the new one.
    let cancelled = false;
    aiListMessages(activeId)
      .then((msgs) => {
        if (!cancelled) setMessages(msgs);
      })
      .catch((e) => {
        if (!cancelled) console.error('load messages failed', e);
      });
    return () => {
      cancelled = true;
    };
  }, [activeId]);

  const createNewSession = useCallback(async (): Promise<Session> => {
    const s = await aiCreateSession();
    setSessions((prev) => [s, ...prev]);
    setActiveId(s.id);
    setMessages([]);
    return s;
  }, []);

  // Cross-module request to open a specific chat session — e.g. the notes
  // sidebar's "Open in AI tab" button sends `stash:ai-open-session` with a
  // session id, and here we activate it.
  useEffect(() => {
    const onOpenSession = (e: Event) => {
      const id = (e as CustomEvent<string>).detail;
      if (typeof id !== 'string' || !id) return;
      setActiveId(id);
    };
    window.addEventListener('stash:ai-open-session', onOpenSession);
    return () => window.removeEventListener('stash:ai-open-session', onOpenSession);
  }, []);

  // Pre-fill the composer from cross-module triggers (e.g. clipboard's magic
  // wand, the notes transcript "Ask AI" button). Payload is either a plain
  // string (reuse current session) or `{ text, newSession }`.
  useEffect(() => {
    const onPrefill = (e: Event) => {
      const raw = (e as CustomEvent<string | { text: string; newSession?: boolean }>).detail;
      const text = typeof raw === 'string' ? raw : raw?.text;
      const newSession = typeof raw === 'object' && raw !== null ? !!raw.newSession : false;
      if (typeof text !== 'string' || !text) return;
      if (newSession) {
        createNewSession()
          .then(() => setInput(text))
          .catch(() => setInput(text));
      } else {
        setInput(text);
      }
    };
    window.addEventListener('stash:ai-prefill', onPrefill);
    return () => window.removeEventListener('stash:ai-prefill', onPrefill);
  }, [createNewSession]);

  const handleStop = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  // Voice input — mic button in the composer transcribes via whisper
  // and appends the text to whatever the user already typed. Joining
  // with a single space (rather than replacing) is the ergonomic
  // choice: if you dictated something, tweaked it manually, then
  // dictated a continuation, nothing is lost.
  const voice = useVoiceRecorder({
    onTranscript: (text) => {
      setInput((prev) => (prev.trim() ? `${prev.trim()} ${text}` : text));
    },
  });

  // Global shortcut `⌘⇧A` fires `voice:activate` — start the mic
  // as soon as the AI shell mounts and receives it. Only acts from
  // idle/error so a second press during recording doesn't restart.
  useEffect(() => {
    const unlisten = listen<boolean>('voice:activate', () => {
      if (voice.phase === 'idle' || voice.phase === 'error') {
        void voice.start();
      }
    });
    return () => {
      unlisten.then((fn) => fn()).catch(() => {});
    };
  }, [voice]);

  const handleSend = useCallback(async () => {
    const prompt = input.trim();
    if (!prompt || isStreaming) return;

    if (providerNeedsModel(settings.aiProvider) && !settings.aiModel.trim()) {
      toast({
        title: 'Set a model in Settings → AI',
        description: 'Model name is required before sending.',
        variant: 'error',
      });
      return;
    }

    const session = activeId
      ? sessions.find((s) => s.id === activeId)
      : undefined;
    const sessionId = session?.id ?? (await createNewSession()).id;
    const priorMessages = session ? messages : [];

    const userMsg = await aiAppendMessage({
      sessionId,
      role: 'user',
      content: prompt,
    });
    setMessages((m) => [...m, userMsg]);
    setInput('');

    if (priorMessages.length === 0) {
      const title = autoTitleFrom(prompt);
      await aiRenameSession(sessionId, title).catch(() => {});
      setSessions((ss) =>
        ss.map((s) => (s.id === sessionId ? { ...s, title } : s)),
      );
    }

    const key = settings.aiApiKeys[settings.aiProvider] ?? '';
    if (!key && providerNeedsKey(settings.aiProvider)) {
      toast({
        title: 'No API key',
        description: 'Save an API key for this provider in Settings → AI.',
        variant: 'error',
      });
      return;
    }

    let model;
    try {
      model = await buildModel(
        {
          provider: settings.aiProvider,
          model: settings.aiModel,
          baseUrl: settings.aiBaseUrl,
        },
        key,
      );
    } catch (e) {
      toast({
        title: 'Model config invalid',
        description: e instanceof Error ? e.message : String(e),
        variant: 'error',
      });
      return;
    }

    const abort = new AbortController();
    abortRef.current = abort;
    setIsStreaming(true);
    setStreamingContent('');

    let acc = '';
    let failed = false;
    try {
      const result = streamText({
        model,
        system: settings.aiSystemPrompt || undefined,
        messages: [...priorMessages, userMsg].map((m) => ({
          role: m.role,
          content: m.content,
        })),
        abortSignal: abort.signal,
      });
      for await (const chunk of result.textStream) {
        acc += chunk;
        setStreamingContent(acc);
      }
    } catch (e) {
      if (!abort.signal.aborted) {
        failed = true;
        toast({
          title: 'Chat failed',
          description: e instanceof Error ? e.message : String(e),
          variant: 'error',
        });
      }
    }

    const stopped = abort.signal.aborted;
    if (acc.length > 0) {
      const persisted = await aiAppendMessage({
        sessionId,
        role: 'assistant',
        content: acc,
        stopped,
      }).catch(() => null);
      if (persisted) setMessages((m) => [...m, persisted]);
    }

    setIsStreaming(false);
    setStreamingContent(null);
    abortRef.current = null;

    if (!failed) {
      setSessions((ss) => {
        const now = Date.now();
        return [...ss]
          .map((s) => (s.id === sessionId ? { ...s, updated_at: now } : s))
          .sort((a, b) => b.updated_at - a.updated_at);
      });
    }
  }, [
    activeId,
    createNewSession,
    input,
    isStreaming,
    messages,
    sessions,
    settings.aiApiKeys,
    settings.aiBaseUrl,
    settings.aiModel,
    settings.aiProvider,
    settings.aiSystemPrompt,
    toast,
  ]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey && (e.key === 'n' || e.key === 'N')) {
        e.preventDefault();
        createNewSession().catch(() => {});
        return;
      }
      if (e.key === 'Escape' && isStreaming) {
        e.preventDefault();
        handleStop();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [createNewSession, handleStop, isStreaming]);

  const handleRename = async (id: string, title: string) => {
    try {
      await aiRenameSession(id, title);
      setSessions((ss) => ss.map((s) => (s.id === id ? { ...s, title } : s)));
    } catch (e) {
      toast({ title: 'Rename failed', description: String(e), variant: 'error' });
    }
  };

  const handleDelete = async (id: string) => {
    try {
      await aiDeleteSession(id);
      setSessions((ss) => ss.filter((s) => s.id !== id));
      if (activeId === id) {
        setActiveId(null);
        setMessages([]);
      }
    } catch (e) {
      toast({ title: 'Delete failed', description: String(e), variant: 'error' });
    }
  };

  const notConfigured = providerNeedsModel(settings.aiProvider) && !settings.aiModel.trim();

  const emptyHero = (
    <div className="flex-1 flex items-center justify-center">
      <EmptyState
        glyph
        icon={<SparkGlyph />}
        title="Ask anything"
        description={`Chat is streamed from ${settings.aiProvider}. Enter to send, Shift+Enter for a new line.`}
        kbdHint={{ label: 'New chat', kbd: '⌘N' }}
      />
    </div>
  );
  const configPrompt = (
    <div className="flex-1 flex items-center justify-center">
      <EmptyState
        glyph
        icon={<SparkGlyph />}
        title="AI is not configured"
        description={
          <>
            Open <b>Settings → AI</b> to pick a model, save an API key, and (optionally) add a
            default system prompt.
          </>
        }
      />
    </div>
  );

  const activeSession = sessions.find((s) => s.id === activeId) ?? null;
  const model = modelLabel(settings.aiProvider, settings.aiModel);

  return (
    // Compact: the session list stacks above the thread as a short strip
    // (toggled by the same chevron) so the composer stays on screen.
    <PageCanvas scroll={false} stackScroll={false}>
      <div className="flex-1 min-h-0 flex gap-(--sp-gap) @max-2xl:flex-col">
        <SessionSidebar
          sessions={sessions}
          activeId={activeId}
          expanded={sidebarExpanded}
          onSelect={setActiveId}
          onCreate={() => {
            createNewSession().catch(() => {});
          }}
          onRename={handleRename}
          onDelete={handleDelete}
        />
        {/* Thread card: header (sidebar toggle, chat title, model pill),
            the scrolling log, and the pill composer at the bottom. */}
        <section
          aria-label="Chat"
          className="flex-1 min-w-0 min-h-0 flex flex-col gap-3 rounded-[var(--r-card)] [background:var(--bg-pane)] p-(--sp-card)"
        >
          <div className="shrink-0 flex items-center gap-3 min-h-9">
            <IconButton
              onClick={() => setSidebarExpanded((v) => !v)}
              title={sidebarExpanded ? 'Collapse sidebar' : 'Expand sidebar'}
              tooltipSide="bottom"
              size="lg"
            >
              <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" className="@max-2xl:rotate-90">
                <path
                  d={sidebarExpanded ? 'M9 3 L5 7 L9 11' : 'M5 3 L9 7 L5 11'}
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </IconButton>
            <div className="min-w-0 flex-1">
              <div className="t-primary text-title font-medium truncate">
                {activeSession?.title ?? 'New chat'}
              </div>
              {isStreaming ? (
                <div className="t-tertiary text-meta" aria-live="polite">
                  streaming…
                </div>
              ) : (
                <div className="t-tertiary text-meta truncate">
                  {messages.length > 0
                    ? `${messages.length} ${messages.length === 1 ? 'message' : 'messages'}`
                    : 'No messages yet'}
                </div>
              )}
            </div>
            <span
              title={model}
              className="shrink min-w-0 max-w-[360px] @max-2xl:max-w-[45%] h-9 px-4 rounded-full inline-flex items-center gap-2 [background:var(--bg-elev)] t-secondary text-meta"
            >
              <span aria-hidden className="shrink-0 w-2 h-2 rounded-full [background:var(--stash-accent)]" />
              <span className="truncate">{model}</span>
            </span>
          </div>
          {notConfigured ? (
            configPrompt
          ) : (
            <ChatThread
              messages={messages}
              streamingContent={streamingContent}
              emptyHero={emptyHero}
            />
          )}
          <ChatComposer
            value={input}
            onChange={setInput}
            onSend={() => {
              handleSend().catch(() => {});
            }}
            onStop={handleStop}
            isStreaming={isStreaming}
            disabled={notConfigured}
            placeholder={notConfigured ? 'Configure AI in Settings first.' : undefined}
            voicePhase={voice.phase}
            voiceError={voice.error}
            onVoiceToggle={voice.toggle}
          />
        </section>
      </div>
    </PageCanvas>
  );
};
