import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { releaseSharedAudioContext } from '../../../shared/audio/sharedAudioContext';
import { DEFAULT_PRACTICE, DEFAULT_RHYTHM, DEFAULT_TIMER } from '../session';
import { useMetronomeEngine } from './useMetronomeEngine';

const cfg = {
  bpm: 120,
  bpm_unit: 'group' as const,
  master_volume: 1,
  timer: DEFAULT_TIMER,
  practice: DEFAULT_PRACTICE,
  rhythm: DEFAULT_RHYTHM,
  numerator: 4,
  denominator: 4,
  grouping: [1, 1, 1, 1],
  beats: [
    { level: 'accent' as const, figure: 'quarter' },
    { level: 'normal' as const, figure: 'quarter' },
    { level: 'normal' as const, figure: 'quarter' },
    { level: 'normal' as const, figure: 'quarter' },
  ],
  sound: 'click' as const,
  click_volume: 1,
  accent_volume: 1,
};

/// Smoke-coverage for the visibilitychange handler that re-resumes the
/// AudioContext when the popup tab becomes visible again. The full audio
/// graph (oscillators, gain, scheduler worker) is mocked — we only care
/// that `ctx.resume()` is called on `visibilitychange → visible` while
/// `isPlaying` is true, and *not* called when stopped.

class FakeOsc {
  frequency = { setValueAtTime: vi.fn() };
  connect = vi.fn();
  start = vi.fn();
  stop = vi.fn();
  onended: (() => void) | null = null;
}

class FakeGain {
  gain = { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() };
  connect = vi.fn();
  disconnect = vi.fn();
}

class FakeAudioContext {
  state: 'suspended' | 'running' = 'suspended';
  currentTime = 0;
  destination = {};
  resume = vi.fn(async () => {
    this.state = 'running';
  });
  close = vi.fn(async () => {});
  createOscillator = vi.fn(() => new FakeOsc());
  createGain = vi.fn(() => new FakeGain());
}

let lastCtx: FakeAudioContext | null = null;

beforeEach(() => {
  // The engine now pulls a shared, app-wide AudioContext singleton. Drop any
  // instance a prior test created so our stubbed ctor is the one constructed
  // (and `lastCtx` is repopulated) on the next `start()`.
  void releaseSharedAudioContext();
  lastCtx = null;
  function AudioContextCtor() {
    lastCtx = new FakeAudioContext();
    return lastCtx;
  }
  vi.stubGlobal('AudioContext', AudioContextCtor);
  // Worker is optional in the engine — leave undefined so the scheduler
  // worker creation short-circuits and stop() is a no-op.
  vi.stubGlobal('Worker', undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const setVisibility = (state: 'visible' | 'hidden') => {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => state,
  });
  document.dispatchEvent(new Event('visibilitychange'));
};

describe('useMetronomeEngine — visibilitychange resume', () => {
  it('resumes the AudioContext when visible while playing and ctx is suspended', () => {
    const { result } = renderHook(() => useMetronomeEngine(cfg));

    act(() => {
      result.current.start();
    });
    // start() already called resume once — clear so we can assert on the
    // visibilitychange-driven call below.
    expect(lastCtx).not.toBeNull();
    lastCtx!.resume.mockClear();
    lastCtx!.state = 'suspended';

    act(() => {
      setVisibility('hidden');
      setVisibility('visible');
    });

    expect(lastCtx!.resume).toHaveBeenCalledTimes(1);
  });

  it('does not resume when visible but the metronome is stopped', () => {
    const { result } = renderHook(() => useMetronomeEngine(cfg));

    act(() => {
      result.current.start();
      result.current.stop();
    });
    lastCtx!.resume.mockClear();
    lastCtx!.state = 'suspended';

    act(() => {
      setVisibility('visible');
    });

    expect(lastCtx!.resume).not.toHaveBeenCalled();
  });

  it('does not resume when ctx is already running (no-op fast path)', () => {
    const { result } = renderHook(() => useMetronomeEngine(cfg));

    act(() => {
      result.current.start();
    });
    lastCtx!.resume.mockClear();
    lastCtx!.state = 'running';

    act(() => {
      setVisibility('visible');
    });

    expect(lastCtx!.resume).not.toHaveBeenCalled();
  });

  it('removes the listener on unmount', () => {
    const removeSpy = vi.spyOn(document, 'removeEventListener');
    const { unmount } = renderHook(() => useMetronomeEngine(cfg));
    unmount();
    expect(
      removeSpy.mock.calls.some(([event]) => event === 'visibilitychange'),
    ).toBe(true);
  });

  // Regression: a hardened CSP (`worker-src 'self'`) blocks `blob:` workers
  // in the bundled .dmg and `new Worker(blobUrl)` throws synchronously.
  // Without a fallback the metronome flips to "playing" but never schedules
  // a single note → silent. The fallback path swaps in `setInterval` so the
  // scheduler still runs.
  it('falls back to setInterval scheduling when Worker construction fails', () => {
    const setIntervalSpy = vi.spyOn(window, 'setInterval');
    const { result, unmount } = renderHook(() => useMetronomeEngine(cfg));

    act(() => {
      result.current.start();
    });

    const calledForScheduler = setIntervalSpy.mock.calls.some(
      ([, ms]) => typeof ms === 'number' && ms > 0 && ms < 100,
    );
    expect(calledForScheduler).toBe(true);

    act(() => {
      result.current.stop();
    });
    unmount();
    setIntervalSpy.mockRestore();
  });
});
