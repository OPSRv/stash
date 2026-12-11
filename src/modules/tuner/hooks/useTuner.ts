import { useCallback, useEffect, useRef, useState } from 'react';
import { detectPitch } from '../lib/pitch';
import { resumeSharedAudioContext } from '../../../shared/audio/sharedAudioContext';
import { useSharedAudioHold } from '../../../shared/audio/useSharedAudioHold';

/** One analysis frame, delivered to subscribers at display rate. Subscribers
 *  drive the needle / level / trace imperatively (refs, CSS vars, canvas) so
 *  the audio loop never re-renders React — the shell only commits coarse
 *  changes (note name, zone, lock). */
export type TunerFrame = {
  /** Smoothed fundamental in Hz, or -1 when no pitch is present. */
  freq: number;
  /** Input level 0..1 (RMS, perceptually scaled) — drives the input meter. */
  level: number;
  /** `requestAnimationFrame` timestamp (ms). */
  t: number;
};

export type TunerFrameListener = (frame: TunerFrame) => void;

/** Why the mic isn't available: permission refused vs. no input at all. */
export type TunerError = 'denied' | 'unavailable';

/** FFT window — 4096 samples resolves the lowest guitar strings (down to
 *  drop/7-string territory) at typical sample rates. */
const FFT_SIZE = 4096;
/** EMA factor for the frequency, applied while the pitch stays close. */
const SMOOTHING = 0.3;
/** Ratio jump (≈ a quarter-tone) beyond which we snap instead of smoothing —
 *  so moving to a new string tracks instantly rather than gliding. */
const SNAP_RATIO = 0.03;

/** RMS → 0..1 meter value: −60 dBFS reads empty, 0 dBFS full. */
const levelFromRms = (rms: number) => {
  if (rms <= 0) return 0;
  const db = 20 * Math.log10(rms);
  return Math.max(0, Math.min(1, (db + 60) / 60));
};

type TunerHandle = {
  /** The mic stream is open and analysed. */
  listening: boolean;
  /** Waiting on `getUserMedia` (permission prompt / device spin-up). */
  starting: boolean;
  error: TunerError | null;
  /** Available audio-input devices (labels unlock once permission is granted). */
  devices: MediaDeviceInfo[];
  /** Register a per-frame listener; returns the unsubscribe. */
  subscribe: (fn: TunerFrameListener) => () => void;
};

/**
 * Mic → YIN pitch detection on the shared AudioContext.
 *
 * Lifecycle is declarative: the stream is open exactly while `active` is true
 * (and the hook is mounted). Flipping `active` off — or unmounting — stops
 * every track, so the OS microphone indicator clears.
 *
 * @param deviceId Preferred audio-input device, or null for the system default.
 * @param active   Whether the tuner should be holding the microphone.
 * @param attempt  Bump to retry after an error without toggling `active`.
 */
