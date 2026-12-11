import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { emit, listen } from '@tauri-apps/api/event';
import { CloseIcon, PauseIcon, PlayIcon } from '../../shared/ui/icons';
import { IconButton } from '../../shared/ui/IconButton';
import { Button } from '../../shared/ui/Button';
import { Card, CardHeader } from '../../shared/ui/Card';
import './metronome.css';
import { metronomeGetState, metronomeSaveState } from './api';
import { BPM_MAX, BPM_MIN, DEFAULT_STATE, SOUND_PRESETS, TIME_SIGNATURES, type MetronomeState, type Preset, type SoundId, type TrainerConfig } from './metronome.constants';

/** Mirrors `MetronomeRemote` in `module_cmds.rs`. Fields are pre-resolved on
 *  the Rust side (relative BPM, presets, trainer merge) and already persisted
 *  to disk, so the listener only copies them into live state. */
type MetronomeRemote = {
  action?: 'start' | 'stop' | 'toggle' | 'status' | null;
  bpm?: number | null;
  numerator?: number | null;
  denominator?: number | null;
  subdivision?: number | null;
  sound?: string | null;
  click_volume?: number | null;
  accent_volume?: number | null;
  beat_accents?: boolean[] | null;
  trainer?: TrainerConfig | null;
  presets?: Preset[] | null;
  /** Echoed back on `metronome:remote:ack`; re-emits reuse the same id. */
  ack_id?: number | null;
};

const clampUnit = (v: number) => Math.max(0, Math.min(1, v));
import { RangeSlider } from '../../shared/ui/RangeSlider';
import { BpmDial } from './components/BpmDial';
import { BeatStrip } from './components/BeatStrip';
import { Controls, SubdivisionPicker } from './components/Controls';
import { ExtrasRow } from './components/ExtrasRow';
import { SetupRow } from './components/SetupRow';
import { useMetronomeEngine } from './hooks/useMetronomeEngine';
import { useTapTempo } from '../../shared/hooks/useTapTempo';
import { useTrainer } from './hooks/useTrainer';

const clampBpm = (v: number) => Math.max(BPM_MIN, Math.min(BPM_MAX, Math.round(v)));

const reshapeAccents = (current: boolean[], n: number): boolean[] => {
  const next: boolean[] = [];
  for (let i = 0; i < n; i++) next.push(current[i] ?? i === 0);
  return next;
};

type MetronomeShellProps = {
  /** When true the shell is hosted inside another tab (Studio).
   *  The card fills its slot and manages its own overflow (the setup bay
   *  slides over the face), so the host needs no scroll wrapper; the global
   *  keyboard shortcuts are skipped — the host owns the keyboard. */
  embedded?: boolean;
};

