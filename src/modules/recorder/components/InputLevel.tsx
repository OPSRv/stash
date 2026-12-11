import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { listen } from '@tauri-apps/api/event';
import { IconButton } from '../../../shared/ui/IconButton';
import { Tooltip } from '../../../shared/ui/Tooltip';
import { MicIcon } from '../../../shared/ui/icons';
import type { FxMeter } from '../fx/fx.types';
import { MONITOR_FFT, useInputMonitor } from '../hooks/useInputMonitor';
import { useOnScreen } from '../hooks/useOnScreen';
import {
  CLIP_SAMPLE,
  METER_FLOOR_DB,
  METER_HOT_DB,
  METER_WARN_DB,
  analyseBlock,
  createMeterState,
  dbToFraction,
  formatDb,
  resetClip,
  silenceMeter,
  stepMeter,
} from '../meter/inputMeter';
import type { InputChannel } from '../recorder.constants';

/** Remembered "meter the input before recording" toggle (default on). */
const MONITOR_PREF_KEY = 'stash:recorder:inputMonitor';
/** Reduced motion: the meter repaints at this interval instead of every frame. */
const REDUCED_PAINT_MS = 100;

const readPref = (): boolean => {
  try {
    return localStorage.getItem(MONITOR_PREF_KEY) !== '0';
  } catch {
    return true;
  }
};

const writePref = (on: boolean) => {
  try {
    localStorage.setItem(MONITOR_PREF_KEY, on ? '1' : '0');
  } catch {
    /* storage unavailable — the toggle just won't persist */
  }
};

const prefersReducedMotion = (): boolean =>
  typeof window !== 'undefined' &&
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Zone stops for the fill gradient, from the same constants as the math. */
const ZONES = {
  '--warn-at': `${dbToFraction(METER_WARN_DB) * 100}%`,
  '--hot-at': `${dbToFraction(METER_HOT_DB) * 100}%`,
} as CSSProperties;

type Reading = { peak: number; clipped: boolean };

type Props = {
  deviceId: string | null;
  channel: InputChannel;
  /** Input gain — the monitor taps the raw input, the take is post-gain. */
  gain: number;
  /** Plugin FX owns the interface: meter its input from the host's events. */
  fxActive: boolean;
  /** A take is armed or rolling — the mic is open anyway, so the meter runs
   *  even with monitoring off; the rising edge resets the clip latch. */
  capturing: boolean;
};

/**
 * Recorder input meter: dB bar (green → amber → red) with fast attack / slow
 * release, a peak-hold tick, a peak readout and a latching clip indicator.
 * Visible before Record (via a monitor stream that only lives while the
 * Recorder is on screen) and during a take.
 *
 * Per-frame work never touches React: the rAF loop writes CSS variables and
 * the readout text straight onto the DOM; only the (rare) clip latch is state.
 */