export const useTuner = (deviceId: string | null, active: boolean, attempt = 0): TunerHandle => {
  const [listening, setListening] = useState(false);
  const [starting, setStarting] = useState(false);
  useSharedAudioHold('tuner', listening);
  const [error, setError] = useState<TunerError | null>(null);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);

  const listenersRef = useRef(new Set<TunerFrameListener>());
  const ctxRef = useRef<AudioContext | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const bufRef = useRef<Float32Array | null>(null);
  const rafRef = useRef<number | null>(null);
  const smoothedRef = useRef<number>(-1);
  /** Bumped on every teardown so a `getUserMedia` promise that resolves after
   *  the hook was stopped/unmounted (StrictMode double-mounts, fast toggles)
   *  can detect it lost the race and release its orphaned stream. */
  const genRef = useRef<number>(0);

  const refreshDevices = useCallback(() => {
    navigator.mediaDevices
      ?.enumerateDevices()
      .then((list) => setDevices(list.filter((d) => d.kind === 'audioinput')))
      .catch(() => {});
  }, []);

  const subscribe = useCallback((fn: TunerFrameListener) => {
    listenersRef.current.add(fn);
    return () => {
      listenersRef.current.delete(fn);
    };
  }, []);

  const teardown = useCallback(() => {
    genRef.current += 1;
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    sourceRef.current?.disconnect();
    sourceRef.current = null;
    analyserRef.current?.disconnect();
    analyserRef.current = null;
    // Never close the shared context — other modules are still on it.
    ctxRef.current = null;
    smoothedRef.current = -1;
  }, []);

  const loop = useCallback((t: number) => {
    rafRef.current = requestAnimationFrame(loop);
    const analyser = analyserRef.current;
    const ctx = ctxRef.current;
    const buf = bufRef.current;
    if (!analyser || !ctx || !buf) return;

    analyser.getFloatTimeDomainData(buf);
    let sum = 0;
    for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
    const level = levelFromRms(Math.sqrt(sum / buf.length));
    const raw = detectPitch(buf, ctx.sampleRate);

    const prev = smoothedRef.current;
    if (raw <= 0) smoothedRef.current = -1;
    else if (prev <= 0 || Math.abs(raw - prev) / prev > SNAP_RATIO) smoothedRef.current = raw;
    else smoothedRef.current = prev + SMOOTHING * (raw - prev);

    const frame: TunerFrame = { freq: smoothedRef.current, level, t };
    listenersRef.current.forEach((fn) => fn(frame));
  }, []);

  // Open / close the stream to match `active` and the chosen device. Any
  // change tears the old stream down first, so a device switch re-acquires
  // live and turning the tuner off always releases the mic.
  useEffect(() => {
    if (!active) {
      setListening(false);
      setStarting(false);
      return;
    }
    const gen = genRef.current;
    let pinned = deviceId;
    setError(null);
    setStarting(true);

    const open = () => {
      navigator.mediaDevices
        .getUserMedia({
          audio: {
            // Pitch accuracy demands the raw signal — the browser's voice DSP
            // would warp a sustained guitar note.
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
            ...(pinned ? { deviceId: { exact: pinned } } : {}),
          },
        })
        .then((stream) => {
          if (gen !== genRef.current) {
            stream.getTracks().forEach((tr) => tr.stop());
            return;
          }
          // Shared app-wide context — a private one renegotiates the output
          // device and can silence a running Metronome.
          const ctx = resumeSharedAudioContext();
          const source = ctx.createMediaStreamSource(stream);
          const analyser = ctx.createAnalyser();
          analyser.fftSize = FFT_SIZE;
          source.connect(analyser);
          sourceRef.current = source;
          ctxRef.current = ctx;
          streamRef.current = stream;
          analyserRef.current = analyser;
          bufRef.current = new Float32Array(analyser.fftSize);
          setStarting(false);
          setListening(true);
          rafRef.current = requestAnimationFrame(loop);
          // Device labels are unlocked now that permission was granted.
          refreshDevices();
        })
        .catch((e: unknown) => {
          if (gen !== genRef.current) return;
          const name = (e as { name?: string })?.name;
          // The pinned input vanished (unplugged, or a stale saved id) — drop
          // the constraint and fall back to the OS default.
          if (name === 'OverconstrainedError' && pinned) {
            pinned = null;
            open();
            return;
          }
          setStarting(false);
          setListening(false);
          setError(name === 'NotAllowedError' || name === 'SecurityError' ? 'denied' : 'unavailable');
        });
    };

    if (!navigator.mediaDevices?.getUserMedia) {
      setStarting(false);
      setError('unavailable');
      return;
    }
    open();
    return () => {
      teardown();
      setListening(false);
    };
  }, [active, deviceId, attempt, loop, refreshDevices, teardown]);

  // Keep the device list fresh as inputs are plugged in / removed.
  useEffect(() => {
    refreshDevices();
    const md = navigator.mediaDevices;
    if (!md?.addEventListener) return;
    md.addEventListener('devicechange', refreshDevices);
    return () => md.removeEventListener('devicechange', refreshDevices);
  }, [refreshDevices]);

  return { listening, starting, error, devices, subscribe };
};
