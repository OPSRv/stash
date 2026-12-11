import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '../../shared/ui/Button';
import { Card } from '../../shared/ui/Card';
import { ConfirmDialog } from '../../shared/ui/ConfirmDialog';
import { EmptyState } from '../../shared/ui/EmptyState';
import { IconButton } from '../../shared/ui/IconButton';
import { Input } from '../../shared/ui/Input';
import { CardGrid, PageCanvas } from '../../shared/ui/PageCanvas';
import { SegmentedControl } from '../../shared/ui/SegmentedControl';
import { Toggle } from '../../shared/ui/Toggle';
import { useToast } from '../../shared/ui/Toast';
import {
  NextIcon,
  PauseIcon,
  PlayIcon,
  PrevIcon,
  StopCircleIcon,
  TrashIcon,
} from '../../shared/ui/icons';
import {
  deletePreset,
  editBlocks,
  getTelegramNotifyEnabled,
  getTelegramPaired,
  listPresets,
  pauseSession,
  resumeSession,
  savePreset,
  setTelegramNotifyEnabled,
  skipTo,
  startSession,
  stopSession,
  type Block,
  type BlockChangedEvent,
  type Posture,
  type Preset,
  type PresetKind,
} from './api';
import { formatMmSs, transitionText } from './constants';
import { PostureBadge } from './PostureBadge';
import { Timeline } from './Timeline';
import { usePomodoroEngine } from './hooks/usePomodoroEngine';
import './pomodoro.css';

const PALETTE: { posture: Posture; label: string; emoji: string; duration_sec: number }[] = [
  { posture: 'sit', label: 'Sit · 25m', emoji: '💺', duration_sec: 25 * 60 },
  { posture: 'stand', label: 'Stand · 25m', emoji: '🧍', duration_sec: 25 * 60 },
  { posture: 'walk', label: 'Walk · 10m', emoji: '🚶', duration_sec: 10 * 60 },
];

let nextSeq = 0;
const makeId = () => `b_${Date.now().toString(36)}_${(nextSeq++).toString(36)}`;

const newBlock = (posture: Posture, duration_sec: number, name?: string): Block => ({
  id: makeId(),
  name: name ?? { sit: 'Focus', stand: 'Stand', walk: 'Walk' }[posture],
  duration_sec,
  posture,
  mid_nudge_sec: null,
});

const DEFAULT_DRAFT: Block[] = [
  newBlock('sit', 25 * 60, 'Focus'),
  newBlock('stand', 15 * 60, 'Stand-up'),
  newBlock('walk', 10 * 60, 'Walk'),
];

const KIND_OPTIONS: { value: PresetKind; label: string }[] = [
  { value: 'session', label: 'Session' },
  { value: 'daily', label: 'Daily' },
];

type Banner = { from: Posture; to: Posture; block: string };

