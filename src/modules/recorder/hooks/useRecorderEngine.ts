import { useCallback, useEffect, useRef, useState } from 'react';
import { getBackingBus } from '../../../shared/audio/backingBus';
import { resumeSharedAudioContext } from '../../../shared/audio/sharedAudioContext';
import { useSharedAudioHold } from '../../../shared/audio/useSharedAudioHold';
import { shortDeviceLabel } from '../../../shared/util/deviceLabel';
import { fxRecordStart, recorderAbort, recorderBegin, recorderChunk } from '../api';
import {
  AUDIO_BITRATE,
  BACKING_PREF_KEY,
  CAMERA_PREF_KEY,
  CHANNEL_PREF_KEY,
  CHUNK_MS,
  GAIN_DEFAULT,
  GAIN_MAX,
  GAIN_MIN,
  GAIN_PREF_KEY,
  MIC_PREF_KEY,
  MODE_PREF_KEY,
  VIDEO_BITRATE,
  pickRecordFormat,
  type InputChannel,
  type RecordMode,
} from '../recorder.constants';

export type RecorderPhase = 'idle' | 'recording' | 'saving' | 'denied' | 'error';

/** A take that has been fully streamed to disk and is ready to be indexed
 *  with `recorderFinish`. */
export type CapturedTake = {
  takeId: string;
  durationMs: number;
  /** Human label of the input the take was captured on, when known. */
  device: string | null;
  hasVideo: boolean;
  /** Present when the audio came from the plugin FX host. */
  fx?: { web_start_ms: number; web_has_audio: boolean };
};

/** Plugin FX capture: the FX host owns the interface input, so the WebView
 *  records only the camera and (optionally) the backing bus. */
export type FxCapture = { active: boolean; device: string | null };

export type DeviceOption = { value: string; label: string };

const read = (key: string): string | null => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};

const write = (key: string, value: string | null): void => {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    /* storage may be unavailable — silently skip */
  }
};

/** Clamp an arbitrary number into the supported gain range, falling back to
 *  unity for NaN / non-finite input. */
const clampGain = (g: number): number =>
  Number.isFinite(g) ? Math.min(GAIN_MAX, Math.max(GAIN_MIN, g)) : GAIN_DEFAULT;

const readSavedGain = (): number => {
  const raw = read(GAIN_PREF_KEY);
  return raw === null ? GAIN_DEFAULT : clampGain(parseFloat(raw));
};

/** Placeholder ids (`__audioinput_0`) stand in for devices whose real id is
 *  hidden until permission is granted — never pass them as a constraint. */
const realId = (id: string | null): string | null => (id && !id.startsWith('__') ? id : null);

const readSavedMode = (): RecordMode => (read(MODE_PREF_KEY) === 'video' ? 'video' : 'audio');

const readSavedChannel = (): InputChannel => {
  const v = read(CHANNEL_PREF_KEY);
  return v === 'left' || v === 'right' ? v : 'stereo';
};

/** Raw-capture audio constraints. The browser defaults — echo cancellation,
 *  noise suppression and auto-gain — are tuned for VoIP and in WKWebView they
 *  noticeably duck and dull the signal, which is exactly the "records too
 *  quiet" complaint. We want the full, unprocessed interface level; the in-app
 *  gain stage is the only thing allowed to scale it. Stereo + 48 kHz so an
 *  audio interface isn't folded down to a mono 44.1 kHz voice path. */
const RAW_AUDIO_CONSTRAINTS: MediaTrackConstraints = {
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: false,
  channelCount: { ideal: 2 },
  sampleRate: { ideal: 48_000 },
};

/** 1080p30 is the sweet spot for quick takes: what Continuity Camera and most
 *  webcams deliver natively, and light enough to encode in real time. */
const VIDEO_CONSTRAINTS: MediaTrackConstraints = {
  width: { ideal: 1920 },
  height: { ideal: 1080 },
  frameRate: { ideal: 30 },
};

/** Normalized [0..1] loudness from an `AnalyserNode` — simple RMS, enough for
 *  a visual level meter while recording. */
