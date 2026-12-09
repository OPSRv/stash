import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { emit, listen } from '@tauri-apps/api/event';
import { ConfirmDialog } from '../../shared/ui/ConfirmDialog';
import { RangeSlider } from '../../shared/ui/RangeSlider';
import { SegmentedControl } from '../../shared/ui/SegmentedControl';
import { Select } from '../../shared/ui/Select';
import { Toggle } from '../../shared/ui/Toggle';
import { VideoPlayer } from '../../shared/ui/VideoPlayer';
import { IconButton } from '../../shared/ui/IconButton';
import { MicIcon, SlidersIcon, VideoIcon } from '../../shared/ui/icons';
import { formatDuration } from '../../shared/format/duration';
import { revealFile } from '../../shared/util/revealFile';
import { GAIN_MAX, GAIN_MIN } from './recorder.constants';
import {
  recorderDelete,
  recorderFinish,
  recorderList,
  recorderRename,
  recorderSetFavorite,
} from './api';
import { useRecorderEngine } from './hooks/useRecorderEngine';
import { CameraPreview } from './components/CameraPreview';
import { RecordingRow } from './components/RecordingRow';
import { FxPanel } from './fx/FxPanel';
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
  /** Echoed back on `recorder:remote:ack`; re-emits reuse the same id. */
  ack_id?: number | null;
};

const formatClock = (ms: number) => formatDuration(ms, { unit: 'ms', includeHours: 'never' });

/** Camera picker value that means "no camera — audio-only take". */
const AUDIO_ONLY = '__audio_only';

const CHANNEL_OPTIONS = [
  { value: 'stereo', label: 'Stereo', title: 'Record both inputs as stereo' },
  { value: 'left', label: 'In 1', title: 'Input 1 only, centred (guitar / mic in input 1)' },
  { value: 'right', label: 'In 2', title: 'Input 2 only, centred' },
] as const;

type RecorderShellProps = {
  /** When true the shell is hosted inside another tab (Valeton editor) — it
   *  sizes to its host panel and skips global keyboard shortcuts. Mirrors the
   *  Metronome's `embedded` contract. */
  embedded?: boolean;
  /** Where the live camera preview floats. The host passes an overlay layer
   *  that stays visible across its views (pedal chain, drum machine), so the
   *  framing is visible whatever you're playing along to. Falls back to the
   *  top of the panel itself. */
  previewHost?: HTMLElement | null;
};