export const InputLevel = ({ deviceId, channel, gain, fxActive, capturing }: Props) => {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const readoutRef = useRef<HTMLSpanElement | null>(null);
  const { shown, inView } = useOnScreen(rootRef);
  const [monitor, setMonitor] = useState(readPref);
  // Explicit click this session → a permission prompt is acceptable.
  const [asked, setAsked] = useState(false);
  const [clipped, setClipped] = useState(false);

  const mon = useInputMonitor({
    want: shown && !fxActive && (monitor || capturing),
    deviceId,
    prompt: asked,
    recheck: capturing,
  });

  // Plugin FX: the host emits linear input peaks every ~50 ms; keep the max
  // since the last frame for the loop to consume.
  const fxPeakRef = useRef(0);
  const fxFeed = fxActive && shown;
  useEffect(() => {
    if (!fxFeed) return;
    let off: (() => void) | null = null;
    let disposed = false;
    listen<FxMeter>('recorder:fx:meter', (e) => {
      const p = Math.max(e.payload.in?.[0] ?? 0, e.payload.in?.[1] ?? 0);
      if (p > fxPeakRef.current) fxPeakRef.current = p;
    })
      .then((fn) => {
        if (disposed) fn();
        else off = fn;
      })
      .catch(() => {
        /* no event bridge (plain Vite) */
      });
    return () => {
      disposed = true;
      off?.();
      fxPeakRef.current = 0;
    };
  }, [fxFeed]);

  const live = fxActive ? fxFeed : mon.live;

  // Settings read every frame without restarting the loop.
  const inputRef = useRef({ gain, channel, fxActive });
  inputRef.current = { gain, channel, fxActive };
  const stateRef = useRef(createMeterState());
  const shownTextRef = useRef('');

  const setText = (text: string) => {
    if (shownTextRef.current === text) return;
    shownTextRef.current = text;
    if (readoutRef.current) readoutRef.current.textContent = text;
  };

  const paint = () => {
    const el = rootRef.current;
    if (!el) return;
    const s = stateRef.current;
    el.style.setProperty('--lvl', dbToFraction(s.levelDb).toFixed(4));
    el.style.setProperty('--hold', dbToFraction(s.holdDb).toFixed(4));
    el.style.setProperty('--hold-on', s.holdDb > METER_FLOOR_DB ? '1' : '0');
    setText(formatDb(s.holdDb));
    if (s.clipped) setClipped(true);
  };

  const read = (buf: Float32Array<ArrayBuffer>): Reading | null => {
    const { gain: g, channel: ch, fxActive: fx } = inputRef.current;
    if (fx) {
      const peak = fxPeakRef.current;
      fxPeakRef.current = 0;
      return { peak, clipped: peak >= CLIP_SAMPLE };
    }
    const tap = mon.tapRef.current;
    if (!tap) return null;
    let peak = 0;
    let clip = false;
    tap.analysers.forEach((a, i) => {
      if ((ch === 'left' && i !== 0) || (ch === 'right' && i !== 1)) return;
      a.getFloatTimeDomainData(buf);
      const b = analyseBlock(buf, g);
      if (b.peak > peak) peak = b.peak;
      clip ||= b.clipped;
    });
    return { peak, clipped: clip };
  };

  // The loop: only while a source is live and the meter can be seen.
  const running = live && inView;
  useEffect(() => {
    if (!running) {
      if (!live) {
        silenceMeter(stateRef.current);
        paint();
        if (!fxActive) setText(monitor ? '—' : 'Off');
      }
      return;
    }
    const reduced = prefersReducedMotion();
    const buf = new Float32Array(MONITOR_FFT);
    let raf = 0;
    let last = performance.now();
    let lastPaint = 0;
    let pendPeak = 0;
    let pendClip = false;
    const tick = (now: number) => {
      const r = read(buf);
      if (reduced) {
        // No animated fall: collect the loudest block and paint it at 10 Hz.
        if (r) {
          if (r.peak > pendPeak) pendPeak = r.peak;
          pendClip ||= r.clipped;
        }
        if (now - lastPaint >= REDUCED_PAINT_MS) {
          stepMeter(stateRef.current, pendPeak, pendClip, now - last, { instant: true });
          last = now;
          lastPaint = now;
          pendPeak = 0;
          pendClip = false;
          paint();
        }
      } else {
        stepMeter(stateRef.current, r?.peak ?? 0, r?.clipped ?? false, now - last);
        last = now;
        paint();
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `read` / `paint` only touch refs
  }, [running, live, monitor, fxActive]);

  // A new take starts with a clean clip light and peak hold.
  useEffect(() => {
    if (!capturing) return;
    resetClip(stateRef.current);
    setClipped(false);
  }, [capturing]);

  const clearClip = () => {
    resetClip(stateRef.current);
    setClipped(false);
    paint();
  };

  // On, but no grant yet: the click is the explicit intent that may prompt.
  const needsAccess = monitor && !fxActive && !mon.granted && !asked;

  const toggleMonitor = () => {
    if (needsAccess) {
      setAsked(true);
      return;
    }
    const next = !monitor;
    setMonitor(next);
    writePref(next);
    if (next) setAsked(true);
  };

  const clipLabel = clipped
    ? 'Input clipped — lower the gain. Click to reset'
    : 'Clip indicator — lights up when the input hits 0 dBFS';
  const monitorLabel =
    mon.failure === 'denied'
      ? 'Microphone blocked — allow Stash in System Settings → Privacy & Security → Microphone'
      : mon.failure === 'error'
        ? 'Input meter could not open the input — click to turn off'
        : needsAccess
          ? 'Input meter needs microphone access — click to allow'
          : monitor
          ? 'Input meter on — listens while the Recorder is open. Click to turn off'
          : 'Input meter off — click to meter the input before recording';

  return (
    <div
      ref={rootRef}
      className="recorder-level"
      data-live={live || undefined}
      data-testid="recorder-input-level"
      style={ZONES}
    >
      <div className="recorder-level-track" aria-hidden>
        <span className="recorder-level-fill" />
        <span className="recorder-level-hold" />
      </div>
      <span
        ref={readoutRef}
        className="recorder-level-readout t-tertiary text-meta tabular-nums"
        aria-hidden
      />
      <Tooltip label={clipLabel}>
        <button
          type="button"
          className="recorder-clip hit-slop ring-focus text-meta"
          data-clipped={clipped || undefined}
          aria-label={clipLabel}
          onClick={clearClip}
          data-testid="recorder-clip"
        >
          CLIP
        </button>
      </Tooltip>
      {!fxActive && (
        <IconButton size="sm" title={monitorLabel} active={monitor} onClick={toggleMonitor}>
          <MicIcon size={14} />
        </IconButton>
      )}
    </div>
  );
};
