import { useCallback, useEffect, useRef, useState } from 'react';
import { getBackingBus } from '../../../shared/audio/backingBus';
import { resumeSharedAudioContext } from '../../../shared/audio/sharedAudioContext';
import { getSessionTempo } from '../../../shared/audio/sessionTempo';
import { useSharedAudioHold } from '../../../shared/audio/useSharedAudioHold';
import { shortDeviceLabel } from '../../../shared/util/deviceLabel';
import {
  fxRecordStart,
  recorderAbort,
  recorderBegin,
  recorderChunk,
  recorderSetCaptureActive,
} from '../api';
import { scheduleBacking, type BackingVoice } from '../backingAudio';
import { beatTime, planCountIn, scheduleCountIn } from '../countIn';
import {
  AUDIO_BITRATE,
  AUTO_TRIM_PREF_KEY,
  BACKING_PREF_KEY,
  CAMERA_LABEL_PREF_KEY,
  CAMERA_PREF_KEY,
  CHANNEL_PREF_KEY,
  CHUNK_MS,
  COUNT_IN_MAX_BARS,
  COUNT_IN_PREF_KEY,
  GAIN_DEFAULT,
  GAIN_MAX,
  GAIN_MIN,
  GAIN_PREF_KEY,
  MIC_PREF_KEY,
  MODE_PREF_KEY,
  REF_AUDIO_BITRATE,
  VIDEO_BITRATE,
  pickRecordFormat,
  type InputChannel,
  type RecordMode,
} from '../recorder.constants';
import { pickReferenceMic, resolveCamera } from '../recorder.utils';
import type { SessionBacking } from './useSessionTracks';

export type RecorderPhase = 'idle' | 'countin' | 'recording' | 'saving' | 'denied' | 'error';

/** The count-in click currently sounding. */
export type CountInBeat = {
  /** 0-based click index across the whole count-in. */
  index: number;
  /** Beats left in this bar, including this one ("4 3 2 1"). */
  remaining: number;
  /** First beat of a bar — accented. */
  downbeat: boolean;
  /** 1-based bar of the count-in, out of `bars`. */
  bar: number;
  bars: number;
};

/** A take that has been fully streamed to disk and is ready to be indexed
 *  with `recorderFinish`. */
export type CapturedTake = {
  takeId: string;
  durationMs: number;
  /** Human label of the input the take was captured on, when known. */
  device: string | null;
  hasVideo: boolean;
  /** Label of the camera that shot a video take (per-camera A/V calibration
   *  key); null for audio takes. */
  camera: string | null;
  /** Present when the audio came from the plugin FX host. */
  fx?: { web_start_ms: number; web_has_audio: boolean };
  /** Trim leading / trailing silence when indexing (setting at stop time). */
  autoTrim: boolean;
  /** Takes with a reference mic (camera / built-in mic beside the main
   *  input): reference start − main start (ms) — where the reference's
   *  t = 0 sits on the take's clock. */
  refSkewMs?: number;
  /** Session backing lanes played under the take: where their t = 0 sits on
   *  the take file's clock (ms), latency-compensated. Undefined when the
   *  session had no lanes. */
  backingAnchorMs?: number;
};

/** Reference-mic recorder running beside a take (auto-sync for video, the
 *  first-click compare for audio). */