export const RecorderShell = ({ embedded = false, previewHost = null }: RecorderShellProps) => {
  const engine = useRecorderEngine();
  const fx = useFx();
  const [fxOpen, setFxOpen] = useState(false);
  const [saveNote, setSaveNote] = useState<string | null>(null);
  const fxInput = fx.status?.engine?.input ?? null;
  // Takes follow the FX engine: on → the processed interface signal is
  // recorded by the FX host, the WebView only adds camera + backing.
  useEffect(() => {
    engine.setFx({ active: fx.active, device: fxInput });
  }, [engine.setFx, fx.active, fxInput]);
  const [playing, setPlaying] = useState<Recording | null>(null);
  const [recordings, setRecordings] = useState<Recording[]>([]);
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
        fx: take.fx,
      });
      if (saved.note) setSaveNote(saved.note);
      setRecordings((prev) => [saved, ...prev]);
      setJustAddedId(saved.id);
      window.setTimeout(() => {
        setJustAddedId((id) => (id === saved.id ? null : id));
      }, 400);
    } catch (e) {
      setSaveError(String(e));
    }
  }, [engine]);

  // Agent surface — start/stop from the assistant / CLI, mirroring the
  // Metronome's `metronome:remote`. Only fires while this shell is mounted
  // (i.e. the Valeton tab has been opened); capture is inherently UI-bound.
  // Bound once (engine + save read through refs) so there's no unsubscribe
  // gap on re-render; every payload is acked with the resulting phase so
  // Rust stops re-emitting, and re-emits are deduped by `ack_id`.
  const engineRef = useRef(engine);
  const stopAndSaveRef = useRef(stopAndSave);
  useLayoutEffect(() => {
    engineRef.current = engine;
    stopAndSaveRef.current = stopAndSave;
  });
  const lastAckRef = useRef<number | null>(null);
  useEffect(() => {
    const unlisten = listen<RecorderRemote>('recorder:remote', (e) => {
      const p = e.payload ?? {};
      const eng = engineRef.current;
      const ackId = typeof p.ack_id === 'number' ? p.ack_id : null;
      let recording = eng.phase === 'recording';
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

  const requestDelete = useCallback(
    (rec: Recording) => {
      // Favorites get a confirmation gate; plain takes delete immediately.
      if (rec.favorite) setPendingDelete(rec);
      else doDelete(rec);
    },
    [doDelete],
  );

  const recording = engine.phase === 'recording';
  const busy = recording || engine.phase === 'saving';
  const video = engine.mode === 'video';
  // While recording through FX, the divider meter follows the processed signal.
  const fxLevel = useFxMeter(fx.active && recording, 'out');
  const level = fx.active ? fxLevel : engine.level;

  // Release the camera once its preview can't be seen (host tab switched
  // away). An in-flight take keeps it — `closePreview` no-ops while recording.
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

  const preview = video && engine.preview && (
    <CameraPreview
      stream={engine.preview}
      recording={recording}
      clock={formatClock(engine.elapsedMs)}
      onClose={() => engine.setMode('audio')}
    />
  );

  return (
    <div
      ref={rootRef}
      className="recorder-face flex h-full w-full flex-col p-3"
      data-embedded={embedded}
    >
      {preview &&
        (previewHost ? (
          createPortal(<div className="recorder-cam-float">{preview}</div>, previewHost)
        ) : (
          <div className="mb-2 aspect-video shrink-0">{preview}</div>
        ))}
      {/* List zone — sits on top so the transport controls anchor the bottom */}
      <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto">
        {recordings.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-1.5 text-center">
            {video ? (
              <VideoIcon size={20} className="t-tertiary" />
            ) : (
              <MicIcon size={20} className="t-tertiary" />
            )}
            <p className="t-tertiary text-meta">
              No takes yet — hit Record to capture {video ? 'a video' : 'one'}.
            </p>
          </div>
        ) : (
          <div className="flex flex-col gap-0.5">
            {recordings.map((rec) => (
              <RecordingRow
                key={rec.id}
                rec={rec}
                justAdded={rec.id === justAddedId}
                onRename={(name) => rename(rec.id, name)}
                onToggleFavorite={() => toggleFavorite(rec)}
                onReveal={() => void revealFile(rec.file_path)}
                onPlayVideo={() => setPlaying(rec)}
                onDelete={() => requestDelete(rec)}
              />
            ))}
          </div>
        )}
      </div>

      {/* Divider doubles as the live level meter — while recording its accent
          fill tracks the input level, so the transport strip stays slim with no
          dedicated meter row. */}
      <div
        className="recorder-divider my-2 shrink-0"
        data-recording={recording || undefined}
        aria-hidden
      >
        <span
          className="recorder-meter-fill"
          style={{ width: recording ? `${Math.round(Math.min(1, level) * 100)}%` : '0%' }}
        />
      </div>

      {/* Transport zone — a slim 25px strip anchored at the bottom */}
      <div className="recorder-transport shrink-0">
        {!recording && engine.phase === 'denied' && (
          <p className="t-secondary text-meta leading-relaxed mb-2">
            {video ? 'Camera or microphone' : 'Microphone'} blocked. Allow Stash in macOS System
            Settings → Privacy &amp; Security → {video ? 'Camera and Microphone' : 'Microphone'},
            then try again.
          </p>
        )}
        {!recording && engine.phase === 'error' && engine.error && (
          <p className="t-secondary text-meta leading-relaxed mb-2">{engine.error}</p>
        )}
        {saveError && (
          <p className="t-secondary text-meta leading-relaxed mb-2">Couldn't save: {saveError}</p>
        )}
        {saveNote && <p className="t-secondary text-meta leading-relaxed mb-2">{saveNote}</p>}

        <div className="grid grid-cols-3 items-center h-[25px]">
          {/* Left: input + camera pickers (idle) / recording badge */}
          <div className="justify-self-start flex items-center">
            {busy ? (
              <div className="flex items-center gap-2 t-secondary text-meta uppercase tracking-wider">
                <span className="recorder-rec-dot" aria-hidden />
                {recording ? `Rec${video ? ' · Video' : ''}${fx.active ? ' · FX' : ''}` : 'Saving'}
              </div>
            ) : (
              <>
                {!fx.active && engine.devices.length > 0 && (
                  // Pointer-down unlocks real device labels on first explicit
                  // intent (see `ensureLabels`) — so the source can be chosen
                  // before recording, not only mid-take.
                  <span onPointerDownCapture={() => void engine.ensureLabels('audio')}>
                    <Select
                      label="Audio input"
                      icon={<MicIcon size={16} />}
                      value={engine.deviceId ?? engine.devices[0]?.value ?? ''}
                      onChange={engine.setDevice}
                      options={engine.devices}
                      placement="auto"
                      footer={
                        // Every capture-source setting lives under the input
                        // list, so the transport row stays uncluttered.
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
                )}
                <span onPointerDownCapture={() => void engine.ensureLabels('video')}>
                  <Select
                    label="Camera"
                    icon={
                      <VideoIcon
                        size={16}
                        className={video ? 'text-[var(--stash-accent)]' : undefined}
                      />
                    }
                    value={video ? (engine.cameraId ?? engine.cameras[0]?.value ?? AUDIO_ONLY) : AUDIO_ONLY}
                    onChange={pickCamera}
                    options={cameraOptions}
                    placement="auto"
                  />
                </span>
                <IconButton
                  title={fx.active ? `Plugin FX on · ${fxInput ?? 'interface'}` : 'Plugin FX (VST3 / AU)'}
                  active={fx.active}
                  onClick={() => setFxOpen(true)}
                >
                  <SlidersIcon size={16} className={fx.active ? 'text-[var(--stash-accent)]' : undefined} />
                </IconButton>
              </>
            )}
          </div>

          {/* Center: round record / stop button */}
          <button
            type="button"
            onClick={() => (recording ? void stopAndSave() : void engine.start())}
            disabled={engine.phase === 'saving'}
            className={`recorder-record-btn ring-focus justify-self-center ${
              recording ? 'is-recording' : ''
            }`}
            aria-label={recording ? 'Stop and save' : video ? 'Record video' : 'Record'}
            data-testid={recording ? 'recorder-stop' : 'recorder-record'}
          >
            <span className="recorder-record-glyph" aria-hidden />
          </button>

          {/* Right: elapsed clock while recording */}
          <div className="justify-self-end">
            {recording && (
              <span className="t-primary tabular-nums text-body">
                {formatClock(engine.elapsedMs)}
              </span>
            )}
          </div>
        </div>
      </div>

      {createPortal(
        <FxPanel open={fxOpen} onClose={() => setFxOpen(false)} fx={fx} recording={busy} />,
        document.body,
      )}

      {playing && <VideoPlayer src={playing.file_path} onClose={() => setPlaying(null)} />}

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