const readLevel = (analyser: AnalyserNode, buf: Uint8Array): number => {
  analyser.getByteTimeDomainData(buf);
  let sumSq = 0;
  for (let i = 0; i < buf.length; i++) {
    const v = (buf[i] - 128) / 128;
    sumSq += v * v;
  }
  return Math.min(1, Math.sqrt(sumSq / buf.length) * 2.5);
};

/** How late the player's input lands relative to the backing they heard:
 *  the click leaves the speakers `outputLatency` after it is scheduled, and the
 *  answering note reaches the graph `inputLatency` after it is played. Delaying
 *  the backing feed into the take by the sum lines both up on the timeline. */
const roundTripLatency = (ctx: AudioContext, track: MediaStreamTrack | undefined): number => {
  const out = (ctx.outputLatency || 0) + (ctx.baseLatency || 0);
  const settings = (track?.getSettings?.() ?? {}) as MediaTrackSettings & { latency?: number };
  const inp = typeof settings.latency === 'number' ? settings.latency : 0;
  return Math.min(0.5, Math.max(0, out + inp));
};

/** In FX mode the input never passes through WebAudio, so only the speaker
 *  side matters: the player hears the backing `outputLatency` after it is
 *  scheduled, and the FX host timestamps the guitar at the moment it arrives. */
const outputLatency = (ctx: AudioContext): number =>
  Math.min(0.5, Math.max(0, (ctx.outputLatency || 0) + (ctx.baseLatency || 0)));

const wallClockMs = (): number => performance.timeOrigin + performance.now();

const isPermissionError = (e: unknown): boolean => {
  const name = (e as DOMException | undefined)?.name;
  return name === 'NotAllowedError' || name === 'SecurityError';
};

/**
 * Capture state machine for the embedded Recorder panel: audio-only takes or
 * quick video takes (camera / iPhone Continuity Camera + the audio interface).
 *
 * - Audio graph: input → [channel pick] → gain → { analyser, take }, plus an
 *   optional latency-compensated tap of the shared backing bus (Metronome /
 *   Drums) into the take. Nothing reaches the speakers, so no feedback.
 * - Encoded chunks are streamed to Rust every `CHUNK_MS` (`recorderChunk`), so
 *   long takes never pile up in WebView memory or hit an IPC size cap.
 * - The camera stays open between takes while the preview is on, so framing
 *   is visible before hitting Record.
 */
