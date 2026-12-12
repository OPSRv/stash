import { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { emit, listen } from '@tauri-apps/api/event';
import { Card } from '../../shared/ui/Card';
import { ConfirmDialog } from '../../shared/ui/ConfirmDialog';
import { EmptyState } from '../../shared/ui/EmptyState';
import { Tooltip } from '../../shared/ui/Tooltip';
import { RangeSlider } from '../../shared/ui/RangeSlider';
import { SegmentedControl } from '../../shared/ui/SegmentedControl';
import { Select } from '../../shared/ui/Select';
import { Toggle } from '../../shared/ui/Toggle';
import { IconButton } from '../../shared/ui/IconButton';
import { MicIcon, PictureInPictureIcon, SlidersIcon, VideoIcon } from '../../shared/ui/icons';
import { formatDuration } from '../../shared/format/duration';
import { revealFile } from '../../shared/util/revealFile';
import { GAIN_MAX, GAIN_MIN, type DrumsRenderer } from './recorder.constants';
import {
  recorderDelete,
  recorderExportMix,
  recorderFinish,
  recorderList,
  recorderRename,
  recorderSetFavorite,
} from './api';
import { cameraAvOffset } from './recorder.utils';
import { useRecorderEngine } from './hooks/useRecorderEngine';
import { useSessionTracks } from './hooks/useSessionTracks';
import { getSharedAudioContext } from '../../shared/audio/sharedAudioContext';
import { CameraPreview } from './components/CameraPreview';
import { CountInDisplay } from './components/CountInDisplay';
import { InputLevel } from './components/InputLevel';
import { RecordingRow } from './components/RecordingRow';
import { SessionTracks } from './components/SessionTracks';
import { FxPanel } from './fx/FxPanel';
import { useFloatPreview } from './float/useFloatPreview';
import { useFx, useFxMeter } from './fx/useFx';
import type { InputChannel, Recording, RecordMode } from './recorder.constants';
import './recorder.css';

type RecorderRemote = {
  action?: 'start' | 'stop' | 'toggle' | null;
  /** Input gain multiplier (1.0 = unity) pushed from the assistant / CLI. */
  gain?: number | null;
  mode?: RecordMode | null;
  /** Mix the Metronome / Drums backing bus into the take. */
  backing?: boolean | null;
  channel?: InputChannel | null;
  /** Count-in bars (0 = off) — persisted, and applies to this start. */
  count_in?: number | null;
  /** Trim silence at the take's start & end when it's saved. */
  auto_trim?: boolean | null;
  /** Show the camera in the floating preview window instead of the popup. */
  float?: boolean | null;
  /** Echoed back on `recorder:remote:ack`; re-emits reuse the same id. */
  ack_id?: number | null;
};

// The take editor is only needed on demand — keep it (and its Web Audio /
// canvas tree) out of the Studio tab's initial chunk.
const TakeEditor = lazy(() =>
  import('./editor/TakeEditor').then((m) => ({ default: m.TakeEditor })),
);

const formatClock = (ms: number) => formatDuration(ms, { unit: 'ms', includeHours: 'never' });

/** Camera picker value that means "no camera — audio-only take". */
const AUDIO_ONLY = '__audio_only';

/** Save notes that are pure information (auto-trim) fade out on their own;
 *  anything else (FX mux fallback) stays until the next take. */
const TRANSIENT_NOTE_RE = /^trimmed\b/i;
const NOTE_DISMISS_MS = 5000;

type SaveNote = { text: string; transient: boolean; key: number };

const COUNT_IN_OPTIONS = [
  { value: '0', label: 'Off', title: 'Start recording right away' },
  { value: '1', label: '1 bar', title: 'One bar of clicks before the take' },
  { value: '2', label: '2 bars', title: 'Two bars of clicks before the take' },
] as const;

const CHANNEL_OPTIONS = [
  { value: 'stereo', label: 'Stereo', title: 'Record both inputs as stereo' },
  { value: 'left', label: 'In 1', title: 'Input 1 only, centred (guitar / mic in input 1)' },
  { value: 'right', label: 'In 2', title: 'Input 2 only, centred' },
] as const;

type RecorderShellProps = {
  /** When true the shell is hosted inside another tab (Studio) — it
   *  sizes to its host panel and skips global keyboard shortcuts. Mirrors the
   *  Metronome's `embedded` contract. */
  embedded?: boolean;
  /** Where the live camera preview floats. The host passes an overlay layer
   *  that stays visible across its tool panes (metronome, drum machine), so
   *  the framing is visible whatever you're playing along to. Falls back to the
   *  top of the panel itself. */
  previewHost?: HTMLElement | null;
  /** Renders the Drum machine's groove for "+ Track → Drums groove". The
   *  host injects it (Studio composes both modules); without it the option
   *  is disabled. */
  renderDrums?: DrumsRenderer;
  /** Fires when a take is armed / rolling / saving (and back to idle), so the
   *  host can flag it while the recorder is out of sight (collapsed). Called
   *  on phase changes only, never per clock tick. */
  onActivityChange?: (activity: RecorderActivity) => void;
};

export type RecorderActivity = 'idle' | 'countin' | 'recording' | 'saving';

export const RecorderShell = ({
  embedded = false,
  previewHost = null,
  renderDrums,
  onActivityChange,
}: RecorderShellProps) => {
  const engine = useRecorderEngine();
  const session = useSessionTracks(renderDrums);
  // The engine reads the session lanes at REC through a stable handle.
  useEffect(() => {
    engine.setBackingSource({
      hasTracks: () => session.backingRef.current.hasTracks(),
      prepare: (ctx) => session.backingRef.current.prepare(ctx),
    });
    return () => engine.setBackingSource(null);
  }, [engine.setBackingSource, session.backingRef]);
  const fx = useFx();
  const [fxOpen, setFxOpen] = useState(false);
  const [saveNote, setSaveNote] = useState<SaveNote | null>(null);
  useEffect(() => {
    if (!saveNote?.transient) return;
    const id = window.setTimeout(() => setSaveNote(null), NOTE_DISMISS_MS);
    return () => window.clearTimeout(id);
  }, [saveNote]);
  const fxInput = fx.status?.engine?.input ?? null;
  // Takes follow the FX engine: on → the processed interface signal is
  // recorded by the FX host, the WebView only adds camera + backing.
  useEffect(() => {
    engine.setFx({ active: fx.active, device: fxInput });
  }, [engine.setFx, fx.active, fxInput]);
  const [playingId, setPlayingId] = useState<string | null>(null);
  const [recordings, setRecordings] = useState<Recording[]>([]);
  // Per-take edit counter: files are rewritten in place (trim / A/V sync), so
  // stream URLs and posters carry it as a cache-buster.
  const [revisions, setRevisions] = useState<Record<string, number>>({});
  const [pendingDelete, setPendingDelete] = useState<Recording | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  // Id of the take that just landed — drives a one-shot entrance animation on
  // its row, cleared shortly after so re-renders don't replay it.
  const [justAddedId, setJustAddedId] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  // Single-player rule: each row owns an independent <AudioPlayer>, so we
  // enforce "only one plays at a time" at the DOM level. `play` doesn't
  // bubble, but a capture-phase listener on the list container still sees it
  // from any descendant <audio> — pause every other one when one starts.
  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const onPlay = (e: Event) => {
      const target = e.target;
      if (!(target instanceof HTMLAudioElement)) return;
      el.querySelectorAll('audio').forEach((a) => {
        if (a !== target) a.pause();
      });
    };
    el.addEventListener('play', onPlay, true);
    return () => el.removeEventListener('play', onPlay, true);
  }, []);

  const refresh = useCallback(() => {
    recorderList()
      .then(setRecordings)
      .catch(() => {});
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // Lanes of a saved take changed (player edit, assistant) — keep its row's
  // copy current so the player / "Export mix" see the same lanes.
  useEffect(() => {
    // Debounced: a dragged gain slider in the player emits a change per step.
    let timer: number | null = null;
    const un = listen<{ recording_id?: string | null }>('recorder:tracks', (e) => {
      if (!e.payload?.recording_id) return;
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(refresh, 250);
    });
    return () => {
      if (timer !== null) window.clearTimeout(timer);
      void un.then((f) => f()).catch(() => {});
    };
  }, [refresh]);

  /** Prepend a new take (fresh capture or a cropped export) with its one-shot
   *  entrance animation. */
  const addRecording = useCallback((rec: Recording) => {
    setRecordings((prev) => [rec, ...prev.filter((r) => r.id !== rec.id)]);
    setJustAddedId(rec.id);
    window.setTimeout(() => {
      setJustAddedId((id) => (id === rec.id ? null : id));
    }, 400);
  }, []);

  const stopAndSave = useCallback(async () => {
    setSaveError(null);
    setSaveNote(null);
    try {
      const take = await engine.stop();
      if (!take) return;
      const saved = await recorderFinish({
        takeId: take.takeId,
        hasVideo: take.hasVideo,
        durationMs: take.durationMs,
        name: `${take.hasVideo ? 'Video' : 'Take'} ${new Date().toLocaleString(undefined, {
          month: 'short',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
        })}`,
        device: take.device ?? undefined,
        camera: take.camera ?? undefined,
        // Pre-correct with this camera's remembered calibration.
        avOffsetMs: take.hasVideo ? cameraAvOffset(take.camera) : undefined,
        fx: take.fx,
        autoTrim: take.autoTrim,
        reference: take.refSkewMs !== undefined ? { skew_ms: take.refSkewMs } : undefined,
        backing:
          take.backingAnchorMs !== undefined ? { anchor_ms: take.backingAnchorMs } : undefined,
      });
      if (saved.note) {
        setSaveNote({
          text: saved.note,
          transient: TRANSIENT_NOTE_RE.test(saved.note),
          key: Date.now(),
        });
      }
      addRecording(saved);
    } catch (e) {
      setSaveError(String(e));
    }
  }, [engine, addRecording]);

  // Agent surface — start/stop from the assistant / CLI, mirroring the
  // Metronome's `metronome:remote`. Only fires while this shell is mounted
  // (i.e. the Studio tab has been opened); capture is inherently UI-bound.
  // Bound once (engine + save read through refs) so there's no unsubscribe
  // gap on re-render; every payload is acked with the resulting phase so
  // Rust stops re-emitting, and re-emits are deduped by `ack_id`.
  const engineRef = useRef(engine);
  const stopAndSaveRef = useRef(stopAndSave);
  const addRecordingRef = useRef(addRecording);
  useLayoutEffect(() => {
    engineRef.current = engine;
    stopAndSaveRef.current = stopAndSave;
    addRecordingRef.current = addRecording;
  });
  // A take created without the UI (assistant "export mix") — show it.
  useEffect(() => {
    const un = listen<Recording>('recorder:created', (e) => {
      if (e.payload?.id) addRecordingRef.current(e.payload);
    });
    return () => {
      void un.then((f) => f()).catch(() => {});
    };
  }, []);
  // The assistant's "open the editor" action.
  useEffect(() => {
    const un = listen<{ id?: string }>('recorder:open_take', (e) => {
      if (e.payload?.id) setPlayingId(e.payload.id);
    });
    return () => {
      void un.then((f) => f()).catch(() => {});
    };
  }, []);
  const lastAckRef = useRef<number | null>(null);
  useEffect(() => {
    const unlisten = listen<RecorderRemote>('recorder:remote', (e) => {
      const p = e.payload ?? {};
      const eng = engineRef.current;
      const ackId = typeof p.ack_id === 'number' ? p.ack_id : null;
      // A running count-in counts as recording: the take is armed.
      let recording = eng.phase === 'recording' || eng.phase === 'countin';
      if (ackId === null || ackId !== lastAckRef.current) {
        lastAckRef.current = ackId;
        if (typeof p.gain === 'number') eng.setGain(p.gain);
        if (!recording) {
          if (p.mode === 'audio' || p.mode === 'video') eng.setMode(p.mode);
          if (p.channel === 'stereo' || p.channel === 'left' || p.channel === 'right') {
            eng.setChannel(p.channel);
          }
        }
        if (typeof p.backing === 'boolean') eng.setBacking(p.backing);
        if (typeof p.count_in === 'number') eng.setCountIn(p.count_in);
        if (typeof p.auto_trim === 'boolean') eng.setAutoTrim(p.auto_trim);
        if (typeof p.float === 'boolean') setFloatRef.current(p.float);
        const wantStop = p.action === 'stop' || (p.action === 'toggle' && recording);
        const wantStart = p.action === 'start' || (p.action === 'toggle' && !recording);
        if (wantStop && recording) {
          void stopAndSaveRef.current();
          recording = false;
        } else if (wantStart && !recording) {
          void eng.start();
          recording = true;
        }
      }
      if (ackId !== null) {
        try {
          void emit('recorder:remote:ack', { ack_id: ackId, recording }).catch(() => {});
        } catch {
          // Event bridge unavailable (tests / plain Vite) — Rust just times out.
        }
      }
    });
    return () => {
      unlisten.then((fn) => fn()).catch(() => {});
    };
  }, []);

  const rename = useCallback((id: string, name: string) => {
    recorderRename(id, name)
      .then((updated) => setRecordings((prev) => prev.map((r) => (r.id === id ? updated : r))))
      .catch(() => {});
  }, []);

  const toggleFavorite = useCallback((rec: Recording) => {
    recorderSetFavorite(rec.id, !rec.favorite)
      .then((updated) =>
        setRecordings((prev) => prev.map((r) => (r.id === rec.id ? updated : r))),
      )
      .catch(() => {});
  }, []);

  const doDelete = useCallback(
    (rec: Recording) => {
      recorderDelete(rec.id)
        .then(() => setRecordings((prev) => prev.filter((r) => r.id !== rec.id)))
        .catch(() => {});
    },
    [],
  );

  const [mixingId, setMixingId] = useState<string | null>(null);
  const exportMix = useCallback(
    (rec: Recording) => {
      setMixingId(rec.id);
      setSaveError(null);
      recorderExportMix(rec.id)
        .then(addRecording)
        .catch((e) => setSaveError(`export mix: ${String(e)}`))
        .finally(() => setMixingId(null));
    },
    [addRecording],
  );

  /** The player rewrote a take's file — swap it in and bump its revision. */
  const replaceEdited = useCallback((updated: Recording) => {
    setRecordings((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
    setRevisions((prev) => ({ ...prev, [updated.id]: (prev[updated.id] ?? 0) + 1 }));
  }, []);

  // Every take opens in the editor; ↑ / ↓ walk the whole list.
  const playerTakes = recordings;
  const playingIndex = playingId ? playerTakes.findIndex((r) => r.id === playingId) : -1;
  const playing = playingIndex >= 0 ? playerTakes[playingIndex] : null;
  const prevTake = playingIndex > 0 ? playerTakes[playingIndex - 1] : null;
  const nextTake = playingIndex >= 0 ? (playerTakes[playingIndex + 1] ?? null) : null;
  const closePlayer = useCallback(() => setPlayingId(null), []);

  const requestDelete = useCallback(
    (rec: Recording) => {
      // Favorites get a confirmation gate; plain takes delete immediately.
      if (rec.favorite) setPendingDelete(rec);
      else doDelete(rec);
    },
    [doDelete],
  );

  const recording = engine.phase === 'recording';
  const countingIn = engine.phase === 'countin';
  const busy = recording || countingIn || engine.phase === 'saving';
  const activity: RecorderActivity = recording
    ? 'recording'
    : countingIn
      ? 'countin'
      : engine.phase === 'saving'
        ? 'saving'
        : 'idle';
  useEffect(() => {
    onActivityChange?.(activity);
  }, [activity, onActivityChange]);

  // Esc cancels a count-in. Capture phase so the host tab's own Esc handling
  // (and pedal shortcuts) never sees it while the clicks are running.
  useEffect(() => {
    if (!countingIn) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      void stopAndSaveRef.current();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [countingIn]);

  const countInOptions =
    engine.countIn > 2
      ? [
          ...COUNT_IN_OPTIONS,
          {
            value: String(engine.countIn),
            label: `${engine.countIn} bars`,
            title: `${engine.countIn} bars of clicks before the take`,
          },
        ]
      : COUNT_IN_OPTIONS;
  const video = engine.mode === 'video';
  // While recording through FX, the divider meter follows the processed signal.
  const fxLevel = useFxMeter(fx.active && recording, 'out');
  const level = fx.active ? fxLevel : engine.level;

  const float = useFloatPreview({
    video,
    preview: engine.preview,
    cameraId: engine.cameraId,
    cameraLabel:
      engine.preview?.getVideoTracks()[0]?.label ||
      engine.cameras.find((c) => c.value === engine.cameraId)?.label ||
      null,
    openPreview: engine.openPreview,
    live: {
      phase:
        engine.phase === 'countin' || engine.phase === 'recording' || engine.phase === 'saving'
          ? engine.phase
          : 'idle',
      elapsedMs: engine.elapsedMs,
      startedAt: recording ? engine.clockStartedAt : null,
      level: recording ? level : 0,
      countInBeat: countingIn ? engine.countInBeat : null,
    },
  });
  const setFloatRef = useRef(float.setEnabled);
  setFloatRef.current = float.setEnabled;

  // Release the camera once its preview can't be seen (host tab switched
  // away). An in-flight take keeps it — `closePreview` no-ops while recording.
  // With "Float preview" on this only drops the popup's own (unshown) stream:
  // the floating window owns a separate one and stays up (see
  // `useFloatPreview`).
  const closePreviewRef = useRef(engine.closePreview);
  closePreviewRef.current = engine.closePreview;
  const rootRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = previewHost ?? rootRef.current;
    if (!el || !engine.preview || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver(([entry]) => {
      if (entry && !entry.isIntersecting) closePreviewRef.current();
    });
    io.observe(el);
    return () => io.disconnect();
  }, [previewHost, engine.preview]);

  const cameraOptions = [
    { value: AUDIO_ONLY, label: 'No camera (audio only)' },
    ...engine.cameras,
  ];
  const pickCamera = (value: string) => {
    if (value === AUDIO_ONLY) {
      engine.setMode('audio');
      return;
    }
    // With the preview up, `setCamera` re-opens on the new device itself.
    const reopens = video && engine.preview !== null;
    engine.setCamera(value);
    if (reopens) return;
    engine.setMode('video');
    void engine.openPreview();
  };

  // With "Float preview" on, the camera shows in its own window instead.
  const preview = video && engine.preview && !float.enabled && (
    <CameraPreview
      stream={engine.preview}
      recording={recording}
      countInBeat={countingIn ? engine.countInBeat : undefined}
      clock={formatClock(engine.elapsedMs)}
      onClose={() => engine.setMode('audio')}
    />
  );

  // Header caption: what the next take will be (idle) or what is happening.
  const status = countingIn
    ? `Count-in${
        engine.countInBeat && engine.countInBeat.bars > 1
          ? ` · bar ${engine.countInBeat.bar}/${engine.countInBeat.bars}`
          : ''
      } · Esc cancels`
    : recording
      ? `Recording${video ? ' · video' : ''}${fx.active ? ' · plugin FX' : ''}`
      : engine.phase === 'saving'
        ? 'Saving…'
        : `${video ? 'Video' : 'Audio'} take${fx.active ? ' · plugin FX' : ''}${
            engine.countIn > 0 ? ` · ${engine.countIn}-bar count-in` : ''
          }`;

  const recordLabel = countingIn
    ? 'Cancel count-in'
    : recording
      ? 'Stop and save'
      : video
        ? 'Record video'
        : engine.countIn > 0
          ? `Record (count-in ${engine.countIn} bar${engine.countIn > 1 ? 's' : ''})`
          : 'Record';

  const alert =
    !recording && engine.phase === 'denied'
      ? `${video ? 'Camera or microphone' : 'Microphone'} blocked. Allow Stash in macOS System Settings → Privacy & Security → ${
          video ? 'Camera and Microphone' : 'Microphone'
        }, then try again.`
      : !recording && engine.phase === 'error' && engine.error
        ? engine.error
        : saveError
          ? `Couldn't save: ${saveError}`
          : null;

  // Source pickers + plugin FX — the card header's actions. Hidden while a
  // take is armed / rolling (the source can't change mid-take).
  const headerActions = busy ? null : (
    <div className="recorder-head flex items-center gap-2">
      {!fx.active && engine.devices.length > 0 && (
        // Pointer-down unlocks real device labels on first explicit intent
        // (see `ensureLabels`) — so the source can be chosen before
        // recording, not only mid-take.
        <span onPointerDownCapture={() => void engine.ensureLabels('audio')}>
          <Select
            label="Audio input"
            icon={<MicIcon size={18} />}
            value={engine.deviceId ?? engine.devices[0]?.value ?? ''}
            onChange={engine.setDevice}
            options={engine.devices}
            placement="auto"
            footer={
              // Input-level settings (WebAudio path only — hidden with
              // Plugin FX, whose host owns the input).
              <div className="flex flex-col gap-2">
                <div className="flex items-center gap-2">
                  <span className="t-tertiary text-meta shrink-0 w-12">Gain</span>
                  <RangeSlider
                    label="Input gain"
                    min={GAIN_MIN}
                    max={GAIN_MAX}
                    step={0.05}
                    value={engine.gain}
                    onChange={engine.setGain}
                    className="flex-1"
                    data-testid="recorder-gain"
                  />
                  <span className="t-secondary text-meta tabular-nums shrink-0 text-right w-9">
                    {Math.round(engine.gain * 100)}%
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <span className="t-tertiary text-meta shrink-0 w-12">Input</span>
                  <SegmentedControl
                    size="sm"
                    ariaLabel="Input channel"
                    className="[&_button]:whitespace-nowrap"
                    options={CHANNEL_OPTIONS}
                    value={engine.channel}
                    onChange={engine.setChannel}
                  />
                </div>
              </div>
            }
          />
        </span>
      )}
      <span
        data-active={video || undefined}
        onPointerDownCapture={() => void engine.ensureLabels('video')}
      >
        <Select
          label="Camera"
          icon={<VideoIcon size={18} />}
          value={video ? (engine.cameraId ?? engine.cameras[0]?.value ?? AUDIO_ONLY) : AUDIO_ONLY}
          onChange={pickCamera}
          options={cameraOptions}
          placement="auto"
          footer={
            // Take options live here (not under the audio input) so they stay
            // reachable with Plugin FX on, when the input picker is hidden —
            // they apply to every kind of take.
            <div className="flex flex-col gap-2">
              <div className="flex items-center gap-2">
                <span className="t-tertiary text-meta shrink-0 w-12">Count-in</span>
                <SegmentedControl
                  size="sm"
                  ariaLabel="Count-in"
                  className="[&_button]:whitespace-nowrap"
                  options={countInOptions}
                  value={String(engine.countIn)}
                  onChange={(v) => engine.setCountIn(Number(v))}
                />
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="t-secondary text-meta">Trim silence at start &amp; end</span>
                <Toggle
                  checked={engine.autoTrim}
                  onChange={engine.setAutoTrim}
                  label="Trim silence at the start and end of each take"
                />
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="t-secondary text-meta">Mix metronome &amp; drums</span>
                <Toggle
                  checked={engine.backing}
                  onChange={engine.setBacking}
                  label="Mix metronome and drums into the take"
                />
              </div>
            </div>
          }
        />
      </span>
      <IconButton
        size="lg"
        title={
          float.enabled
            ? 'Floating camera preview on — click to show it in the window'
            : 'Float camera preview (always on top, any monitor)'
        }
        active={float.enabled}
        onClick={() => float.setEnabled(!float.enabled)}
      >
        <PictureInPictureIcon size={18} />
      </IconButton>
      <IconButton
        size="lg"
        title={fx.active ? `Plugin FX on · ${fxInput ?? 'interface'}` : 'Plugin FX (VST3 / AU)'}
        active={fx.active}
        onClick={() => setFxOpen(true)}
      >
        <SlidersIcon size={18} />
      </IconButton>
    </div>
  );

  const subheading = busy ? (
    <span className="inline-flex items-center gap-1.5">
      <span className="recorder-rec-dot" aria-hidden />
      {status}
    </span>
  ) : (
    status
  );

  return (
    <div
      ref={rootRef}
      className="recorder-face flex h-full w-full min-h-0 min-w-0 flex-1"
      data-embedded={embedded}
    >
      <Card
        rounded="card"
        padding="lg"
        className="flex min-h-0 min-w-0 flex-1 flex-col"
        ariaLabel="Recorder"
        // Embedded (Studio): the host's section header already names the
        // tool, so the card drops its own title and keeps the status line +
        // source actions as a slim row — mirrors MetronomeShell.
        heading={embedded ? undefined : 'Recorder'}
        subheading={embedded ? undefined : subheading}
        headerAction={embedded ? undefined : headerActions}
      >
        <div className="flex min-h-0 flex-1 flex-col gap-4">
          {embedded && (
            <div className="flex min-h-9 shrink-0 flex-wrap items-center justify-end gap-x-3 gap-y-2">
              <span className="min-w-[min(8rem,100%)] flex-1 basis-0 truncate t-tertiary text-meta">
                {subheading}
              </span>
              {headerActions}
            </div>
          )}
          {preview && !previewHost && <div className="aspect-video shrink-0">{preview}</div>}

          {/* Hero: big record / stop button beside the take clock and the
              input meter (live before Record too — see `InputLevel`). */}
          <div className="flex shrink-0 items-center gap-4">
            <Tooltip label={recordLabel}>
              <button
                type="button"
                // Warm the backing decode so REC never waits on it.
                onPointerEnter={() => {
                  if (!busy && session.tracks.length > 0) session.prefetch(getSharedAudioContext());
                }}
                onClick={() =>
                  recording || countingIn ? void stopAndSave() : void engine.start()
                }
                disabled={engine.phase === 'saving'}
                className={`recorder-record-btn ring-focus shrink-0 ${
                  recording ? 'is-recording' : countingIn ? 'is-countin' : ''
                }`}
                aria-label={recordLabel}
                data-testid={
                  countingIn
                    ? 'recorder-cancel-countin'
                    : recording
                      ? 'recorder-stop'
                      : 'recorder-record'
                }
              >
                <span className="recorder-record-glyph" aria-hidden />
              </button>
            </Tooltip>
            <div className="flex min-w-0 flex-1 flex-col gap-2">
              <div className="flex h-12 items-center">
                {countingIn ? (
                  <CountInDisplay beat={engine.countInBeat} variant="transport" />
                ) : (
                  <span
                    className={`text-display tabular-nums ${
                      recording ? 't-primary' : 't-tertiary'
                    }`}
                  >
                    {formatClock(recording ? engine.elapsedMs : 0)}
                  </span>
                )}
              </div>
              <InputLevel
                deviceId={engine.deviceId}
                channel={engine.channel}
                gain={engine.gain}
                fxActive={fx.active}
                capturing={recording || countingIn}
              />
            </div>
          </div>

          {alert && (
            <p className="recorder-alert shrink-0 text-meta leading-relaxed" role="alert">
              {alert}
            </p>
          )}
          {engine.cameraNotice && video && (
            <p className="recorder-note shrink-0 t-secondary text-meta leading-relaxed" role="status">
              {engine.cameraNotice}
            </p>
          )}
          {saveNote && (
            <p
              key={saveNote.key}
              className={`recorder-note shrink-0 t-secondary text-meta leading-relaxed ${
                saveNote.transient ? 'recorder-note-transient' : ''
              }`}
              role="status"
            >
              {saveNote.text}
            </p>
          )}

          {/* Takes — inner tiles scrolling inside the card. */}
          <div ref={listRef} className="-mx-1 min-h-0 flex-1 overflow-y-auto px-1">
            {recordings.length === 0 ? (
              <EmptyState
                variant="compact"
                className="h-full"
                icon={video ? <VideoIcon size={22} /> : <MicIcon size={22} />}
                title="No takes yet"
                description={`Hit Record to capture ${video ? 'a video' : 'one'}.`}
              />
            ) : (
              <div className="flex flex-col gap-2">
                {recordings.map((rec) => (
                  <RecordingRow
                    key={rec.id}
                    rec={rec}
                    justAdded={rec.id === justAddedId}
                    onRename={(name) => rename(rec.id, name)}
                    onToggleFavorite={() => toggleFavorite(rec)}
                    onReveal={() => void revealFile(rec.file_path)}
                    onPlayVideo={() => setPlayingId(rec.id)}
                    revision={revisions[rec.id] ?? 0}
                    onDelete={() => requestDelete(rec)}
                    onExportMix={() => exportMix(rec)}
                    mixing={mixingId === rec.id}
                  />
                ))}
              </div>
            )}
          </div>

          <SessionTracks
            tracks={session.tracks}
            busy={session.busy}
            error={session.error}
            locked={busy}
            canRenderDrums={session.canRenderDrums}
            onAddFile={() => void session.addFile()}
            onAddDrums={(bars) => void session.addDrums(bars).catch(() => {})}
            onUpdate={session.update}
            onRemove={session.remove}
            onDismissError={session.clearError}
          />
        </div>
      </Card>

      {preview && previewHost && createPortal(<div className="recorder-cam-float">{preview}</div>, previewHost)}

      {createPortal(
        <FxPanel open={fxOpen} onClose={() => setFxOpen(false)} fx={fx} recording={busy} />,
        document.body,
      )}

      {playing && (
        <Suspense fallback={null}>
          <TakeEditor
            rec={playing}
            revision={revisions[playing.id] ?? 0}
            onClose={closePlayer}
            onPrev={prevTake ? () => setPlayingId(prevTake.id) : undefined}
            onNext={nextTake ? () => setPlayingId(nextTake.id) : undefined}
            onToggleFavorite={() => toggleFavorite(playing)}
            onRename={(name) => rename(playing.id, name)}
            onEdited={replaceEdited}
            onCreated={addRecording}
            onOpenTake={setPlayingId}
          />
        </Suspense>
      )}

      <ConfirmDialog
        open={pendingDelete !== null}
        title="Delete favorite recording?"
        description={
          pendingDelete
            ? `"${pendingDelete.name}" is marked as a favorite. This deletes the file permanently.`
            : undefined
        }
        confirmLabel="Delete"
        tone="danger"
        onConfirm={() => {
          if (pendingDelete) doDelete(pendingDelete);
          setPendingDelete(null);
        }}
        onCancel={() => setPendingDelete(null)}
      />
    </div>
  );
};