export const PomodoroShell = () => {
  const [blocks, setBlocks] = useState<Block[]>(DEFAULT_DRAFT);
  const [name, setName] = useState('');
  const [kind, setKind] = useState<PresetKind>('session');
  const [loadedPresetId, setLoadedPresetId] = useState<number | null>(null);
  const [presets, setPresets] = useState<Preset[]>([]);
  const [confirmStop, setConfirmStop] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<Preset | null>(null);
  const [banner, setBanner] = useState<Banner | null>(null);
  const bannerTimer = useRef<number | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [tgNotify, setTgNotify] = useState<boolean | null>(null);
  const [tgPaired, setTgPaired] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [enabled, paired] = await Promise.all([
          getTelegramNotifyEnabled(),
          getTelegramPaired(),
        ]);
        if (!cancelled) {
          setTgNotify(enabled);
          setTgPaired(paired);
        }
      } catch {
        if (!cancelled) setTgNotify(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const toggleTgNotify = async (next: boolean) => {
    setTgNotify(next);
    try {
      await setTelegramNotifyEnabled(next);
    } catch {
      setTgNotify(!next);
    }
  };

  const { toast } = useToast();

  const onTransition = useCallback((ev: BlockChangedEvent) => {
    setBanner({ from: ev.from_posture, to: ev.to_posture, block: ev.block_name });
    if (bannerTimer.current) window.clearTimeout(bannerTimer.current);
    bannerTimer.current = window.setTimeout(() => setBanner(null), 5000);
  }, []);

  const onNudge = useCallback(
    (ev: { text: string; block_name: string }) => {
      toast({
        title: ev.text,
        description: ev.block_name,
        variant: 'default',
        durationMs: 4000,
      });
    },
    [toast],
  );

  const { snapshot } = usePomodoroEngine({ onTransition, onNudge });
  const isRunning = snapshot.status === 'running';
  const isPaused = snapshot.status === 'paused';
  const isActive = isRunning || isPaused;

  // While a session is running, show session blocks + position; editing is disabled.
  const shownBlocks = isActive ? snapshot.blocks : blocks;
  const current = isActive ? snapshot.blocks[snapshot.current_idx] : null;
  const totalMs = current ? current.duration_sec * 1000 : 0;
  const blockProgress =
    totalMs > 0 ? Math.max(0, Math.min(1, 1 - snapshot.remaining_ms / totalMs)) : 0;

  const totalSec = shownBlocks.reduce((s, b) => s + b.duration_sec, 0);
  const totalMin = Math.round(totalSec / 60);

  const reloadPresets = useCallback(() => {
    listPresets()
      .then(setPresets)
      .catch(() => setPresets([]));
  }, []);

  useEffect(() => {
    reloadPresets();
  }, [reloadPresets]);

  useEffect(() => {
    return () => {
      if (bannerTimer.current) window.clearTimeout(bannerTimer.current);
    };
  }, []);

  // --- Editor actions -----------------------------------------------------
  const applyPalette = (posture: Posture, duration_sec: number) => {
    setBlocks((prev) => [...prev, newBlock(posture, duration_sec)]);
    setLoadedPresetId(null);
  };

  const handleBlocksChange = (next: Block[]) => {
    if (isActive) {
      // During a session, blocks are not editable from the timeline — only jumps.
      return;
    }
    setBlocks(next);
    setLoadedPresetId(null);
  };

  const handleDelete = (id: string) => {
    if (isActive) return;
    setBlocks((prev) => (prev.length <= 1 ? prev : prev.filter((b) => b.id !== id)));
    setLoadedPresetId(null);
  };

  const handleLoadPreset = (p: Preset) => {
    if (isActive) return;
    setBlocks(p.blocks.map((b) => ({ ...b })));
    setName(p.name);
    setKind(p.kind);
    setLoadedPresetId(p.id);
  };

  const handleSave = async () => {
    const trimmed = name.trim();
    if (!trimmed || blocks.length === 0) return;
    try {
      const saved = await savePreset(trimmed, kind, blocks);
      toast({ title: 'Preset saved', variant: 'success' });
      setLoadedPresetId(saved.id);
      reloadPresets();
    } catch (e) {
      toast({ title: 'Save failed', description: String(e), variant: 'error' });
    }
  };

  const handleDeletePreset = async () => {
    if (!confirmDelete) return;
    try {
      await deletePreset(confirmDelete.id);
      if (loadedPresetId === confirmDelete.id) setLoadedPresetId(null);
      reloadPresets();
    } finally {
      setConfirmDelete(null);
    }
  };

  // --- Transport ----------------------------------------------------------
  const handleStart = async () => {
    if (isActive) return;
    if (blocks.length === 0) return;
    try {
      await startSession(blocks, loadedPresetId);
    } catch (e) {
      toast({ title: 'Start failed', description: String(e), variant: 'error' });
    }
  };

  const handlePauseResume = async () => {
    try {
      if (isRunning) await pauseSession();
      else if (isPaused) await resumeSession();
    } catch {
      /* swallow */
    }
  };

  const handleJumpTo = async (idx: number) => {
    if (!isActive) return;
    try {
      await skipTo(idx);
    } catch {
      /* swallow */
    }
  };

  const handleStop = async () => {
    try {
      await stopSession();
    } catch {
      /* swallow */
    }
    setConfirmStop(false);
  };

  // When the session ends, leave the draft as-is; just discard the session snapshot.
  useEffect(() => {
    if (!isActive && snapshot.blocks.length > 0 && snapshot.status === 'idle') {
      // nothing to do — draft is preserved, session snapshot is already cleared by engine
    }
  }, [isActive, snapshot.status, snapshot.blocks.length]);

  // Hotkeys: Space = play/pause, ⌘← / ⌘→ = skip, Esc = dismiss banner.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (rootRef.current?.closest('[hidden]')) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      if (e.code === 'Space') {
        e.preventDefault();
        if (isActive) handlePauseResume();
        else handleStart();
      } else if (e.metaKey && e.key === 'ArrowRight' && isActive) {
        e.preventDefault();
        handleJumpTo(Math.min(snapshot.blocks.length - 1, snapshot.current_idx + 1));
      } else if (e.metaKey && e.key === 'ArrowLeft' && isActive) {
        e.preventDefault();
        handleJumpTo(Math.max(0, snapshot.current_idx - 1));
      } else if (e.key === 'Escape' && banner) {
        e.preventDefault();
        setBanner(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isActive, isRunning, isPaused, snapshot.current_idx, snapshot.blocks.length, banner]);

  const elapsedSec = useMemo(() => {
    if (!isActive) return 0;
    const past = snapshot.blocks
      .slice(0, snapshot.current_idx)
      .reduce((s, b) => s + b.duration_sec, 0);
    const currentElapsed = current
      ? current.duration_sec - Math.floor(snapshot.remaining_ms / 1000)
      : 0;
    return past + Math.max(0, currentElapsed);
  }, [isActive, snapshot, current]);

  const canGoBack = isActive && snapshot.current_idx > 0;
  const canGoForward = isActive && snapshot.current_idx < snapshot.blocks.length - 1;

  // Renaming blocks mid-session via double-click is ignored:
  // Timeline does not forward onChange while playing.

  const handleRenameInSession = async (next: Block[]) => {
    if (!isActive) return;
    try {
      await editBlocks(next);
    } catch {
      /* swallow */
    }
  };
  void handleRenameInSession; // reserved (editing disabled in playing mode)

  const posturePresetMinutes = (p: Preset) =>
    Math.round(p.blocks.reduce((s, b) => s + b.duration_sec, 0) / 60);

  return (
    <div ref={rootRef} className="pom-root h-full min-h-0">
      <PageCanvas>
        {/* --- Row 1: hero timer + plan/presets --- */}
        <CardGrid fill style={{ gridTemplateColumns: '1.55fr 1fr' }}>
          <Card
            rounded="card"
            padding="lg"
            className="pom-hero flex flex-col"
            headerIcon={<Glyph d={CLOCK_GLYPH} />}
            heading={isActive && current ? current.name : 'Ready'}
            subheading={
              isActive && current
                ? `Block ${snapshot.current_idx + 1} of ${snapshot.blocks.length}${isPaused ? ' · paused' : ''}`
                : 'Press Space or Start to begin'
            }
            headerAction={isActive && current ? <PostureBadge posture={current.posture} size="md" /> : undefined}
          >
            {/* Transition hint lives inside the hero instead of a full-bleed strip. */}
            {banner && (
              <div className="pom-banner" role="status">
                <span aria-hidden className="text-title">
                  {POSTURE_EMOJI[banner.to]}
                </span>
                <span className="t-primary text-body font-medium flex-1 min-w-0 truncate">
                  {transitionText(banner.from, banner.to)}
                </span>
                <span className="t-tertiary text-meta shrink-0">→ {banner.block}</span>
                <Button size="xs" variant="soft" tone="accent" onClick={() => setBanner(null)}>
                  Got it
                </Button>
              </div>
            )}
            <div className="flex-1 flex flex-col items-center justify-center gap-5 py-2">
              {isActive && current ? (
                <div
                  className={`pom-clock-digits ${isPaused ? 'pom-clock-paused' : ''}`}
                  aria-live="polite"
                  aria-label={`${formatMmSs(snapshot.remaining_ms)} remaining`}
                >
                  {formatMmSs(snapshot.remaining_ms)}
                </div>
              ) : (
                <div className="pom-clock-digits" aria-label="Total duration">
                  {totalMin}
                  <span className="pom-clock-unit">m</span>
                </div>
              )}
              {isActive && current ? (
                <div className="flex items-center gap-2">
                  <IconButton
                    size="lg"
                    onClick={() => handleJumpTo(snapshot.current_idx - 1)}
                    disabled={!canGoBack}
                    title="Previous block"
                    tooltipSide="bottom"
                  >
                    <PrevIcon size={14} />
                  </IconButton>
                  <Button
                    size="lg"
                    variant={isRunning ? 'soft' : 'solid'}
                    tone="accent"
                    onClick={handlePauseResume}
                    data-running={isRunning}
                    aria-label={isRunning ? 'Pause' : 'Resume'}
                    className="min-w-[132px] justify-center"
                    leadingIcon={isRunning ? <PauseIcon size={13} /> : <PlayIcon size={13} />}
                  >
                    {isRunning ? 'Pause' : 'Resume'}
                  </Button>
                  <IconButton
                    size="lg"
                    onClick={() => handleJumpTo(snapshot.current_idx + 1)}
                    disabled={!canGoForward}
                    title="Next block"
                    tooltipSide="bottom"
                  >
                    <NextIcon size={14} />
                  </IconButton>
                  <IconButton
                    size="lg"
                    onClick={() => setConfirmStop(true)}
                    title="Stop session"
                    tone="danger"
                    tooltipSide="bottom"
                  >
                    <StopCircleIcon size={14} />
                  </IconButton>
                </div>
              ) : (
                <Button
                  size="lg"
                  variant="solid"
                  tone="accent"
                  onClick={handleStart}
                  disabled={blocks.length === 0}
                  className="min-w-[132px] justify-center"
                  data-testid="pom-start"
                  leadingIcon={<PlayIcon size={13} />}
                >
                  Start
                </Button>
              )}
            </div>
            <div className="flex items-center justify-between gap-3 t-tertiary text-meta tabular-nums">
              <span>
                {isActive
                  ? `${Math.floor(elapsedSec / 60)}m of ${totalMin}m elapsed`
                  : `${totalMin}m planned`}
              </span>
              <span>
                {shownBlocks.length} {shownBlocks.length === 1 ? 'block' : 'blocks'}
              </span>
            </div>
          </Card>

          <div className="flex flex-col gap-(--sp-gap) min-w-0">
            <Card
              rounded="card"
              padding="lg"
              className="flex-1 min-h-0 flex flex-col"
              headerIcon={<Glyph d={PRESET_GLYPH} />}
              heading="Presets"
              subheading={
                presets.length === 0
                  ? 'Save the current plan to reuse it'
                  : `${presets.length} saved`
              }
              headerAction={
                <Button
                  size="sm"
                  variant="soft"
                  tone="accent"
                  onClick={handleSave}
                  disabled={!name.trim() || blocks.length === 0 || isActive}
                  data-testid="pom-save-preset"
                >
                  {loadedPresetId != null ? 'Update' : 'Save'}
                </Button>
              }
            >
              <div className="flex items-center gap-2">
                <Input
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={kind === 'session' ? 'Session name…' : 'Daily plan name…'}
                  className="flex-1 min-w-0"
                  disabled={isActive}
                  aria-label="Preset name"
                  size="sm"
                />
                <SegmentedControl<PresetKind>
                  size="sm"
                  value={kind}
                  onChange={setKind}
                  options={KIND_OPTIONS}
                  ariaLabel="Preset kind"
                />
              </div>
              <div className="mt-3 flex-1 min-h-[96px] overflow-y-auto -mx-2">
                {presets.length === 0 ? (
                  <EmptyState
                    variant="compact"
                    glyph
                    icon={<Glyph d={PRESET_GLYPH} size={26} />}
                    title="No presets yet"
                    description="Name the plan above and hit Save to reuse it later."
                    className="h-full"
                  />
                ) : (
                  <ul className="flex flex-col gap-0.5">
                    {presets.map((p) => (
                      <li key={p.id} className="group relative flex items-center gap-1">
                        <Button
                          variant="ghost"
                          onClick={() => handleLoadPreset(p)}
                          disabled={isActive}
                          data-active={loadedPresetId === p.id}
                          className="pom-preset-row flex-1 min-w-0"
                          data-testid={`pom-preset-${p.id}`}
                          aria-label={`Load preset ${p.name} · ${p.kind} · ${p.blocks.length} blocks`}
                        >
                          <span className="t-primary text-body font-medium truncate flex-1 min-w-0 text-left">
                            {p.name}
                          </span>
                          <span className="t-tertiary text-meta capitalize shrink-0">{p.kind}</span>
                          <span className="t-secondary text-meta tabular-nums shrink-0 w-10 text-right">
                            {posturePresetMinutes(p)}m
                          </span>
                        </Button>
                        <div className="shrink-0 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
                          <IconButton
                            onClick={() => setConfirmDelete(p)}
                            disabled={isActive}
                            title={`Delete preset ${p.name}`}
                            tone="danger"
                            tooltipSide="left"
                          >
                            <TrashIcon size={12} />
                          </IconButton>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </Card>

            {tgNotify !== null && (
              <div data-testid="pom-tg-notify-row" className="shrink-0">
                <Card
                  rounded="card"
                  padding="lg"
                  headerIcon={<Glyph d={SEND_GLYPH} />}
                  heading="Telegram alerts"
                  subheading={
                    tgPaired ? 'On block change and session done' : 'Pair a chat in the Telegram tab first'
                  }
                  headerAction={
                    <div
                      style={{ opacity: tgPaired ? 1 : 0.4, pointerEvents: tgPaired ? 'auto' : 'none' }}
                    >
                      <Toggle
                        checked={tgNotify}
                        onChange={toggleTgNotify}
                        label="Send pomodoro events to Telegram"
                      />
                    </div>
                  }
                />
              </div>
            )}
          </div>
        </CardGrid>

        {/* --- Row 2: timeline, full width --- */}
        <Card
          rounded="card"
          padding="lg"
          className="shrink-0"
          headerIcon={<Glyph d={TIMELINE_GLYPH} />}
          heading="Timeline"
          subheading={
            isActive
              ? 'Click a block to jump to it'
              : 'Drag to reorder · drag the edge to resize · double-click to rename · right-click for more'
          }
          headerAction={
            !isActive ? (
              <>
                {PALETTE.map((p) => (
                  <Button
                    key={p.posture}
                    size="sm"
                    onClick={() => applyPalette(p.posture, p.duration_sec)}
                    data-posture={p.posture}
                    className="pom-palette-btn"
                    data-testid={`pom-palette-${p.posture}`}
                    leadingIcon={<span aria-hidden>{p.emoji}</span>}
                  >
                    + {p.label}
                  </Button>
                ))}
                <IconButton
                  size="lg"
                  onClick={() => {
                    setBlocks([]);
                    setLoadedPresetId(null);
                  }}
                  disabled={blocks.length === 0}
                  title="Clear all blocks"
                  tone="danger"
                  tooltipSide="top"
                  data-testid="pom-clear-blocks"
                >
                  <TrashIcon size={14} />
                </IconButton>
              </>
            ) : undefined
          }
        >
          {shownBlocks.length === 0 ? (
            <EmptyState
              variant="compact"
              glyph
              icon={<Glyph d={TIMELINE_GLYPH} size={26} />}
              title="No blocks yet"
              description="Add a Sit, Stand or Walk block above to build a session."
            />
          ) : (
            <Timeline
              blocks={shownBlocks}
              mode={isActive ? 'playing' : 'edit'}
              onChange={handleBlocksChange}
              onDelete={handleDelete}
              currentIdx={isActive ? snapshot.current_idx : undefined}
              progress={isActive ? blockProgress : undefined}
              onJumpTo={handleJumpTo}
            />
          )}
        </Card>
      </PageCanvas>

      <ConfirmDialog
        open={confirmStop}
        title="Stop this session?"
        description="Progress so far is saved to history."
        confirmLabel="Stop"
        tone="danger"
        onConfirm={handleStop}
        onCancel={() => setConfirmStop(false)}
      />
      <ConfirmDialog
        open={confirmDelete !== null}
        title={`Delete "${confirmDelete?.name ?? ''}"?`}
        description="The preset will be removed. Sessions you already ran keep their own copy."
        confirmLabel="Delete"
        tone="danger"
        onConfirm={handleDeletePreset}
        onCancel={() => setConfirmDelete(null)}
      />
    </div>
  );
};

const POSTURE_EMOJI: Record<Posture, string> = { sit: '💺', stand: '🧍', walk: '🚶' };

const CLOCK_GLYPH = 'M12 7v5l3 2M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z';
const PRESET_GLYPH = 'M6 4h12v17l-6-4-6 4z';
const SEND_GLYPH = 'M21 3 3 10.5l7 2.5 2.5 7z';
const TIMELINE_GLYPH = 'M3 12h18M7 8v8M12 6v12M17 9v6';

const Glyph = ({ d, size = 18 }: { d: string; size?: number }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden
  >
    <path d={d} />
  </svg>
);