export const useRecorderEngine = () => {
  const [phase, setPhase] = useState<RecorderPhase>('idle');
  useSharedAudioHold('recorder', phase === 'recording');
  const [elapsedMs, setElapsedMs] = useState(0);
  const [level, setLevel] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [devices, setDevices] = useState<DeviceOption[]>([]);
  const [cameras, setCameras] = useState<DeviceOption[]>([]);
  const [deviceId, setDeviceId] = useState<string | null>(read(MIC_PREF_KEY));
  const [cameraId, setCameraId] = useState<string | null>(read(CAMERA_PREF_KEY));
  const [gain, setGainState] = useState<number>(readSavedGain());
  const [mode, setModeState] = useState<RecordMode>(readSavedMode());
  const [channel, setChannelState] = useState<InputChannel>(readSavedChannel());
  const [backing, setBackingState] = useState<boolean>(read(BACKING_PREF_KEY) !== '0');
  const [preview, setPreview] = useState<MediaStream | null>(null);

  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const streamRef = useRef<MediaStream | null>(null);
  const cameraRef = useRef<MediaStream | null>(null);
  const recordStreamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const takeIdRef = useRef<string | null>(null);
  const writeChainRef = useRef<Promise<void>>(Promise.resolve());
  const writeErrorRef = useRef<unknown>(null);
  const startedAtRef = useRef(0);
  const rafRef = useRef<number | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  // Undo steps for every node / edge we added — run on teardown. The shared
  // context and the backing bus itself are never closed / disconnected.
  const cleanupRef = useRef<Array<() => void>>([]);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const gainNodeRef = useRef<GainNode | null>(null);
  // Mirrors of state read inside `start` / remote handlers without re-creating
  // the callbacks on every nudge.
  const gainRef = useRef(gain);
  const settingsRef = useRef({ mode, channel, backing, deviceId, cameraId });
  settingsRef.current = { mode, channel, backing, deviceId, cameraId };
  const deviceLabelRef = useRef<string | null>(null);
  const fxRef = useRef<FxCapture>({ active: false, device: null });
  // Per-take FX bookkeeping: set when the take is routed through the FX host.
  const fxTakeRef = useRef<{ webStartMs: number; webHasAudio: boolean } | null>(null);
  const probedRef = useRef<Set<'audio' | 'video'>>(new Set());

  const refreshDevices = useCallback(async () => {
    try {
      const all = await navigator.mediaDevices.enumerateDevices();
      const pick = (kind: MediaDeviceKind, fallback: string) =>
        all
          .filter((d) => d.kind === kind)
          .map((d, i) => ({
            value: d.deviceId || `__${kind}_${i}`,
            label: d.label ? shortDeviceLabel(d.label) : `${fallback} ${i + 1}`,
          }));
      setDevices(pick('audioinput', 'Input'));
      setCameras(pick('videoinput', 'Camera'));
    } catch {
      /* enumeration unavailable — pickers stay empty, defaults still work */
    }
  }, []);

  /** Device *labels* are hidden by the browser until permission is granted —
   *  so before the first take the pickers can only show generic names. This
   *  grabs a throwaway stream to unlock real labels so the user can pick
   *  their interface / camera *before* hitting Record. Only on explicit
   *  intent (opening a picker), never on tab open. */
  const ensureLabels = useCallback(
    async (kind: 'audio' | 'video' = 'audio') => {
      if (probedRef.current.has(kind)) return;
      // A live camera stream already unlocked the video labels.
      if (kind === 'video' && cameraRef.current) return;
      probedRef.current.add(kind);
      const nav = globalThis.navigator;
      if (!nav?.mediaDevices?.getUserMedia) return;
      try {
        const probe = await nav.mediaDevices.getUserMedia({ [kind]: true });
        probe.getTracks().forEach((t) => t.stop());
        await refreshDevices();
      } catch {
        // Denied / unavailable — keep generic labels; Record surfaces the
        // permission state with its own messaging.
        probedRef.current.delete(kind);
      }
    },
    [refreshDevices],
  );

  // Enumerate on mount (and whenever a device is plugged / unplugged — an
  // iPhone joining as Continuity Camera shows up here). If the mic was already
  // granted in a past session, silently unlock labels.
  useEffect(() => {
    void refreshDevices();
    const md = globalThis.navigator?.mediaDevices;
    const onChange = () => void refreshDevices();
    md?.addEventListener?.('devicechange', onChange);
    const perms = (globalThis.navigator as Navigator | undefined)?.permissions;
    perms
      ?.query?.({ name: 'microphone' as PermissionName })
      .then((status) => {
        if (status.state === 'granted') void ensureLabels('audio');
      })
      .catch(() => {
        /* permissions API unsupported (e.g. WKWebView) */
      });
    return () => md?.removeEventListener?.('devicechange', onChange);
  }, [refreshDevices, ensureLabels]);

  const stopMeter = () => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  };

  /** Release the audio capture graph + recorder. The camera preview is
   *  separate (`closePreview`) so it can stay up between takes. */
  const teardown = useCallback(() => {
    stopMeter();
    const rec = recorderRef.current;
    if (rec && rec.state !== 'inactive') {
      rec.ondataavailable = null;
      rec.onstop = null;
      try {
        rec.stop();
      } catch {
        /* already stopped */
      }
    }
    recorderRef.current = null;
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    recordStreamRef.current?.getAudioTracks().forEach((t) => t.stop());
    recordStreamRef.current = null;
    cleanupRef.current.forEach((undo) => undo());
    cleanupRef.current = [];
    audioCtxRef.current = null;
    analyserRef.current = null;
    gainNodeRef.current = null;
  }, []);

  const closePreview = useCallback(() => {
    if (phaseRef.current === 'recording') return;
    cameraRef.current?.getTracks().forEach((t) => t.stop());
    cameraRef.current = null;
    setPreview(null);
  }, []);

  /** Open (or reuse) the camera stream. Throws getUserMedia errors. */
  const openCamera = useCallback(async (): Promise<MediaStream> => {
    const live = cameraRef.current;
    if (live && live.getVideoTracks().some((t) => t.readyState === 'live')) return live;
    const nav = globalThis.navigator;
    if (!nav?.mediaDevices?.getUserMedia) throw new Error('Camera is unavailable here.');
    const wanted = realId(settingsRef.current.cameraId);
    let stream: MediaStream;
    try {
      stream = await nav.mediaDevices.getUserMedia({
        video: wanted ? { ...VIDEO_CONSTRAINTS, deviceId: { exact: wanted } } : VIDEO_CONSTRAINTS,
      });
    } catch (e) {
      const name = (e as DOMException | undefined)?.name;
      // Saved camera vanished (iPhone walked away) — fall back to the default.
      if (!wanted || (name !== 'OverconstrainedError' && name !== 'NotFoundError')) throw e;
      write(CAMERA_PREF_KEY, null);
      stream = await nav.mediaDevices.getUserMedia({ video: VIDEO_CONSTRAINTS });
    }
    const resolved = stream.getVideoTracks()[0]?.getSettings?.().deviceId;
    if (resolved) setCameraId(resolved);
    cameraRef.current = stream;
    setPreview(stream);
    void refreshDevices();
    return stream;
  }, [refreshDevices]);

  const openPreview = useCallback(async () => {
    setError(null);
    try {
      await openCamera();
      if (phaseRef.current === 'denied' || phaseRef.current === 'error') setPhase('idle');
    } catch (e) {
      if (isPermissionError(e)) setPhase('denied');
      else {
        setError((e as Error)?.message ?? String(e));
        setPhase('error');
      }
    }
  }, [openCamera]);

  // Never leave the camera light on behind a hidden window.
  useEffect(() => {
    const onVis = () => {
      if (document.visibilityState === 'hidden') closePreview();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, [closePreview]);

  const abortTake = useCallback(() => {
    const id = takeIdRef.current;
    takeIdRef.current = null;
    if (id) void recorderAbort(id).catch(() => {});
  }, []);

  // Unmount: drop an in-flight take (it can't be finished without the UI) and
  // release every device.
  useEffect(
    () => () => {
      teardown();
      abortTake();
      cameraRef.current?.getTracks().forEach((t) => t.stop());
      cameraRef.current = null;
    },
    [teardown, abortTake],
  );

  const setDevice = useCallback((id: string) => {
    setDeviceId(id);
    write(MIC_PREF_KEY, id);
  }, []);

  /** Switch camera. With the preview up, re-open on the new device right away
   *  so the framing follows the pick. Locked while recording. */
  const setCamera = useCallback(
    (id: string) => {
      if (phaseRef.current === 'recording') return;
      setCameraId(id);
      write(CAMERA_PREF_KEY, id);
      settingsRef.current = { ...settingsRef.current, cameraId: id };
      if (cameraRef.current) {
        cameraRef.current.getTracks().forEach((t) => t.stop());
        cameraRef.current = null;
        void openPreview();
      }
    },
    [openPreview],
  );

  /** Locked while recording — a take can't change shape mid-stream. Leaving
   *  video mode releases the camera. */
  const setMode = useCallback(
    (next: RecordMode) => {
      if (phaseRef.current === 'recording') return;
      setModeState(next);
      write(MODE_PREF_KEY, next);
      settingsRef.current = { ...settingsRef.current, mode: next };
      if (next === 'audio') closePreview();
    },
    [closePreview],
  );

  /** Applies to the next take (the graph is built at start). */
  const setChannel = useCallback((next: InputChannel) => {
    setChannelState(next);
    write(CHANNEL_PREF_KEY, next);
    settingsRef.current = { ...settingsRef.current, channel: next };
  }, []);

  const setBacking = useCallback((on: boolean) => {
    setBackingState(on);
    write(BACKING_PREF_KEY, on ? '1' : '0');
    settingsRef.current = { ...settingsRef.current, backing: on };
  }, []);

  /** Set the input gain. Applies live to an in-flight take (meter and captured
   *  signal track the slider immediately) and persists for the next. */
  const setGain = useCallback((next: number) => {
    const g = clampGain(next);
    gainRef.current = g;
    setGainState(g);
    write(GAIN_PREF_KEY, String(g));
    const node = gainNodeRef.current;
    if (node && audioCtxRef.current) {
      // Short ramp instead of a hard set — avoids a zipper click while dragging.
      node.gain.setTargetAtTime(g, audioCtxRef.current.currentTime, 0.015);
    }
  }, []);

  const fail = useCallback(
    (e: unknown) => {
      if (isPermissionError(e)) setPhase('denied');
      else {
        setError((e as Error)?.message ?? String(e));
        setPhase('error');
      }
      teardown();
      abortTake();
    },
    [teardown, abortTake],
  );

  /** Route the next takes through the plugin FX host (or back to WebAudio). */
  const setFx = useCallback((fx: FxCapture) => {
    fxRef.current = fx;
  }, []);

  /** FX take: the FX host records the processed interface input; the WebView
   *  only captures what the host can't — camera video and the backing bus. */
  const startFx = useCallback(async () => {
    const { mode: takeMode, backing: withBacking } = settingsRef.current;
    let camera: MediaStream | null = null;
    let tracks: MediaStreamTrack[] = [];
    try {
      if (takeMode === 'video') camera = await openCamera();
      const ctx = resumeSharedAudioContext();
      const cleanup: Array<() => void> = [];
      cleanupRef.current = cleanup;
      audioCtxRef.current = ctx;
      if (withBacking) {
        const bus = getBackingBus(ctx);
        const delay = ctx.createDelay(1);
        cleanup.push(() => delay.disconnect());
        delay.delayTime.value = outputLatency(ctx);
        const dest = ctx.createMediaStreamDestination();
        cleanup.push(() => dest.disconnect());
        bus.connect(delay);
        cleanup.push(() => bus.disconnect(delay));
        delay.connect(dest);
        recordStreamRef.current = dest.stream;
        tracks = dest.stream.getAudioTracks();
      }
      tracks = [...(camera?.getVideoTracks() ?? []), ...tracks];
    } catch (e) {
      return fail(e);
    }
    const webHasAudio = withBacking;
    const fmt = tracks.length > 0 ? pickRecordFormat(takeMode) : { mime: '', ext: 'wav' };
    try {
      takeIdRef.current = await recorderBegin(fmt.ext);
      await fxRecordStart(takeIdRef.current);
    } catch (e) {
      return fail(e);
    }
    const takeId = takeIdRef.current;
    fxTakeRef.current = { webStartMs: 0, webHasAudio };
    deviceLabelRef.current = fxRef.current.device;
    writeChainRef.current = Promise.resolve();
    writeErrorRef.current = null;
    if (tracks.length > 0) {
      try {
        const opts: MediaRecorderOptions = { audioBitsPerSecond: AUDIO_BITRATE };
        if (fmt.mime) opts.mimeType = fmt.mime;
        if (takeMode === 'video') opts.videoBitsPerSecond = VIDEO_BITRATE;
        const rec = new MediaRecorder(new MediaStream(tracks), opts);
        rec.onstart = () => {
          if (fxTakeRef.current) fxTakeRef.current.webStartMs = wallClockMs();
        };
        rec.ondataavailable = (e) => {
          if (!e.data || e.data.size === 0) return;
          const blob = e.data;
          writeChainRef.current = writeChainRef.current
            .then(() => blob.arrayBuffer())
            .then((buf) => recorderChunk(takeId, new Uint8Array(buf)))
            .catch((err) => {
              writeErrorRef.current ??= err;
            });
        };
        rec.start(CHUNK_MS);
        recorderRef.current = rec;
      } catch (e) {
        return fail(e);
      }
    }
    startedAtRef.current = performance.now();
    setElapsedMs(0);
    setLevel(0);
    setPhase('recording');
    // Level comes from the FX host's meter; only the clock ticks here.
    const tick = () => {
      setElapsedMs(performance.now() - startedAtRef.current);
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
  }, [fail, openCamera]);

  const start = useCallback(async () => {
    if (phaseRef.current === 'recording' || phaseRef.current === 'saving') return;
    setError(null);
    fxTakeRef.current = null;
    if (fxRef.current.active) return startFx();
    const nav = globalThis.navigator;
    if (!nav?.mediaDevices?.getUserMedia) {
      setError('Audio input is unavailable in this environment.');
      setPhase('error');
      return;
    }
    const { mode: takeMode, channel: ch, backing: withBacking } = settingsRef.current;
    const wanted = realId(settingsRef.current.deviceId);

    // 1. Inputs. Camera first so its permission prompt (if any) comes before
    //    the clock starts.
    let camera: MediaStream | null = null;
    let stream: MediaStream;
    try {
      if (takeMode === 'video') camera = await openCamera();
      try {
        stream = await nav.mediaDevices.getUserMedia({
          audio: wanted
            ? { ...RAW_AUDIO_CONSTRAINTS, deviceId: { exact: wanted } }
            : RAW_AUDIO_CONSTRAINTS,
        });
      } catch (e) {
        const name = (e as DOMException | undefined)?.name;
        // Saved input vanished — retry on whatever the system default is.
        if (!wanted || (name !== 'OverconstrainedError' && name !== 'NotFoundError')) throw e;
        write(MIC_PREF_KEY, null);
        stream = await nav.mediaDevices.getUserMedia({ audio: RAW_AUDIO_CONSTRAINTS });
      }
    } catch (e) {
      return fail(e);
    }
    streamRef.current = stream;
    const track = stream.getAudioTracks()[0];
    const resolvedId = track?.getSettings?.().deviceId ?? null;
    deviceLabelRef.current = track?.label || null;
    if (resolvedId) setDeviceId(resolvedId);

    // 2. Graph on the *shared* context — a private context would drag the
    //    device sample rate around and stutter a running metronome.
    let takeStream: MediaStream;
    try {
      const ctx = resumeSharedAudioContext();
      // Registered up front so a throw mid-build still unwinds what exists.
      const cleanup: Array<() => void> = [];
      cleanupRef.current = cleanup;
      const own = <T extends AudioNode>(n: T): T => {
        cleanup.push(() => n.disconnect());
        return n;
      };
      const src = own(ctx.createMediaStreamSource(stream));
      const gainNode = own(ctx.createGain());
      gainNode.gain.value = gainRef.current;
      if (ch === 'stereo') {
        src.connect(gainNode);
      } else {
        // One input of a stereo interface → mono, centred: a single splitter
        // output into a mono gain is up-mixed to both channels downstream.
        const split = own(ctx.createChannelSplitter(2));
        gainNode.channelCount = 1;
        gainNode.channelCountMode = 'explicit';
        src.connect(split);
        split.connect(gainNode, ch === 'left' ? 0 : 1);
      }
      const analyser = own(ctx.createAnalyser());
      analyser.fftSize = 512;
      const dest = own(ctx.createMediaStreamDestination());
      gainNode.connect(analyser);
      gainNode.connect(dest);
      if (withBacking) {
        // Backing (click / drums) → delay → take. Only our own edge out of
        // the bus is removed on teardown; the bus keeps feeding the speakers.
        const bus = getBackingBus(ctx);
        const delay = own(ctx.createDelay(1));
        delay.delayTime.value = roundTripLatency(ctx, track);
        bus.connect(delay);
        cleanup.push(() => bus.disconnect(delay));
        delay.connect(dest);
      }
      audioCtxRef.current = ctx;
      analyserRef.current = analyser;
      gainNodeRef.current = gainNode;
      recordStreamRef.current = dest.stream;
      takeStream = new MediaStream([
        ...(camera?.getVideoTracks() ?? []),
        ...dest.stream.getAudioTracks(),
      ]);
    } catch (e) {
      return fail(e);
    }

    // 3. Open the take on disk, then start encoding into it.
    const fmt = pickRecordFormat(takeMode);
    try {
      takeIdRef.current = await recorderBegin(fmt.ext);
    } catch (e) {
      return fail(e);
    }
    const takeId = takeIdRef.current;
    writeChainRef.current = Promise.resolve();
    writeErrorRef.current = null;
    try {
      const opts: MediaRecorderOptions = { audioBitsPerSecond: AUDIO_BITRATE };
      if (fmt.mime) opts.mimeType = fmt.mime;
      if (takeMode === 'video') opts.videoBitsPerSecond = VIDEO_BITRATE;
      const rec = new MediaRecorder(takeStream, opts);
      rec.ondataavailable = (e) => {
        if (!e.data || e.data.size === 0) return;
        const blob = e.data;
        // Serialised so chunks land on disk in order.
        writeChainRef.current = writeChainRef.current
          .then(() => blob.arrayBuffer())
          .then((buf) => recorderChunk(takeId, new Uint8Array(buf)))
          .catch((err) => {
            writeErrorRef.current ??= err;
          });
      };
      rec.start(CHUNK_MS);
      recorderRef.current = rec;
    } catch (e) {
      return fail(e);
    }

    // Now that permission is granted, labels resolve — refresh the pickers.
    void refreshDevices();

    startedAtRef.current = performance.now();
    setElapsedMs(0);
    setLevel(0);
    setPhase('recording');

    const buf = new Uint8Array(analyserRef.current!.fftSize);
    const tick = () => {
      setElapsedMs(performance.now() - startedAtRef.current);
      if (analyserRef.current) setLevel(readLevel(analyserRef.current, buf));
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
  }, [fail, openCamera, refreshDevices, startFx]);

  /** Stops the recorder, waits for every chunk to hit disk and resolves the
   *  take (null if nothing was recorded). The caller indexes it via
   *  `recorderFinish`. Throws when a chunk failed to write. */
  const stop = useCallback(async (): Promise<CapturedTake | null> => {
    const rec = recorderRef.current;
    const takeId = takeIdRef.current;
    const fxTake = fxTakeRef.current;
    fxTakeRef.current = null;
    if (fxTake && takeId && !rec && phaseRef.current === 'recording') {
      // Pure FX take (audio only, no backing): nothing to drain on this side.
      setPhase('saving');
      stopMeter();
      const durationMs = Math.max(0, Math.round(performance.now() - startedAtRef.current));
      teardown();
      setElapsedMs(0);
      takeIdRef.current = null;
      setPhase('idle');
      return {
        takeId,
        durationMs,
        device: deviceLabelRef.current,
        hasVideo: false,
        fx: { web_start_ms: 0, web_has_audio: false },
      };
    }
    if (!rec || rec.state === 'inactive' || !takeId) {
      teardown();
      abortTake();
      setPhase('idle');
      return null;
    }
    setPhase('saving');
    stopMeter();
    const durationMs = Math.max(0, Math.round(performance.now() - startedAtRef.current));
    const stopped = new Promise<void>((resolve) => {
      rec.onstop = () => resolve();
    });
    rec.stop();
    await stopped;
    // `onstop` fires after the final `dataavailable`, so the chain is complete.
    await writeChainRef.current;
    const device = deviceLabelRef.current;
    const hasVideo = rec.stream.getVideoTracks().length > 0;
    recorderRef.current = null;
    teardown();
    setElapsedMs(0);
    setLevel(0);
    const writeError = writeErrorRef.current;
    if (writeError) {
      abortTake();
      setPhase('idle');
      throw writeError instanceof Error ? writeError : new Error(String(writeError));
    }
    takeIdRef.current = null;
    setPhase('idle');
    const fx = fxTake
      ? { web_start_ms: fxTake.webStartMs, web_has_audio: fxTake.webHasAudio }
      : undefined;
    return { takeId, durationMs, device, hasVideo, fx };
  }, [teardown, abortTake]);

  const reset = useCallback(() => {
    teardown();
    abortTake();
    setPhase('idle');
    setError(null);
    setElapsedMs(0);
    setLevel(0);
  }, [teardown, abortTake]);

  return {
    phase,
    elapsedMs,
    level,
    error,
    devices,
    deviceId,
    setDevice,
    cameras,
    cameraId,
    setCamera,
    mode,
    setMode,
    channel,
    setChannel,
    backing,
    setBacking,
    preview,
    openPreview,
    closePreview,
    gain,
    setGain,
    ensureLabels,
    setFx,
    start,
    stop,
    reset,
  };
};
