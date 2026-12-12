import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { emit, listen } from '@tauri-apps/api/event';
import { CloseIcon, PauseIcon, PlayIcon } from '../../shared/ui/icons';
import { IconButton } from '../../shared/ui/IconButton';
import { Button } from '../../shared/ui/Button';
import { Card, CardHeader } from '../../shared/ui/Card';
import './metronome.css';
import { metronomeGetState, metronomeSaveState } from './api';
import {
  DEFAULT_STATE,
  normalizePreset,
  normalizeState,
  SOUND_PRESETS,
  SUBDIVISIONS,
  TIME_SIGNATURES,
  type MetronomeState,
  type Preset,
  type SoundId,
} from './metronome.constants';
import {
  barSummary,
  type Beat,
  type BeatLevel,
  type BpmUnit,
  bpmRange,
  clampBpmFor,
  isGroupedMeter,
  nextLevel,
  normalizeBar,
  notesPerBeat,
  patchBar,
  retempo,
  tempoUnitGlyph,
} from './rhythm';
import { normalizePractice, normalizeRhythm, normalizeTimer } from './session';

/** Mirrors `MetronomeRemote` in `metronome/agent.rs`. Fields are pre-resolved
 *  on the Rust side (relative BPM, presets, `sub=` / `accents=` folded into
 *  `beats`, trainer merge) and already persisted to disk, so the listener only
 *  validates and copies them into live state. */
type MetronomeRemote = {
  action?: 'start' | 'stop' | 'toggle' | 'status' | null;
  bpm?: number | null;
  bpm_unit?: BpmUnit | null;
  numerator?: number | null;
  denominator?: number | null;
  grouping?: number[] | null;
  beats?: Beat[] | null;
  sound?: string | null;
  click_volume?: number | null;
  accent_volume?: number | null;
  master_volume?: number | null;
  timer?: unknown;
  practice?: unknown;
  rhythm?: unknown;
  presets?: Preset[] | null;
  /** Echoed back on `metronome:remote:ack`; re-emits reuse the same id. */
  ack_id?: number | null;
};

const clampUnit = (v: number) => Math.max(0, Math.min(1, v));
import { BpmDial } from './components/BpmDial';
import { BeatStrip } from './components/BeatStrip';
import { SubdivisionPicker } from './components/Controls';
import { MasterVolume } from './components/MasterVolume';
import { SetupSheet } from './components/SetupSheet';
import { StatusRow } from './components/StatusRow';
import { useMetronomeEngine } from './hooks/useMetronomeEngine';
import { useTapTempo } from '../../shared/hooks/useTapTempo';
import { useActivity } from '../../shared/activity/activityStore';

const BAR_KEYS = ['numerator', 'denominator', 'grouping', 'beats'] as const;

/** Merge a partial state. Bar fields go through `patchBar` (a new meter
 *  resets the grouping and re-fits the cards); BPM is re-fitted to the
 *  resulting meter + unit (`retempo` keeps the audible rate on a unit
 *  switch, an explicit `bpm` is only clamped). */
