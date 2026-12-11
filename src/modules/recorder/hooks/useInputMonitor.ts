import { useCallback, useEffect, useRef, useState } from 'react';
import {
  onSharedAudioContextReplaced,
  resumeSharedAudioContext,
} from '../../../shared/audio/sharedAudioContext';
import { useSharedAudioHold } from '../../../shared/audio/useSharedAudioHold';
import { RAW_AUDIO_CONSTRAINTS, isPermissionError, realId } from './useRecorderEngine';

/** Analyser window. Longer than one animation frame at 48 kHz (~800
 *  samples), so consecutive reads overlap and no peak falls between them. */
export const MONITOR_FFT = 2048;

/** Live metering tap: one analyser per input channel (a mono input leaves
 *  the second one silent — same as the take's channel split). */
export type MonitorTap = { analysers: AnalyserNode[] };

type Open = {
  stream: MediaStream;
  nodes: AudioNode[];
  tap: MonitorTap;
  /** Device id asked for (null = system default) and the one that opened. */
  requested: string | null;
  resolved: string | null;
};

export type MonitorFailure = 'denied' | 'error' | null;

/** Tap built on the shared context — never a private one (see
 *  `sharedAudioContext.ts`). Analysers are pull nodes: nothing reaches the
 *  speakers, so there is no feedback path. */
const buildTap = (stream: MediaStream): { nodes: AudioNode[]; tap: MonitorTap } => {
  const ctx = resumeSharedAudioContext();
  const src = ctx.createMediaStreamSource(stream);
  const split = ctx.createChannelSplitter(2);
  src.connect(split);
  const analysers = [0, 1].map((ch) => {
    const a = ctx.createAnalyser();
    a.fftSize = MONITOR_FFT;
    split.connect(a, ch);
    return a;
  });
  return { nodes: [src, split, ...analysers], tap: { analysers } };
};

const disconnectAll = (nodes: AudioNode[]) =>
  nodes.forEach((n) => {
    try {
      n.disconnect();
    } catch {
      /* already detached */
    }
  });

/** Mic permission without prompting: the Permissions API where WebKit has it,
 *  else "are input labels visible" (labels unlock only once granted). */
const useMicGranted = (recheck: unknown): boolean => {
  const [granted, setGranted] = useState(false);
  useEffect(() => {
    let alive = true;
    let status: PermissionStatus | null = null;
    const viaLabels = async () => {
      try {
        const all = (await navigator.mediaDevices?.enumerateDevices?.()) ?? [];
        return all.some((d) => d.kind === 'audioinput' && d.label !== '');
      } catch {
        return false;
      }
    };
    const check = async () => {
      let ok = false;
      try {
        status = await navigator.permissions.query({ name: 'microphone' as PermissionName });
        ok = status.state === 'granted';
        status.onchange = () => void check();
      } catch {
        /* Permissions API lacks "microphone" here */
      }
      if (!ok) ok = await viaLabels();
      if (alive) setGranted(ok);
    };
    void check();
    const md = navigator.mediaDevices;
    const onChange = () => void check();
    md?.addEventListener?.('devicechange', onChange);
    return () => {
      alive = false;
      if (status) status.onchange = null;
      md?.removeEventListener?.('devicechange', onChange);
    };
  }, [recheck]);
  return granted;
};

/**
 * Lightweight "monitor input" stream for the level meter. Opens the selected
 * input only while `want` holds (the Recorder is on screen and monitoring is
 * on, or a take is live) and releases it the moment it doesn't, so macOS's
 * mic indicator is never left on behind a collapsed section / hidden popup.
 *
 * Never prompts on its own: without a prior grant it waits until `prompt`
 * (an explicit click) or a take grants access.
 */
export const useInputMonitor = ({
  want,
  deviceId,
  prompt,
  recheck,
}: {
  want: boolean;
  deviceId: string | null;
  /** The user asked for the monitor explicitly — a permission prompt is OK. */
  prompt: boolean;
  /** Changes whenever permission may have changed (e.g. a take started). */
  recheck: unknown;
}) => {
  const granted = useMicGranted(recheck);
  const openRef = useRef<Open | null>(null);
  const tapRef = useRef<MonitorTap | null>(null);
  /** Bumped by every close so an in-flight `getUserMedia` knows it lost. */
  const genRef = useRef(0);
  const [live, setLive] = useState(false);
  const [failure, setFailure] = useState<MonitorFailure>(null);
  const [retry, setRetry] = useState(0);

  const close = useCallback(() => {
    genRef.current++;
    const cur = openRef.current;
    openRef.current = null;
    tapRef.current = null;
    if (cur) {
      disconnectAll(cur.nodes);
      cur.stream.getTracks().forEach((t) => t.stop());
    }
    setLive(false);
  }, []);

  const shouldOpen = want && (granted || prompt);

  useEffect(() => {
    if (!shouldOpen) {
      close();
      return;
    }
    const target = realId(deviceId);
    const cur = openRef.current;
    // Already on this input (the engine echoing the resolved id back after a
    // take must not reopen the mic).
    if (cur && (cur.requested === target || (target !== null && cur.resolved === target))) return;
    close();
    const gen = genRef.current;
    const nav = globalThis.navigator;
    if (!nav?.mediaDevices?.getUserMedia) return;
    setFailure(null);
    void (async () => {
      let stream: MediaStream;
      try {
        try {
          stream = await nav.mediaDevices.getUserMedia({
            audio: target
              ? { ...RAW_AUDIO_CONSTRAINTS, deviceId: { exact: target } }
              : RAW_AUDIO_CONSTRAINTS,
          });
        } catch (e) {
          const name = (e as DOMException | undefined)?.name;
          // Saved input vanished — meter the system default meanwhile (the
          // engine owns forgetting the saved pick).
          if (!target || (name !== 'OverconstrainedError' && name !== 'NotFoundError')) throw e;
          stream = await nav.mediaDevices.getUserMedia({ audio: RAW_AUDIO_CONSTRAINTS });
        }
      } catch (e) {
        if (gen === genRef.current) setFailure(isPermissionError(e) ? 'denied' : 'error');
        return;
      }
      if (gen !== genRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      const track = stream.getAudioTracks()[0];
      try {
        const { nodes, tap } = buildTap(stream);
        openRef.current = {
          stream,
          nodes,
          tap,
          requested: target,
          resolved: track?.getSettings?.().deviceId ?? null,
        };
        tapRef.current = tap;
      } catch {
        stream.getTracks().forEach((t) => t.stop());
        setFailure('error');
        return;
      }
      // Unplugged mid-monitor: drop it and try again (falls back to default).
      if (track) {
        track.onended = () => {
          if (openRef.current?.stream !== stream) return;
          close();
          setRetry((r) => r + 1);
        };
      }
      setLive(true);
    })();
  }, [shouldOpen, deviceId, retry, close]);

  // The shared context was rebuilt (WebKit wedged it): re-attach the tap.
  useEffect(
    () =>
      onSharedAudioContextReplaced(() => {
        const cur = openRef.current;
        if (!cur) return;
        disconnectAll(cur.nodes);
        try {
          const { nodes, tap } = buildTap(cur.stream);
          cur.nodes = nodes;
          cur.tap = tap;
          tapRef.current = tap;
        } catch {
          close();
        }
      }),
    [close],
  );

  useEffect(() => close, [close]);

  // A suspended context freezes analysers on their last block.
  useSharedAudioHold('recorder-monitor', live);

  return { tapRef, live, granted, failure };
};
