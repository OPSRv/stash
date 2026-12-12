import { useCallback, useEffect, useRef, useState, type MouseEvent, type PointerEvent } from 'react';
import { emit, listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { IconButton } from '../../../shared/ui/IconButton';
import { Tooltip } from '../../../shared/ui/Tooltip';
import { CloseIcon, ExternalIcon, LightIcon, StopCircleIcon } from '../../../shared/ui/icons';
import { formatDuration } from '../../../shared/format/duration';
import { CountInDisplay } from '../components/CountInDisplay';
import {
  LIGHT_STATE_EVENT,
  cameraFloatCommand,
  cameraFloatConfig,
  cameraFloatResize,
  floatLightGet,
  floatLightToggle,
  type FloatLightState,
} from '../api';
import {
  FLOAT_COMPACT_WIDTH,
  FLOAT_CONFIG_EVENT,
  FLOAT_LARGE_WIDTH,
  RECORDER_REMOTE_EVENT,
  RECORDER_STATE_EVENT,
  type FloatConfig,
  type RecorderLiveState,
} from './floatProtocol';
import './cameraFloat.css';

const IDLE: RecorderLiveState = { phase: 'idle', elapsedMs: 0, startedAt: null, level: 0, countInBeat: null };

const formatClock = (ms: number) => formatDuration(ms, { unit: 'ms', includeHours: 'never' });

/** How long a camera that isn't there / awake yet (iPhone Continuity Camera)
 *  may take before the window gives up, and the re-check cadence. */
const CAMERA_WAIT_MS = 6000;
const CAMERA_RETRY_MS = 750;
const NOT_READY = new Set(['OverconstrainedError', 'NotFoundError', 'NotReadableError', 'AbortError']);

const sameCamera = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Find the wanted camera by name in THIS page's device list. Labels are
 *  hidden until the page has been granted a capture once, so when they are
 *  blank the default camera is opened first — and kept if it happens to be
 *  the wanted one. */
const openByLabel = async (label: string): Promise<MediaStream | null> => {
  const md = navigator.mediaDevices;
  const find = async () =>
    (await md.enumerateDevices()).find((d) => d.kind === 'videoinput' && d.label && sameCamera(d.label, label));
  let match = await find();
  if (!match) {
    const probe = await md.getUserMedia({ video: true, audio: false });
    if (sameCamera(probe.getVideoTracks()[0]?.label ?? '', label)) return probe;
    match = await find();
    probe.getTracks().forEach((t) => t.stop());
  }
  if (!match) return null;
  return md.getUserMedia({ video: { deviceId: { exact: match.deviceId } }, audio: false });
};

/** Open the camera for this window's own `<video>` (video only — recording
 *  stays in the popup). The popup picks the device (it already resolved any
 *  fallback), so this never swaps in a different camera. The popup's device
 *  id is tried first; ids are not guaranteed to carry over between the two
 *  pages, so the camera is then looked up by name. A missing or waking one
 *  (iPhone Continuity Camera) is retried on every `devicechange` for a few
 *  seconds, then it fails with the last error. */
const openCamera = async (
  deviceId: string | null,
  label: string | null,
  cancelled: () => boolean,
): Promise<MediaStream> => {
  const md = navigator.mediaDevices;
  if (!deviceId && !label) return md.getUserMedia({ video: true, audio: false });
  const deadline = performance.now() + CAMERA_WAIT_MS;
  for (;;) {
    let failure: unknown = new DOMException('Camera not found', 'NotFoundError');
    if (deviceId) {
      try {
        return await md.getUserMedia({ video: { deviceId: { exact: deviceId } }, audio: false });
      } catch (e) {
        failure = e;
      }
    }
    if (label) {
      try {
        const stream = await openByLabel(label);
        if (stream) return stream;
      } catch (e) {
        failure = e;
      }
    }
    const name = (failure as DOMException | undefined)?.name ?? '';
    if (!NOT_READY.has(name) || cancelled() || performance.now() >= deadline) throw failure;
    await new Promise<void>((resolve) => {
      const done = () => {
        window.clearTimeout(timer);
        md.removeEventListener?.('devicechange', done);
        resolve();
      };
      const timer = window.setTimeout(done, Math.min(CAMERA_RETRY_MS, deadline - performance.now()));
      md.addEventListener?.('devicechange', done);
    });
  }
};

/** The floating camera preview (`camera-float` window): a mirrored live view
 *  with the take's focus-mode controls on hover — REC / Stop, clock, level,
 *  fill light, "Show Stash". Drag anywhere to move, double-click to toggle compact ↔
 *  large, corner handle to resize (16:9 locked by Rust). */
export const CameraFloat = () => {
  const [config, setConfig] = useState<FloatConfig | null>(null);
  const [live, setLive] = useState<RecorderLiveState>(IDLE);
  /** Why the camera could not be opened (`null` = fine). */
  const [failed, setFailed] = useState<string | null>(null);
  /** Bumped when the camera's track ends on its own, to open it again. */
  const [reopen, setReopen] = useState(0);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [lightOn, setLightOn] = useState(false);

  useEffect(() => {
    void cameraFloatConfig()
      .then((c) => setConfig(c ?? null))
      .catch(() => {});
    const unConfig = listen<FloatConfig | null>(FLOAT_CONFIG_EVENT, (e) => {
      setConfig(e.payload ?? null);
      // A fresh open starts from a clean slate until the popup broadcasts.
      if (!e.payload) setLive(IDLE);
    });
    const unState = listen<RecorderLiveState>(RECORDER_STATE_EVENT, (e) => {
      if (e.payload) setLive(e.payload);
    });
    // Screen fill light (Light module) — reflected on the light button.
    void floatLightGet()
      .then((l) => setLightOn(l.on))
      .catch(() => {});
    const unLight = listen<FloatLightState>(LIGHT_STATE_EVENT, (e) => {
      if (e.payload) setLightOn(e.payload.on);
    });
    return () => {
      void unConfig.then((f) => f()).catch(() => {});
      void unState.then((f) => f()).catch(() => {});
      void unLight.then((f) => f()).catch(() => {});
    };
  }, []);

  // Own camera stream; released when the window is hidden (config → null).
  const deviceId = config ? config.deviceId : undefined;
  const label = config?.label ?? null;
  useEffect(() => {
    if (deviceId === undefined) return;
    let stream: MediaStream | null = null;
    let cancelled = false;
    setFailed(null);
    openCamera(deviceId, label, () => cancelled)
      .then((s) => {
        if (cancelled) {
          s.getTracks().forEach((t) => t.stop());
          return;
        }
        stream = s;
        // iPhone locked / out of range / grabbed by another app: open again
        // (it waits for the device) instead of leaving a frozen frame.
        s.getVideoTracks()[0]?.addEventListener('ended', () => {
          if (!cancelled) setReopen((n) => n + 1);
        });
        const el = videoRef.current;
        if (el) {
          el.srcObject = s;
          void el.play().catch(() => {});
        }
      })
      .catch((e) => {
        if (!cancelled) setFailed((e as DOMException | undefined)?.name || 'unknown error');
      });
    return () => {
      cancelled = true;
      stream?.getTracks().forEach((t) => t.stop());
      if (videoRef.current) videoRef.current.srcObject = null;
    };
  }, [deviceId, label, reopen]);

  const toggleSize = useCallback(() => {
    const large = window.innerWidth >= (FLOAT_COMPACT_WIDTH + FLOAT_LARGE_WIDTH) / 2;
    void cameraFloatResize(large ? FLOAT_COMPACT_WIDTH : FLOAT_LARGE_WIDTH).catch(() => {});
  }, []);

  // Drag anywhere on the picture; the second press of a double-click toggles
  // the size instead (checked on mousedown, as AppKit's drag loop swallows the
  // first click's mouseup).
  const onStageMouseDown = (e: MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest('[data-float-control]')) return;
    if (e.detail === 2) toggleSize();
    else if (e.detail === 1) void getCurrentWindow().startDragging().catch(() => {});
  };

  // Corner resize: width follows the pointer (screen coords are stable while
  // the window grows under it); Rust locks the aspect and clamps.
  const resizeRef = useRef<{ x: number; w: number; raf: number | null; next: number } | null>(null);
  const onResizeDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    resizeRef.current = { x: e.screenX, w: window.innerWidth, raf: null, next: window.innerWidth };
  };
  const onResizeMove = (e: PointerEvent<HTMLDivElement>) => {
    const r = resizeRef.current;
    if (!r) return;
    r.next = r.w + (e.screenX - r.x);
    if (r.raf !== null) return;
    r.raf = requestAnimationFrame(() => {
      r.raf = null;
      void cameraFloatResize(r.next).catch(() => {});
    });
  };
  const onResizeUp = (e: PointerEvent<HTMLDivElement>) => {
    const r = resizeRef.current;
    resizeRef.current = null;
    if (r?.raf != null) cancelAnimationFrame(r.raf);
    if (r) void cameraFloatResize(r.next).catch(() => {});
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  const recording = live.phase === 'recording';
  const countingIn = live.phase === 'countin';
  const saving = live.phase === 'saving';
  const busy = recording || countingIn;

  // Own clock while recording, from the take's start time — independent of
  // how often the popup manages to broadcast.
  const [now, setNow] = useState(() => Date.now());
  const startedAt = recording ? live.startedAt : null;
  useEffect(() => {
    if (startedAt === null) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(id);
  }, [startedAt]);
  const elapsedMs = startedAt !== null ? Math.max(0, now - startedAt) : live.elapsedMs;

  return (
    <div
      className="camera-float group relative h-screen w-screen overflow-hidden bg-black"
      data-recording={recording || undefined}
      data-countin={countingIn || undefined}
      onMouseDown={onStageMouseDown}
    >
      <video
        ref={videoRef}
        muted
        playsInline
        autoPlay
        className="camera-float-video block h-full w-full object-cover"
        aria-label="Camera preview"
      />
      {failed && (
        <p className="absolute inset-0 flex items-center justify-center p-3 text-center text-meta text-white/80">
          Camera unavailable ({failed})
        </p>
      )}

      {countingIn && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <CountInDisplay beat={live.countInBeat} variant="overlay" />
        </div>
      )}

      {recording && (
        <div className="pointer-events-none absolute left-2 top-2 flex items-center gap-1.5 camera-float-chip rounded-full px-2 py-0.5 text-meta tabular-nums">
          <span className="recorder-rec-dot" aria-hidden />
          {formatClock(elapsedMs)}
        </div>
      )}

      {/* Focus-mode controls: revealed on hover, pinned while counting in. */}
      <div className="camera-float-controls absolute inset-x-0 bottom-0 flex items-center gap-1 px-2 pb-2 pt-6 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
        <div data-float-control className="flex items-center gap-1 camera-float-chip rounded-full px-1 py-0.5">
          <IconButton
            title={countingIn ? 'Cancel count-in' : recording ? 'Stop and save' : 'Record'}
            onClick={() => void cameraFloatCommand(busy ? 'stop' : 'start').catch(() => {})}
            disabled={saving}
            tooltipSide="top"
          >
            {busy ? (
              <StopCircleIcon size={16} className="text-[var(--color-danger-fg)]" />
            ) : (
              <span className="camera-float-rec-glyph" aria-hidden />
            )}
          </IconButton>
          {recording && (
            <span className="pr-1 text-meta tabular-nums">{formatClock(elapsedMs)}</span>
          )}
          {saving && <span className="pr-1 text-meta">Saving…</span>}
        </div>
        {recording && (
          <div className="camera-float-meter mx-1 h-1 flex-1 overflow-hidden rounded-full" aria-hidden>
            <span style={{ width: `${Math.round(Math.min(1, live.level) * 100)}%` }} />
          </div>
        )}
        <div data-float-control className="ml-auto flex items-center gap-0.5 camera-float-chip rounded-full px-1 py-0.5">
          <IconButton
            title={lightOn ? 'Turn fill light off (⌃⌥L)' : 'Turn fill light on (⌃⌥L)'}
            active={lightOn}
            onClick={() =>
              void floatLightToggle()
                .then((l) => setLightOn(l.on))
                .catch(() => {})
            }
            tooltipSide="top"
          >
            <LightIcon size={14} />
          </IconButton>
          <IconButton
            title="Show Stash"
            onClick={() => void cameraFloatCommand('show_stash').catch(() => {})}
            tooltipSide="top"
          >
            <ExternalIcon size={14} />
          </IconButton>
          {!busy && !saving && (
            <IconButton
              title="Turn camera off"
              // Same as the in-popup preview's close: switch to audio-only takes.
              onClick={() => void emit(RECORDER_REMOTE_EVENT, { mode: 'audio' }).catch(() => {})}
              tooltipSide="top"
            >
              <CloseIcon size={12} />
            </IconButton>
          )}
        </div>
        <Tooltip label="Drag to resize · double-click the picture to toggle size" side="left">
          <div
            data-float-control
            role="presentation"
            className="camera-float-resize"
            onPointerDown={onResizeDown}
            onPointerMove={onResizeMove}
            onPointerUp={onResizeUp}
            onPointerCancel={onResizeUp}
          />
        </Tooltip>
      </div>
    </div>
  );
};