type RefCapture = {
  /** Pending sidecar id for `recorderChunk`. */
  id: string;
  rec: MediaRecorder;
  stream: MediaStream;
  chain: Promise<void>;
  failed: boolean;
  /** `performance.now()` of `start()`, refined by the recorder's `start` event. */
  startedAt: number | null;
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
export const realId = (id: string | null): string | null => (id && !id.startsWith('__') ? id : null);

const readSavedMode = (): RecordMode => (read(MODE_PREF_KEY) === 'video' ? 'video' : 'audio');

const clampBars = (n: number): number =>
  Number.isFinite(n) ? Math.min(COUNT_IN_MAX_BARS, Math.max(0, Math.round(n))) : 0;

const readSavedCountIn = (): number => clampBars(parseInt(read(COUNT_IN_PREF_KEY) ?? '0', 10));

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
export const RAW_AUDIO_CONSTRAINTS: MediaTrackConstraints = {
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

/** The camera the user picked: its id and raw label (the label finds a
 *  Continuity Camera again when it comes back under a new id). Both null =
 *  the system default camera. */
type CameraPref = { id: string | null; label: string | null };

const readCameraPref = (): CameraPref => {
  const id = realId(read(CAMERA_PREF_KEY));
  return { id, label: id ? read(CAMERA_LABEL_PREF_KEY) : null };
};

/** How long a picked camera that isn't there yet may take to show up / wake
 *  (an iPhone Continuity Camera takes a few seconds) before falling back. */
const CAMERA_WAIT_MS = 6000;
/** Re-check cadence while waiting, on top of every `devicechange`. */
const CAMERA_RETRY_MS = 750;
/** getUserMedia failures that mean "not there / not ready yet". */
const CAMERA_NOT_READY = new Set(['OverconstrainedError', 'NotFoundError', 'NotReadableError', 'AbortError']);

const errorName = (e: unknown): string | undefined => (e as DOMException | undefined)?.name;

const abortError = (): Error => Object.assign(new Error('Camera open was cancelled.'), { name: 'AbortError' });

/** Resolves on the next `devicechange` or after `ms`, whichever is first. */
const deviceChangeOr = (md: MediaDevices, ms: number): Promise<void> =>
  new Promise((resolve) => {
    const done = () => {
      window.clearTimeout(timer);
      md.removeEventListener?.('devicechange', done);
      resolve();
    };
    const timer = window.setTimeout(done, Math.max(0, ms));
    md.addEventListener?.('devicechange', done);
  });

/** Open the picked camera. A picked camera that is missing or still waking
 *  (Continuity Camera) gets `CAMERA_WAIT_MS` to appear before this falls back
 *  to the system default — and then says so (`fallback`), so the caller
 *  never mistakes the built-in camera for the user's choice. */
const acquireCamera = async (
  md: MediaDevices,
  pref: CameraPref,
  opts: { stale: () => boolean; onWait: () => void },
): Promise<{ stream: MediaStream; fallback: boolean }> => {
  if (!pref.id && !pref.label) {
    return { stream: await md.getUserMedia({ video: VIDEO_CONSTRAINTS }), fallback: false };
  }
  const deadline = performance.now() + CAMERA_WAIT_MS;
  let waiting = false;
  for (;;) {
    const all = await md.enumerateDevices().catch(() => [] as MediaDeviceInfo[]);
    // Before the camera permission is granted the list has no ids / labels:
    // try the remembered id itself (granting it unlocks the list).
    const unlocked = all.some((d) => d.kind === 'videoinput' && d.label);
    const id = resolveCamera(all, pref) ?? (unlocked ? null : pref.id);
    if (id) {
      try {
        const stream = await md.getUserMedia({ video: { ...VIDEO_CONSTRAINTS, deviceId: { exact: id } } });
        return { stream, fallback: false };
      } catch (e) {
        if (!CAMERA_NOT_READY.has(errorName(e) ?? '')) throw e;
      }
    }
    if (opts.stale()) throw abortError();
    if (performance.now() >= deadline) break;
    if (!waiting) {
      waiting = true;
      opts.onWait();
    }
    await deviceChangeOr(md, Math.min(CAMERA_RETRY_MS, deadline - performance.now()));
    if (opts.stale()) throw abortError();
  }
  return { stream: await md.getUserMedia({ video: VIDEO_CONSTRAINTS }), fallback: true };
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
  return Math.min(0.5, Math.max(0, out + inputLatency(track)));
};

/** Input-side latency the capture track reports (s), 0 when unknown. */
const inputLatency = (track: MediaStreamTrack | undefined): number => {
  const settings = (track?.getSettings?.() ?? {}) as MediaTrackSettings & { latency?: number };
  return typeof settings.latency === 'number' && Number.isFinite(settings.latency)
    ? Math.min(0.5, Math.max(0, settings.latency))
    : 0;
};

/** Gap between starting the encoder and the backing's first sample when
 *  there's no count-in — the encoder is already rolling when it lands. */
const BACKING_LEAD_SEC = 0.15;

/** A context the idle-suspend / autoplay policy left suspended has a frozen
 *  clock — give `resume()` a moment before scheduling against it. */
const ensureRunning = async (ctx: AudioContext): Promise<void> => {
  if (ctx.state === 'running') return;
  await Promise.race([ctx.resume().catch(() => {}), new Promise((r) => window.setTimeout(r, 400))]);
};

/** In FX mode the input never passes through WebAudio, so only the speaker
 *  side matters: the player hears the backing `outputLatency` after it is
 *  scheduled, and the FX host timestamps the guitar at the moment it arrives. */
const outputLatency = (ctx: AudioContext): number =>
  Math.min(0.5, Math.max(0, (ctx.outputLatency || 0) + (ctx.baseLatency || 0)));

const wallClockMs = (): number => performance.timeOrigin + performance.now();

/** Gap between pressing Record (once armed) and the first count-in click, so
 *  the first one is never clipped by scheduling slack. */
const COUNT_IN_LEAD_SEC = 0.12;

/** Map a context time to the `performance.now()` at which it is heard.
 *  `getOutputTimestamp` already accounts for the output path; the fallback
 *  snapshot adds the reported output latency. */
const contextToPerf = (ctx: AudioContext): ((t: number) => number) => {
  const ts = ctx.getOutputTimestamp?.();
  if (ts && typeof ts.contextTime === 'number' && typeof ts.performanceTime === 'number' && ts.performanceTime > 0) {
    const { contextTime, performanceTime } = ts;
    return (t) => performanceTime + (t - contextTime) * 1000;
  }
  const ctxNow = ctx.currentTime;
  const perfNow = performance.now() + ((ctx.outputLatency || 0) + (ctx.baseLatency || 0)) * 1000;
  return (t) => perfNow + (t - ctxNow) * 1000;
};

export const isPermissionError = (e: unknown): boolean => {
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
  useSharedAudioHold('recorder', phase === 'recording' || phase === 'countin');
  // Hidden-popup safety: while a take is armed, rolling or draining to disk,
  // Rust keeps the popup ordered in (alpha 0 when "hidden") instead of
  // ordering it out, so WKWebView never throttles MediaRecorder / timers
  // mid-take. See `popup_ghost.rs`.
  const captureLive = phase === 'countin' || phase === 'recording' || phase === 'saving';
  // The phase rides along so Rust can broadcast count-in vs REC vs saving
  // (the screen fill light turns on at REC or count-in, off after Stop).
  const capturePhase = captureLive ? phase : 'idle';
  useEffect(() => {
    void recorderSetCaptureActive(captureLive, capturePhase).catch(() => {});
  }, [captureLive, capturePhase]);
  useEffect(() => () => void recorderSetCaptureActive(false, 'idle').catch(() => {}), []);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [level, setLevel] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [devices, setDevices] = useState<DeviceOption[]>([]);
  const [cameras, setCameras] = useState<DeviceOption[]>([]);
  const [deviceId, setDeviceId] = useState<string | null>(read(MIC_PREF_KEY));
  /** Camera actually live (or, with none open, the picked one) — what the
   *  picker and the floating preview show. The user's choice itself lives in
   *  `cameraPrefRef` and is only changed by `setCamera`. */
  const [cameraId, setCameraId] = useState<string | null>(() => readCameraPref().id);
  /** Why the preview isn't (yet) the picked camera: waiting for it to wake,
   *  or showing the default camera instead. */
  const [cameraNotice, setCameraNotice] = useState<string | null>(null);
  /** `performance.timeOrigin`-based epoch ms the take clock counts from — lets
   *  the floating window run its own clock instead of relaying ticks. */
  const [clockStartedAt, setClockStartedAt] = useState<number | null>(null);
  const [gain, setGainState] = useState<number>(readSavedGain());
  const [mode, setModeState] = useState<RecordMode>(readSavedMode());
  const [channel, setChannelState] = useState<InputChannel>(readSavedChannel());
  const [backing, setBackingState] = useState<boolean>(read(BACKING_PREF_KEY) !== '0');
  const [countIn, setCountInState] = useState<number>(readSavedCountIn());
  const [autoTrim, setAutoTrimState] = useState<boolean>(read(AUTO_TRIM_PREF_KEY) !== '0');
  const [countInBeat, setCountInBeat] = useState<CountInBeat | null>(null);
  const [preview, setPreview] = useState<MediaStream | null>(null);

  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  /** Set the phase and its ref together, so handlers firing before the next
   *  render (remote toggles, Stop during arming) see the transition. */
  const enter = (next: RecorderPhase) => {
    phaseRef.current = next;
    setPhase(next);
  };
  const capturing = () => phaseRef.current === 'recording' || phaseRef.current === 'countin';
  const streamRef = useRef<MediaStream | null>(null);
  const cameraRef = useRef<MediaStream | null>(null);
  const cameraPrefRef = useRef<CameraPref>(readCameraPref());
  /** Bumped by every camera pick — an open in flight for the old pick
   *  discards its stream and opens the new one. */
  const pickSeqRef = useRef(0);
  /** Bumped when the preview is closed — an open in flight is abandoned. */
  const closeSeqRef = useRef(0);
  const openingRef = useRef<Promise<MediaStream> | null>(null);
  /** Raw (unshortened) camera labels by id, for `CameraPref.label`. */
  const cameraLabelsRef = useRef(new Map<string, string>());
  const recordStreamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const takeIdRef = useRef<string | null>(null);
  const writeChainRef = useRef<Promise<void>>(Promise.resolve());
  const writeErrorRef = useRef<unknown>(null);
  /** `performance.now()` the take clock counts from (the downbeat). */
  const startedAtRef = useRef(0);
  /** `performance.now()` the encoder actually started — the file's t = 0,
   *  one beat before the downbeat with a count-in. */
  const recStartedAtRef = useRef(0);
  /** `performance.now()` the main recorder reported its `start` event (falls
   *  back to the `start()` call) — the reference skew is measured from it. */
  const mainStartRef = useRef<number | null>(null);
  const refCapRef = useRef<RefCapture | null>(null);
  /** Bumped to invalidate an in-flight `start` (count-in cancelled). */
  const genRef = useRef(0);
  /** Cancels a running count-in (clicks + timers). */
  const countInRef = useRef<(() => void) | null>(null);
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
  const settingsRef = useRef({ mode, channel, backing, deviceId, countIn, autoTrim });
  settingsRef.current = { mode, channel, backing, deviceId, countIn, autoTrim };
  const deviceLabelRef = useRef<string | null>(null);
  const fxRef = useRef<FxCapture>({ active: false, device: null });
  // Per-take FX bookkeeping: set when the take is routed through the FX host.
  const fxTakeRef = useRef<{ webStartMs: number; webHasAudio: boolean } | null>(null);
  const probedRef = useRef<Set<'audio' | 'video'>>(new Set());
  // Session backing lanes (see `useSessionTracks`): where they come from, the
  // stopper of the ones playing, the `performance.now()` their t = 0 is
  // heard, and the capture input's own latency (ms) for the take's anchor.
  const backingSourceRef = useRef<SessionBacking | null>(null);
  const backingStopRef = useRef<(() => void) | null>(null);
  const backingHeardRef = useRef<number | null>(null);
  const inputLatencyMsRef = useRef(0);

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
      for (const d of all) {
        if (d.kind === 'videoinput' && d.deviceId && d.label) cameraLabelsRef.current.set(d.deviceId, d.label);
      }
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
    const onChange = () => {
      void refreshDevices();
      // The picked camera (an iPhone waking up) may have just arrived while
      // the preview shows a fallback: `openCamera` swaps it in.
      if (cameraRef.current && !capturing()) void reopenRef.current();
    };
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
    countInRef.current?.();
    backingStopRef.current?.();
    backingStopRef.current = null;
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
    const ref = refCapRef.current;
    refCapRef.current = null;
    if (ref) {
      ref.rec.ondataavailable = null;
      try {
        if (ref.rec.state !== 'inactive') ref.rec.stop();
      } catch {
        /* already stopped */
      }
      ref.stream.getTracks().forEach((t) => t.stop());
    }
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
    if (capturing()) return;
    closeSeqRef.current++;
    cameraRef.current?.getTracks().forEach((t) => t.stop());
    cameraRef.current = null;
    setPreview(null);
    setCameraNotice(null);
  }, []);

  /** Open (or reuse) the camera stream on the picked camera. Throws
   *  getUserMedia errors (`AbortError` when the preview was closed while it
   *  waited). Concurrent calls share one open. */
  const openCamera = useCallback(async (): Promise<MediaStream> => {
    const nav = globalThis.navigator;
    if (!nav?.mediaDevices?.getUserMedia) throw new Error('Camera is unavailable here.');
    const md = nav.mediaDevices;
    const live = cameraRef.current;
    const liveTrack = live?.getVideoTracks().find((t) => t.readyState === 'live');
    if (live && liveTrack) {
      const pref = cameraPrefRef.current;
      if (!pref.id && !pref.label) return live;
      const wanted = resolveCamera(await md.enumerateDevices().catch(() => []), pref);
      // On the picked camera already — or on a fallback while the picked one
      // is still away (nothing better to switch to).
      if (cameraRef.current === live && (!wanted || wanted === liveTrack.getSettings?.().deviceId)) return live;
      if (cameraRef.current === live) {
        live.getTracks().forEach((t) => t.stop());
        cameraRef.current = null;
      }
    }
    if (cameraRef.current) return cameraRef.current;
    if (openingRef.current) return openingRef.current;
    const run = async (): Promise<MediaStream> => {
      const closeSeq = closeSeqRef.current;
      for (;;) {
        const pickSeq = pickSeqRef.current;
        const pref = cameraPrefRef.current;
        const wantedName = pref.label ? shortDeviceLabel(pref.label) : 'The chosen camera';
        const stale = () => closeSeqRef.current !== closeSeq || pickSeqRef.current !== pickSeq;
        const { stream, fallback } = await acquireCamera(md, pref, {
          stale,
          onWait: () => setCameraNotice(`Waiting for ${wantedName}\u2026`),
        });
        if (closeSeqRef.current !== closeSeq) {
          stream.getTracks().forEach((t) => t.stop());
          throw abortError();
        }
        // Picked another camera while this one opened: open that instead.
        if (pickSeqRef.current !== pickSeq) {
          stream.getTracks().forEach((t) => t.stop());
          continue;
        }
        const track = stream.getVideoTracks()[0];
        const resolved = track?.getSettings?.().deviceId ?? null;
        if (fallback) {
          const shown = track?.label ? shortDeviceLabel(track.label) : 'the default camera';
          setCameraNotice(`${wantedName} isn\u2019t available \u2014 showing ${shown}. It switches back when it connects.`);
        } else {
          setCameraNotice(null);
          // Keep the pick findable: refresh its id (Continuity cameras can
          // return under a new one) and learn its label.
          if ((pref.id || pref.label) && resolved && track) {
            const next = { id: resolved, label: track.label || pref.label };
            if (next.id !== pref.id || next.label !== pref.label) {
              cameraPrefRef.current = next;
              write(CAMERA_PREF_KEY, next.id);
              write(CAMERA_LABEL_PREF_KEY, next.label);
            }
          }
        }
        track?.addEventListener('ended', () => {
          // iPhone locked / walked away / taken by another app: drop the dead
          // stream and try again (waits for it, then falls back).
          if (cameraRef.current !== stream || capturing()) return;
          cameraRef.current = null;
          setPreview(null);
          void reopenRef.current();
        });
        cameraRef.current = stream;
        setPreview(stream);
        setCameraId(resolved ?? pref.id);
        void refreshDevices();
        return stream;
      }
    };
    const opening = run().finally(() => {
      if (openingRef.current === opening) openingRef.current = null;
    });
    openingRef.current = opening;
    return opening;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `capturing` / `reopenRef` only read refs
  }, [refreshDevices]);

  const openPreview = useCallback(async () => {
    setError(null);
    try {
      await openCamera();
      if (phaseRef.current === 'denied' || phaseRef.current === 'error') setPhase('idle');
    } catch (e) {
      // Closed while it waited for the camera — nothing to report.
      if (errorName(e) === 'AbortError' && !cameraRef.current) return;
      setCameraNotice(null);
      if (isPermissionError(e)) setPhase('denied');
      else {
        setError((e as Error)?.message ?? String(e));
        setPhase('error');
      }
    }
  }, [openCamera]);
  /** Late-bound `openPreview` for the device / track listeners above it. */
  const reopenRef = useRef<() => Promise<void>>(async () => {});
  reopenRef.current = openPreview;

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
    // Also drops the take's reference sidecar on the Rust side.
    if (id) void recorderAbort(id).catch(() => {});
  }, []);

  /** Arm a second, audio-only recorder on a reference microphone: for a
   *  video take the camera's own mic (or the built-in one) for auto-sync; for
   *  an audio take the Mac's built-in mic beside the interface, so the first
   *  click shows on both (see `pickReferenceMic`). Best effort: any failure
   *  just means the take has no reference. Started in the same tick as the
   *  main recorder (`startRecorders`), so both share one clock; the residual
   *  start skew is measured from their `start` events. */
  const armReference = useCallback(
    async (takeId: string, camera: MediaStream | null, mainTrack: MediaStreamTrack | undefined) => {
      refCapRef.current = null;
      const nav = globalThis.navigator;
      const camTrack = camera?.getVideoTracks()[0];
      // An audio take through plugin FX has no main track here (the FX host
      // owns the interface, on its own clock) — nothing to anchor a reference to.
      if (!camTrack && !mainTrack) return;
      if (!nav?.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') return;
      let stream: MediaStream | null = null;
      try {
        const all = await nav.mediaDevices.enumerateDevices();
        const main = mainTrack?.getSettings?.() ?? {};
        let cameraHint: { groupId?: string; label?: string } | null = null;
        if (camTrack) {
          const cam = camTrack.getSettings?.() ?? {};
          const camInfo = all.find((d) => d.kind === 'videoinput' && d.deviceId === cam.deviceId);
          cameraHint = { groupId: cam.groupId ?? camInfo?.groupId, label: camTrack.label || camInfo?.label };
        }
        const micId = pickReferenceMic(all, cameraHint, {
          deviceId: main.deviceId,
          groupId: main.groupId,
          label: mainTrack?.label,
        });
        if (!micId) return;
        stream = await nav.mediaDevices.getUserMedia({
          audio: {
            deviceId: { exact: micId },
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
            channelCount: { ideal: 1 },
          },
        });
        const fmt = pickRecordFormat('audio');
        const id = await recorderBegin(fmt.ext, takeId);
        const opts: MediaRecorderOptions = { audioBitsPerSecond: REF_AUDIO_BITRATE };
        if (fmt.mime) opts.mimeType = fmt.mime;
        const rec = new MediaRecorder(stream, opts);
        const cap: RefCapture = { id, rec, stream, chain: Promise.resolve(), failed: false, startedAt: null };
        rec.addEventListener('start', () => {
          cap.startedAt = performance.now();
        });
        rec.ondataavailable = (e) => {
          if (!e.data || e.data.size === 0) return;
          const blob = e.data;
          cap.chain = cap.chain
            .then(() => blob.arrayBuffer())
            .then((buf) => recorderChunk(id, new Uint8Array(buf)))
            .catch(() => {
              cap.failed = true;
            });
        };
        refCapRef.current = cap;
      } catch {
        stream?.getTracks().forEach((t) => t.stop());
      }
    },
    [],
  );

  /** Start the main recorder and the reference in the same tick. */
  const startRecorders = (rec: MediaRecorder | null) => {
    recStartedAtRef.current = performance.now();
    mainStartRef.current = recStartedAtRef.current;
    if (rec) {
      rec.addEventListener(
        'start',
        () => {
          mainStartRef.current = performance.now();
        },
        { once: true },
      );
      rec.start(CHUNK_MS);
    }
    const ref = refCapRef.current;
    if (!ref) return;
    try {
      ref.startedAt = performance.now();
      ref.rec.start(CHUNK_MS);
    } catch {
      ref.stream.getTracks().forEach((t) => t.stop());
      refCapRef.current = null;
    }
  };

  /** Stop the reference and drain its chunks; resolves its start skew (ms)
   *  or undefined when it didn't make it (the sidecar is then discarded). */
  const finishReference = async (): Promise<number | undefined> => {
    const cap = refCapRef.current;
    refCapRef.current = null;
    if (!cap) return undefined;
    if (cap.rec.state !== 'inactive') {
      const stopped = new Promise<void>((resolve) => {
        cap.rec.onstop = () => resolve();
      });
      try {
        cap.rec.stop();
        await stopped;
      } catch {
        cap.failed = true;
      }
    }
    await cap.chain;
    cap.stream.getTracks().forEach((t) => t.stop());
    const main = mainStartRef.current;
    if (cap.failed || cap.startedAt === null || main === null) return undefined;
    return cap.startedAt - main;
  };

  // Unmount: drop an in-flight take (it can't be finished without the UI) and
  // release every device.
  useEffect(
    () => () => {
      teardown();
      abortTake();
      // An open still waiting for the camera must not light it up later.
      closeSeqRef.current++;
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
   *  so the framing follows the pick; an open still in flight for the old
   *  pick switches over by itself. Locked while recording. A placeholder id
   *  (labels still locked) means "the default camera" and is never stored. */
  const setCamera = useCallback(
    (id: string) => {
      if (capturing()) return;
      const real = realId(id);
      const pref: CameraPref = { id: real, label: real ? (cameraLabelsRef.current.get(real) ?? null) : null };
      cameraPrefRef.current = pref;
      pickSeqRef.current++;
      write(CAMERA_PREF_KEY, pref.id);
      write(CAMERA_LABEL_PREF_KEY, pref.label);
      setCameraId(real);
      setCameraNotice(null);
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
      if (capturing()) return;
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

  /** Count-in length in bars (0 = off). Applies to the next start. */
  const setCountIn = useCallback((bars: number) => {
    const next = clampBars(bars);
    setCountInState(next);
    write(COUNT_IN_PREF_KEY, String(next));
    settingsRef.current = { ...settingsRef.current, countIn: next };
  }, []);

  /** Trim silence at the take's edges when it is saved. */
  const setAutoTrim = useCallback((on: boolean) => {
    setAutoTrimState(on);
    write(AUTO_TRIM_PREF_KEY, on ? '1' : '0');
    settingsRef.current = { ...settingsRef.current, autoTrim: on };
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
      if (isPermissionError(e)) enter('denied');
      else {
        setError((e as Error)?.message ?? String(e));
        enter('error');
      }
      teardown();
      abortTake();
    },
    [teardown, abortTake],
  );

  /** Where the session's backing lanes come from (read at REC). */
  const setBackingSource = useCallback((src: SessionBacking | null) => {
    backingSourceRef.current = src;
  }, []);

  /** Route the next takes through the plugin FX host (or back to WebAudio). */
  const setFx = useCallback((fx: FxCapture) => {
    fxRef.current = fx;
  }, []);

  /** Start the take clock (and the input meter when we own the audio graph).
   *  `t0` is the `performance.now()` the clock counts from — the downbeat
   *  after a count-in, or right now. */
  const startClock = useCallback((t0: number, withMeter: boolean) => {
    startedAtRef.current = t0;
    setClockStartedAt(performance.timeOrigin + t0);
    setElapsedMs(0);
    setLevel(0);
    enter('recording');
    const analyser = withMeter ? analyserRef.current : null;
    const buf = analyser ? new Uint8Array(analyser.fftSize) : null;
    const tick = () => {
      setElapsedMs(Math.max(0, performance.now() - startedAtRef.current));
      if (analyserRef.current && buf) setLevel(readLevel(analyserRef.current, buf));
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `enter` only touches refs / setters
  }, []);

  /** Play the count-in on the shared context. `preRoll` runs at the start of
   *  the LAST beat (capture begins one beat early so pickup notes survive —
   *  auto-trim removes the silence). Resolves the `performance.now()` of the
   *  downbeat, or null when cancelled. */
  const playCountIn = useCallback(
    async (
      ctx: AudioContext,
      bars: number,
      preRoll: () => void,
      /** Called once with the downbeat's context time, as soon as it's known —
       *  backing lanes are scheduled against it sample-accurately. */
      onDownbeat?: (t: number) => void,
    ): Promise<number | null> => {
      await ensureRunning(ctx);
      return new Promise<number | null>((resolve) => {
        const plan = planCountIn(ctx.currentTime + COUNT_IN_LEAD_SEC, getSessionTempo(), bars);
        const { beatsPerBar } = plan;
        const perfAt = contextToPerf(ctx);
        const cancelClicks = scheduleCountIn(ctx, plan);
        const timers: number[] = [];
        const at = (t: number, fn: () => void) =>
          timers.push(window.setTimeout(fn, Math.max(0, perfAt(t) - performance.now())));
        for (let i = 0; i < plan.beats; i++) {
          const inBar = i % beatsPerBar;
          const beat: CountInBeat = {
            index: i,
            remaining: beatsPerBar - inBar,
            downbeat: inBar === 0,
            bar: Math.floor(i / beatsPerBar) + 1,
            bars,
          };
          at(beatTime(plan, i), () => setCountInBeat(beat));
        }
        at(beatTime(plan, plan.beats - 1), preRoll);
        const downbeat = beatTime(plan, plan.beats);
        onDownbeat?.(downbeat);
        let settled = false;
        const finish = (value: number | null) => {
          if (settled) return;
          settled = true;
          timers.forEach((id) => window.clearTimeout(id));
          cancelClicks();
          countInRef.current = null;
          setCountInBeat(null);
          resolve(value);
        };
        at(downbeat, () => finish(perfAt(downbeat)));
        countInRef.current = () => finish(null);
      });
    },
    [],
  );

  /** Which backing feed the session wants: decoded audible lanes, `[]` when
   *  every lane is muted, `null` without any lane (nothing to snapshot).
   *  Throws when a lane can't be decoded — recording "over" a backing that
   *  silently didn't play would be worse than not starting. */
  const prepareBacking = async (ctx: AudioContext): Promise<BackingVoice[] | null> => {
    const src = backingSourceRef.current;
    if (!src?.hasTracks()) return null;
    try {
      return await src.prepare(ctx);
    } catch (e) {
      throw new Error(`Couldn't load the backing tracks: ${(e as Error)?.message ?? String(e)}`);
    }
  };

  /** Start the lanes at context time `at` and remember when that is heard. */
  const startBacking = (ctx: AudioContext, voices: BackingVoice[], at: number) => {
    backingStopRef.current?.();
    backingStopRef.current = voices.length > 0 ? scheduleBacking(ctx, voices, at) : null;
    backingHeardRef.current = contextToPerf(ctx)(at);
  };

  /** Where the backing's t = 0 sits on the take file's clock (ms): heard at
   *  `backingHeardRef`, played along to, and the answer reaches the encoder
   *  `inputLatencyMsRef` later; the file's t = 0 is the encoder start. */
  const takeBackingAnchor = (): number | undefined => {
    const heard = backingHeardRef.current;
    backingHeardRef.current = null;
    if (heard === null) return undefined;
    const t0 = mainStartRef.current ?? recStartedAtRef.current;
    return Math.round(heard - t0 + inputLatencyMsRef.current);
  };

  /** FX take: the FX host records the processed interface input; the WebView
   *  only captures what the host can't — camera video and the backing bus. */
  const startFx = useCallback(
    async (gen: number, bars: number) => {
      const cancelled = () => gen !== genRef.current;
      const { mode: takeMode, backing: withBacking } = settingsRef.current;
      let camera: MediaStream | null = null;
      let tracks: MediaStreamTrack[] = [];
      let ctx: AudioContext;
      try {
        if (takeMode === 'video') camera = await openCamera();
        if (cancelled()) return;
        ctx = resumeSharedAudioContext();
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
      // The FX host timestamps the guitar on arrival — no input-side term.
      inputLatencyMsRef.current = 0;
      backingHeardRef.current = null;
      let voices: BackingVoice[] | null;
      try {
        voices = await prepareBacking(ctx);
      } catch (e) {
        return fail(e);
      }
      if (cancelled()) {
        teardown();
        return;
      }
      const webHasAudio = withBacking;
      const fmt = tracks.length > 0 ? pickRecordFormat(takeMode) : { mime: '', ext: 'wav' };
      try {
        takeIdRef.current = await recorderBegin(fmt.ext);
      } catch (e) {
        return fail(e);
      }
      if (cancelled()) {
        teardown();
        abortTake();
        return;
      }
      const takeId = takeIdRef.current;
      await armReference(takeId, camera, undefined);
      if (cancelled()) {
        teardown();
        abortTake();
        return;
      }
      fxTakeRef.current = { webStartMs: 0, webHasAudio };
      deviceLabelRef.current = fxRef.current.device;
      writeChainRef.current = Promise.resolve();
      writeErrorRef.current = null;
      let rec: MediaRecorder | null = null;
      if (tracks.length > 0) {
        try {
          const opts: MediaRecorderOptions = { audioBitsPerSecond: AUDIO_BITRATE };
          if (fmt.mime) opts.mimeType = fmt.mime;
          if (takeMode === 'video') opts.videoBitsPerSecond = VIDEO_BITRATE;
          rec = new MediaRecorder(new MediaStream(tracks), opts);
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
          recorderRef.current = rec;
        } catch (e) {
          return fail(e);
        }
      }
      const begin = async () => {
        await fxRecordStart(takeId);
        if (cancelled()) return;
        startRecorders(rec);
      };
      if (bars > 0) {
        const down = await playCountIn(
          ctx,
          bars,
          () => {
            begin().catch(fail);
          },
          voices ? (t) => startBacking(ctx, voices, t) : undefined,
        );
        if (down === null || cancelled()) return;
        // Level comes from the FX host's meter; only the clock ticks here.
        startClock(down, false);
      } else {
        try {
          if (voices) await ensureRunning(ctx);
          await begin();
        } catch (e) {
          return fail(e);
        }
        if (cancelled()) return;
        if (voices) startBacking(ctx, voices, ctx.currentTime + BACKING_LEAD_SEC);
        startClock(performance.now(), false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `startRecorders` / backing helpers only touch refs
    [fail, openCamera, teardown, abortTake, playCountIn, startClock, armReference],
  );

  const start = useCallback(async () => {
    const now = phaseRef.current;
    if (now === 'recording' || now === 'saving' || now === 'countin') return;
    setError(null);
    fxTakeRef.current = null;
    const gen = ++genRef.current;
    const cancelled = () => gen !== genRef.current;
    const bars = settingsRef.current.countIn;
    // Count-in: the button turns into "Cancel" right away, while inputs arm.
    if (bars > 0) {
      setCountInBeat(null);
      enter('countin');
    }
    if (fxRef.current.active) return startFx(gen, bars);
    const nav = globalThis.navigator;
    if (!nav?.mediaDevices?.getUserMedia) {
      setError('Audio input is unavailable in this environment.');
      enter('error');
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
      if (cancelled()) return;
      return fail(e);
    }
    if (cancelled()) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    streamRef.current = stream;
    const track = stream.getAudioTracks()[0];
    const resolvedId = track?.getSettings?.().deviceId ?? null;
    deviceLabelRef.current = track?.label || null;
    if (resolvedId) setDeviceId(resolvedId);

    // 2. Graph on the *shared* context — a private context would drag the
    //    device sample rate around and stutter a running metronome.
    let takeStream: MediaStream;
    let ctx: AudioContext;
    try {
      ctx = resumeSharedAudioContext();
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

    // Backing lanes decode before the take opens, so a bad file never
    // leaves a half-armed take behind.
    inputLatencyMsRef.current = inputLatency(track) * 1000;
    backingHeardRef.current = null;
    let voices: BackingVoice[] | null;
    try {
      voices = await prepareBacking(ctx);
    } catch (e) {
      return fail(e);
    }
    if (cancelled()) {
      teardown();
      return;
    }

    // 3. Open the take on disk and arm the encoder. With a count-in it only
    //    starts on the last click, so arming latency never delays the take.
    const fmt = pickRecordFormat(takeMode);
    try {
      takeIdRef.current = await recorderBegin(fmt.ext);
    } catch (e) {
      return fail(e);
    }
    if (!cancelled()) await armReference(takeIdRef.current, camera, track);
    if (cancelled()) {
      teardown();
      abortTake();
      return;
    }
    const takeId = takeIdRef.current;
    writeChainRef.current = Promise.resolve();
    writeErrorRef.current = null;
    let rec: MediaRecorder;
    try {
      const opts: MediaRecorderOptions = { audioBitsPerSecond: AUDIO_BITRATE };
      if (fmt.mime) opts.mimeType = fmt.mime;
      if (takeMode === 'video') opts.videoBitsPerSecond = VIDEO_BITRATE;
      rec = new MediaRecorder(takeStream, opts);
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
      recorderRef.current = rec;
    } catch (e) {
      return fail(e);
    }
    const begin = () => startRecorders(rec);

    // Now that permission is granted, labels resolve — refresh the pickers.
    void refreshDevices();

    if (bars > 0) {
      const down = await playCountIn(
        ctx,
        bars,
        () => {
          try {
            begin();
          } catch (e) {
            fail(e);
          }
        },
        voices ? (t) => startBacking(ctx, voices, t) : undefined,
      );
      if (down === null || cancelled()) return;
      startClock(down, true);
    } else {
      try {
        if (voices) await ensureRunning(ctx);
        if (cancelled()) return;
        begin();
      } catch (e) {
        return fail(e);
      }
      if (voices) startBacking(ctx, voices, ctx.currentTime + BACKING_LEAD_SEC);
      startClock(performance.now(), true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `startRecorders` / backing helpers only touch refs
  }, [fail, openCamera, refreshDevices, startFx, teardown, abortTake, playCountIn, startClock, armReference]);

  /** Abort a count-in (or the arming before it): no take is created. */
  const cancelCountIn = useCallback(() => {
    genRef.current++;
    teardown();
    abortTake();
    setCountInBeat(null);
    enter('idle');
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `enter` only touches refs / setters
  }, [teardown, abortTake]);

  /** Stops the recorder, waits for every chunk to hit disk and resolves the
   *  take (null if nothing was recorded). The caller indexes it via
   *  `recorderFinish`. Throws when a chunk failed to write. */
  const stop = useCallback(async (): Promise<CapturedTake | null> => {
    if (phaseRef.current === 'countin') {
      cancelCountIn();
      return null;
    }
    const autoTrimTake = settingsRef.current.autoTrim;
    // The backing stops with the button, not after the encoder drains.
    backingStopRef.current?.();
    backingStopRef.current = null;
    const backingAnchorMs = takeBackingAnchor();
    const rec = recorderRef.current;
    const takeId = takeIdRef.current;
    const fxTake = fxTakeRef.current;
    fxTakeRef.current = null;
    if (fxTake && takeId && !rec && phaseRef.current === 'recording') {
      // Pure FX take (audio only, no backing): nothing to drain on this side.
      setPhase('saving');
      stopMeter();
      const durationMs = Math.max(0, Math.round(performance.now() - recStartedAtRef.current));
      teardown();
      setElapsedMs(0);
      takeIdRef.current = null;
      setPhase('idle');
      return {
        takeId,
        durationMs,
        device: deviceLabelRef.current,
        hasVideo: false,
        camera: null,
        fx: { web_start_ms: 0, web_has_audio: false },
        autoTrim: autoTrimTake,
        backingAnchorMs,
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
    // File length — from when the encoder started, pre-roll included.
    const durationMs = Math.max(0, Math.round(performance.now() - recStartedAtRef.current));
    const stopped = new Promise<void>((resolve) => {
      rec.onstop = () => resolve();
    });
    // Same tick as the main recorder, mirroring the start.
    const refDone = finishReference();
    rec.stop();
    await stopped;
    // `onstop` fires after the final `dataavailable`, so the chain is complete.
    await writeChainRef.current;
    const refSkewMs = await refDone;
    const device = deviceLabelRef.current;
    const videoTrack = rec.stream.getVideoTracks()[0];
    const hasVideo = videoTrack !== undefined;
    const camera = videoTrack?.label || null;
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
    return {
      takeId,
      durationMs,
      device,
      hasVideo,
      camera,
      fx,
      autoTrim: autoTrimTake,
      refSkewMs,
      backingAnchorMs,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `finishReference` only touches refs
  }, [teardown, abortTake, cancelCountIn]);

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
    cameraNotice,
    clockStartedAt,
    mode,
    setMode,
    channel,
    setChannel,
    backing,
    setBacking,
    countIn,
    setCountIn,
    countInBeat,
    autoTrim,
    setAutoTrim,
    preview,
    openPreview,
    closePreview,
    gain,
    setGain,
    ensureLabels,
    setFx,
    setBackingSource,
    start,
    stop,
    reset,
  };
};