export const mergeState = (prev: MetronomeState, p: Partial<MetronomeState>): MetronomeState => {
  let next: MetronomeState = { ...prev, ...p };
  if (BAR_KEYS.some((k) => p[k] !== undefined)) next = { ...next, ...patchBar(prev, p) };
  const bpm = p.bpm === undefined ? retempo(prev, next) : clampBpmFor(next, next.bpm);
  return bpm === next.bpm ? next : { ...next, bpm };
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
  const [setupOpen, setSetupOpen] = useState(false);
  const [timerNonce, setTimerNonce] = useState(0);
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
      .then((s) => setState(normalizeState(s)))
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

  // Dial pulse on every beat card (the cards light themselves via onStep).
  useEffect(() => {
    return engine.onBeat((_beat, accent) => {
      setPulseAccent(accent);
      setPulseSeq((s) => s + 1);
    });
  }, [engine]);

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
          dotted: notesPerBeat(state) > 1,
        }).catch(() => {});
      } catch {
        // Event bridge unavailable (tests / plain Vite).
      }
    };
    send(engine.isPlaying);
    return () => send(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `state` only for the dotted flag below
  }, [engine.isPlaying, state.bpm, state.numerator, state.denominator, state.bpm_unit, state.grouping]);

  // "Active now" chip in the popup shell while the click runs.
  useActivity(
    engine.isPlaying
      ? {
          id: 'metronome',
          label: 'Metronome',
          detail: `${state.bpm} BPM · ${state.numerator}/${state.denominator}`,
          target: { tab: 'studio', section: 'metronome' },
          stop: { title: 'Stop metronome', run: engine.stop },
        }
      : null,
  );

  const patch = useCallback((p: Partial<MetronomeState>) => {
    setState((prev) => mergeState(prev, p));
  }, []);

  const updateBeat = useCallback((idx: number, fn: (b: Beat) => Beat) => {
    setState((prev) => ({ ...prev, beats: prev.beats.map((b, i) => (i === idx ? fn(b) : b)) }));
  }, []);
  const cycleLevel = useCallback((idx: number) => updateBeat(idx, (b) => ({ ...b, level: nextLevel(b.level) })), [updateBeat]);
  const setLevel = useCallback((idx: number, level: BeatLevel) => updateBeat(idx, (b) => ({ ...b, level })), [updateBeat]);
  const setFigure = useCallback((idx: number, figure: string) => updateBeat(idx, (b) => ({ ...b, figure })), [updateBeat]);
  const applyFigureAll = useCallback((figure: string) => {
    setState((prev) => ({ ...prev, beats: prev.beats.map((b) => ({ ...b, figure })) }));
  }, []);

  const setBpm = useCallback((bpm: number) => patch({ bpm }), [patch]);
  const setMaster = useCallback((master_volume: number) => patch({ master_volume }), [patch]);
  const range = bpmRange(state);
  const tap = useTapTempo(setBpm, range.min, range.max);

  // Tempo-ramp steps are taken by the engine on the bar line; mirror the
  // new tempo into state as that bar is heard so the dial follows.
  const { onBar, resetTimer } = engine;
  useEffect(
    () => onBar((bar) => setState((prev) => (prev.bpm === bar.bpm ? prev : { ...prev, bpm: bar.bpm }))),
    [onBar],
  );

  // A new timer setup re-arms the countdown.
  const timerKey = `${state.timer.enabled}|${state.timer.mode}|${state.timer.seconds}|${state.timer.bars}`;
  useEffect(() => {
    resetTimer();
    setTimerNonce((n) => n + 1);
  }, [timerKey, resetTimer]);
  const restartTimer = useCallback(() => {
    resetTimer();
    setTimerNonce((n) => n + 1);
  }, [resetTimer]);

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
        if (typeof p.bpm === 'number') patchFields.bpm = p.bpm;
        if (p.bpm_unit === 'group' || p.bpm_unit === 'denominator') patchFields.bpm_unit = p.bpm_unit;
        // Bar fields: validate as one unit against the resulting meter.
        if (
          typeof p.numerator === 'number' ||
          typeof p.denominator === 'number' ||
          Array.isArray(p.grouping) ||
          Array.isArray(p.beats)
        ) {
          setState((prev) => {
            const bar = normalizeBar({
              numerator: p.numerator ?? prev.numerator,
              denominator: p.denominator ?? prev.denominator,
              grouping: p.grouping ?? (p.numerator == null && p.denominator == null ? prev.grouping : undefined),
              beats: p.beats ?? prev.beats,
            });
            return mergeState(prev, bar);
          });
        }
        if (typeof p.sound === 'string' && SOUND_PRESETS.some((s) => s.id === p.sound)) {
          patchFields.sound = p.sound as SoundId;
        }
        if (typeof p.click_volume === 'number') patchFields.click_volume = clampUnit(p.click_volume);
        if (typeof p.accent_volume === 'number') patchFields.accent_volume = clampUnit(p.accent_volume);
        if (typeof p.master_volume === 'number') patchFields.master_volume = clampUnit(p.master_volume);
        if (p.timer && typeof p.timer === 'object') patchFields.timer = normalizeTimer(p.timer);
        if (p.practice && typeof p.practice === 'object') patchFields.practice = normalizePractice(p.practice);
        if (p.rhythm && typeof p.rhythm === 'object') patchFields.rhythm = normalizeRhythm(p.rhythm);
        if (Array.isArray(p.presets)) {
          patchFields.presets = p.presets.map(normalizePreset).filter((x): x is Preset => x !== null);
        }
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
          applyFigureAll(SUBDIVISIONS[Number(e.key) - 1].figure);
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
  }, [embedded, engine, state.bpm, state.numerator, state.denominator, setBpm, tap, patch, applyFigureAll]);

  const soundLabel = SOUND_PRESETS.find((p) => p.id === state.sound)?.label ?? state.sound;
  const summary = `${barSummary(state, state.bpm)} · ${soundLabel}`;
  const unitGlyph = tempoUnitGlyph(state);
  const nameBpm =
    notesPerBeat(state) === 1 && isGroupedMeter(state.denominator) ? (state.bpm * 4) / state.denominator : state.bpm;
  const setupButton = (
    <IconButton
      size="lg"
      onClick={() => setSetupOpen(true)}
      title="Setup: meter, sound, timer, practice, rhythm, presets"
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
              min={range.min}
              max={range.max}
              unit={unitGlyph === '♩' ? undefined : unitGlyph}
              nameBpm={nameBpm}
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
            <SubdivisionPicker beats={state.beats} onApplyFigure={applyFigureAll} />
            <MasterVolume value={state.master_volume} onChange={setMaster} />
          </div>
        </div>

        {/* One slim row of active tools (timer readout, practice chips). */}
        <StatusRow
          state={state}
          onPatch={patch}
          isPlaying={engine.isPlaying}
          getTimerProgress={engine.getTimerProgress}
          getRampProgress={engine.getRampProgress}
          onRestartTimer={restartTimer}
          timerNonce={timerNonce}
        />

        {/* Beats — one rhythm card per beat / group on an inner surface. Tap
            a card to cycle its level, its glyph to pick a figure. */}
        <div className="metro-beats-surface mt-3">
          <BeatStrip
            beats={state.beats}
            grouping={state.grouping}
            denominator={state.denominator}
            subscribeStep={engine.onStep}
            subscribeBar={onBar}
            trainerOn={state.rhythm.enabled}
            onCycleLevel={cycleLevel}
            onSetLevel={setLevel}
            onSetFigure={setFigure}
            onApplyFigureAll={applyFigureAll}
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
          <SetupSheet state={state} onPatch={patch} onRestartTimer={restartTimer} />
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