export const MetronomeShell = ({ embedded = false }: MetronomeShellProps) => {
  const [state, setState] = useState<MetronomeState>(DEFAULT_STATE);
  const [pulseSeq, setPulseSeq] = useState(0);
  const [pulseAccent, setPulseAccent] = useState(false);
  const [activeBeat, setActiveBeat] = useState(-1);
  const [setupOpen, setSetupOpen] = useState(false);
  const saveTimerRef = useRef<number | null>(null);
  const loadedRef = useRef(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const heroRef = useRef<HTMLDivElement | null>(null);
  const [dialSize, setDialSize] = useState(180);

  const engine = useMetronomeEngine(state);

  // The tempo dial is the hero — size it to the largest circle that fits its
  // cell (measured before paint, so no resize flash), capped so it never
  // crowds the transport column and floored so it stays legible.
  useLayoutEffect(() => {
    const el = heroRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const r = entries[0].contentRect;
      const fit = Math.min(r.width, r.height);
      setDialSize(Math.min(232, Math.max(120, Math.round(fit))));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Hydrate from disk on first mount.
  useEffect(() => {
    metronomeGetState()
      .then((s) => {
        setState({
          ...DEFAULT_STATE,
          ...s,
          beat_accents: reshapeAccents(s.beat_accents ?? [], s.numerator ?? DEFAULT_STATE.numerator),
        });
      })
      .catch(() => {})
      .finally(() => {
        loadedRef.current = true;
      });
  }, []);

  // Debounced save on every state change.
  useEffect(() => {
    if (!loadedRef.current) return;
    if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(() => {
      metronomeSaveState(state).catch(() => {});
    }, 200);
    return () => {
      if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
    };
  }, [state]);

  // Beat dot animation hook.
  useEffect(() => {
    return engine.onBeat((beatDot, accent) => {
      setActiveBeat(beatDot);
      setPulseAccent(accent);
      setPulseSeq((s) => s + 1);
    });
  }, [engine]);

  // Reset active dot whenever play stops.
  useEffect(() => {
    if (!engine.isPlaying) setActiveBeat(-1);
  }, [engine.isPlaying]);

  // Passive transport broadcast for Rust-side consumers (OLED status
  // display). Fires on change only; the cleanup reports "stopped" so an
  // unmount never leaves a stale "playing" behind.
  useEffect(() => {
    const send = (playing: boolean) => {
      try {
        void emit('metronome:status', {
          playing,
          bpm: state.bpm,
          numerator: state.numerator,
          denominator: state.denominator,
        }).catch(() => {});
      } catch {
        // Event bridge unavailable (tests / plain Vite).
      }
    };
    send(engine.isPlaying);
    return () => send(false);
  }, [engine.isPlaying, state.bpm, state.numerator, state.denominator]);

  const patch = useCallback((p: Partial<MetronomeState>) => {
    setState((prev) => {
      let next = { ...prev, ...p };
      // An explicit accent pattern (preset / remote) wins over the reshape.
      if (p.numerator !== undefined && p.numerator !== prev.numerator && p.beat_accents === undefined) {
        next.beat_accents = reshapeAccents(prev.beat_accents, p.numerator);
      }
      return next;
    });
  }, []);

  const setBpm = useCallback((bpm: number) => patch({ bpm: clampBpm(bpm) }), [patch]);
  const tap = useTapTempo(setBpm, BPM_MIN, BPM_MAX);

  useTrainer({ engine, bpm: state.bpm, config: state.trainer, onBpmChange: setBpm });

  const toggleAccent = useCallback((idx: number) => {
    setState((prev) => {
      const next = [...prev.beat_accents];
      next[idx] = !next[idx];
      return { ...prev, beat_accents: next };
    });
  }, []);

  // Remote control from the assistant / CLI. Agent surface (CLAUDE.md) —
  // any new user-facing metronome knob MUST be reachable from here so the
  // assistant can drive it; keep this listener's switch in sync with
  // `resolve_metronome` on the Rust side. The listener is bound once (engine
  // read through a ref) so there's no unsubscribe gap on re-render, and every
  // payload is acked so Rust can stop re-emitting.
  const engineRef = useRef(engine);
  useLayoutEffect(() => {
    engineRef.current = engine;
  });
  const lastAckRef = useRef<number | null>(null);
  useEffect(() => {
    const unlisten = listen<MetronomeRemote>('metronome:remote', (e) => {
      const p = e.payload ?? {};
      const eng = engineRef.current;
      const ackId = typeof p.ack_id === 'number' ? p.ack_id : null;
      const duplicate = ackId !== null && ackId === lastAckRef.current;
      let playing = eng.isPlaying;
      if (!duplicate) {
        lastAckRef.current = ackId;
        const patchFields: Partial<MetronomeState> = {};
        if (typeof p.bpm === 'number') patchFields.bpm = clampBpm(p.bpm);
        if (typeof p.numerator === 'number') patchFields.numerator = p.numerator;
        if (typeof p.denominator === 'number' && (p.denominator === 2 || p.denominator === 4 || p.denominator === 8)) {
          patchFields.denominator = p.denominator;
        }
        if (typeof p.subdivision === 'number' && p.subdivision >= 1 && p.subdivision <= 4) {
          patchFields.subdivision = p.subdivision as 1 | 2 | 3 | 4;
        }
        if (typeof p.sound === 'string' && SOUND_PRESETS.some((s) => s.id === p.sound)) {
          patchFields.sound = p.sound as SoundId;
        }
        if (typeof p.click_volume === 'number') patchFields.click_volume = clampUnit(p.click_volume);
        if (typeof p.accent_volume === 'number') patchFields.accent_volume = clampUnit(p.accent_volume);
        if (Array.isArray(p.beat_accents)) patchFields.beat_accents = [...p.beat_accents];
        if (p.trainer && typeof p.trainer === 'object') patchFields.trainer = { ...p.trainer };
        if (Array.isArray(p.presets)) patchFields.presets = p.presets;
        if (Object.keys(patchFields).length > 0) patch(patchFields);
        switch (p.action) {
          case 'start':
            if (!eng.isPlaying) eng.start();
            playing = true;
            break;
          case 'stop':
            if (eng.isPlaying) eng.stop();
            playing = false;
            break;
          case 'toggle':
            eng.toggle();
            playing = !eng.isPlaying;
            break;
          default:
            break;
        }
      } else if (p.action === 'start' || p.action === 'stop') {
        playing = p.action === 'start';
      }
      if (ackId !== null) {
        try {
          void emit('metronome:remote:ack', { ack_id: ackId, playing }).catch(() => {});
        } catch {
          // Event bridge unavailable (tests / plain Vite) — Rust just times out.
        }
      }
    });
    return () => {
      unlisten.then((fn) => fn()).catch(() => {});
    };
  }, [patch]);

  // Keyboard shortcuts (only when this tab is active and no input is focused).
  // Skipped when embedded — the host tab (Studio) also hosts the Drums
  // (Space) and Circle (arrows / Enter) shortcuts; sharing them would make
  // two tools fire on one keypress.
  useEffect(() => {
    if (embedded) return;
    const onKey = (e: KeyboardEvent) => {
      if (rootRef.current?.closest('[hidden]')) return;
      const t = e.target as HTMLElement | null;
      const typing =
        t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable);
      if (typing) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      switch (e.key) {
        case ' ':
          e.preventDefault();
          engine.toggle();
          return;
        case 'ArrowUp':
          e.preventDefault();
          setBpm(state.bpm + (e.shiftKey ? 5 : 1));
          return;
        case 'ArrowDown':
          e.preventDefault();
          setBpm(state.bpm - (e.shiftKey ? 5 : 1));
          return;
        case 't':
        case 'T':
          e.preventDefault();
          tap();
          return;
        case '1':
        case '2':
        case '3':
        case '4':
          e.preventDefault();
          patch({ subdivision: Number(e.key) as 1 | 2 | 3 | 4 });
          return;
        case '[':
        case ']': {
          e.preventDefault();
          const idx = TIME_SIGNATURES.findIndex(
            (s) => s.numerator === state.numerator && s.denominator === state.denominator,
          );
          const cur = idx === -1 ? 2 : idx;
          const dir = e.key === ']' ? 1 : -1;
          const ni = (cur + dir + TIME_SIGNATURES.length) % TIME_SIGNATURES.length;
          patch({
            numerator: TIME_SIGNATURES[ni].numerator,
            denominator: TIME_SIGNATURES[ni].denominator,
          });
          return;
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [embedded, engine, state.bpm, state.numerator, state.denominator, setBpm, tap, patch]);

  const soundLabel = SOUND_PRESETS.find((p) => p.id === state.sound)?.label ?? state.sound;
  const summary = `${state.numerator}/${state.denominator} · ${soundLabel}${state.trainer.enabled ? ' · Trainer on' : ''}`;
  const setupButton = (
    <IconButton
      size="lg"
      onClick={() => setSetupOpen(true)}
      title="Setup: signature, sound, levels, trainer, presets"
      active={setupOpen}
      tooltipSide="left"
      data-testid="metro-setup-open"
    >
      <SetupGlyph />
    </IconButton>
  );

  return (
    <div ref={rootRef} className="flex h-full min-h-0 w-full min-w-0" data-testid="metronome-shell">
      <Card
        rounded="card"
        padding="lg"
        className={`metro-card relative flex min-h-0 flex-1 flex-col overflow-hidden ${embedded ? 'metro-card--embedded' : ''}`}
      >
        {/* Embedded (Studio): the host's section header already names the
            tool, so the card drops its own title and keeps the summary +
            setup action as a slim row — one unit, no double "Metronome". */}
        {embedded ? (
          <div className="flex min-h-9 items-center gap-3">
            <span className="min-w-0 flex-1 truncate t-tertiary text-meta">{summary}</span>
            {setupButton}
          </div>
        ) : (
          <CardHeader title="Metronome" subtitle={summary} action={setupButton} />
        )}

        {/* Hero row — the tempo dial on the left, live controls on the right. */}
        <div className="mt-4 flex min-h-0 flex-1 items-center gap-(--sp-gap)">
          <div ref={heroRef} className="flex h-full min-h-0 min-w-0 flex-1 items-center justify-center">
            <BpmDial
              bpm={state.bpm}
              onChange={setBpm}
              pulseSeq={pulseSeq}
              pulseAccent={pulseAccent}
              isPlaying={engine.isPlaying}
              size={dialSize}
            />
          </div>

          <div className="flex shrink-0 flex-col items-center gap-(--sp-gap)">
            <div className="flex items-center gap-3">
              <Button
                variant="solid"
                tone="accent"
                shape="square"
                size="lg"
                className="metro-play"
                onClick={engine.toggle}
                aria-label={engine.isPlaying ? 'Pause metronome' : 'Play metronome'}
                aria-pressed={engine.isPlaying}
                title={engine.isPlaying ? 'Pause' : 'Play'}
              >
                {engine.isPlaying ? <PauseIcon size={22} /> : <PlayIcon size={22} />}
              </Button>
              <Button
                variant="solid"
                tone="neutral"
                shape="square"
                size="lg"
                className="metro-tap"
                onClick={tap}
                aria-label="Tap tempo"
                title="Tap tempo"
                data-testid="tap-tempo"
              >
                Tap
              </Button>
            </div>
            <SubdivisionPicker state={state} onPatch={patch} />
          </div>
        </div>

        {/* Beats — flat dots on an inner surface; click a dot to accent it. */}
        <div className="metro-beats-surface mt-4">
          <span className="text-meta t-tertiary">Beats</span>
          <BeatStrip
            numerator={state.numerator}
            accents={state.beat_accents}
            activeBeat={activeBeat}
            onToggleAccent={toggleAccent}
          />
        </div>

        {/* Slide-over setup sheet — the less-frequent controls. Mounted always
            for the transition; `inert` drops it from the a11y / tab order
            while closed. */}
        <div className="metro-setup" data-open={setupOpen || undefined} inert={!setupOpen}>
          <CardHeader
            title="Setup"
            action={
              <IconButton
                size="lg"
                onClick={() => setSetupOpen(false)}
                title="Close setup"
                tooltipSide="left"
                data-testid="metro-setup-close"
              >
                <CloseIcon size={15} />
              </IconButton>
            }
          />
          <div className="metro-setup-body scroll-area">
            <Controls state={state} onPatch={patch} />
            <SetupRow label="Levels">
              <div className="metro-levels">
                <div className="metro-level">
                  <span className="text-meta t-secondary">Click</span>
                  <RangeSlider
                    value={state.click_volume}
                    onChange={(v) => patch({ click_volume: v })}
                    min={0}
                    max={1}
                    step={0.01}
                    label="Click"
                    data-testid="vol-click"
                  />
                  <span className="text-meta t-primary tabular-nums text-right">
                    {Math.round(state.click_volume * 100)}%
                  </span>
                </div>
                <div className="metro-level">
                  <span className="text-meta t-secondary">Accent</span>
                  <RangeSlider
                    value={state.accent_volume}
                    onChange={(v) => patch({ accent_volume: v })}
                    min={0}
                    max={1}
                    step={0.01}
                    label="Accent"
                    data-testid="vol-accent"
                  />
                  <span className="text-meta t-primary tabular-nums text-right">
                    {Math.round(state.accent_volume * 100)}%
                  </span>
                </div>
              </div>
            </SetupRow>
            <ExtrasRow state={state} onPatch={patch} />
          </div>
        </div>
      </Card>
    </div>
  );
};

const SetupGlyph = () => (
  <svg width="15" height="15" viewBox="0 0 11 11" fill="none" aria-hidden="true">
    <line x1="0.5" y1="3" x2="10.5" y2="3" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    <circle cx="3.5" cy="3" r="1.8" fill="currentColor" />
    <line x1="0.5" y1="8" x2="10.5" y2="8" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    <circle cx="7.5" cy="8" r="1.8" fill="currentColor" />
  </svg>
);
