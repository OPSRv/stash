import { useCallback, useEffect, useRef, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import {
  fxAdd,
  fxBypass,
  fxEnable,
  fxInstall,
  fxMove,
  fxOpenEditor,
  fxRemove,
  fxSetConfig,
  fxStatus,
} from '../api';
import type { FxMeter, FxPatch, FxPlugin, FxStatus } from './fx.types';

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Subscribe to a Tauri event for the component's lifetime. */
const useTauriEvent = <T>(name: string, handler: (payload: T) => void, enabled = true) => {
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => {
    if (!enabled) return;
    let off: (() => void) | null = null;
    let disposed = false;
    listen<T>(name, (e) => ref.current(e.payload))
      .then((fn) => {
        if (disposed) fn();
        else off = fn;
      })
      .catch(() => {
        /* event bridge unavailable (tests / plain Vite) */
      });
    return () => {
      disposed = true;
      off?.();
    };
  }, [name, enabled]);
};

/**
 * Plugin-FX state for the recorder: the host's status, install progress and
 * every chain / settings action. All mutations come back as a fresh
 * `FxStatus` (also broadcast on `recorder:fx:changed`, so changes made by the
 * assistant show up here too).
 *
 * The engine is restarted automatically when the recorder mounts with FX
 * left on — but only once: after a crash it waits for the user.
 */
export const useFx = () => {
  const [status, setStatus] = useState<FxStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [install, setInstall] = useState<{ received: number; total: number } | null>(null);
  const autoStartedRef = useRef(false);

  const run = useCallback(async (op: () => Promise<FxStatus | void>): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      const next = await op();
      if (next) setStatus(next);
      return true;
    } catch (e) {
      setError(errText(e));
      return false;
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    let alive = true;
    fxStatus()
      .then((s) => {
        if (!alive || !s) return;
        setStatus(s);
        if (s.config.enabled && s.installed && !s.engine && !autoStartedRef.current) {
          autoStartedRef.current = true;
          void run(() => fxEnable(true));
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [run]);

  useTauriEvent<FxStatus>('recorder:fx:changed', setStatus);
  useTauriEvent<{ received: number; total: number; done?: boolean }>('recorder:fx:install', (p) =>
    setInstall(p.done ? null : p),
  );
  useTauriEvent<{ key?: string; message?: string }>('recorder:fx:error', (p) =>
    setError(p.message ?? 'A plugin reported an error.'),
  );
  useTauriEvent<{ message?: string }>('recorder:fx:stream_error', (p) =>
    setError(`Audio device error: ${p.message ?? 'unknown'}`),
  );
  useTauriEvent<unknown>('recorder:fx:exited', () => {
    setStatus((s) => (s ? { ...s, engine: null, host_running: false } : s));
    setError('The plugin host stopped (a plugin may have crashed). Turn FX on to restart it.');
  });

  const active = Boolean(status?.engine);

  return {
    status,
    active,
    error,
    clearError: () => setError(null),
    busy,
    install,
    doInstall: () =>
      run(async () => {
        setInstall({ received: 0, total: 0 });
        try {
          return await fxInstall();
        } finally {
          setInstall(null);
        }
      }),
    enable: (on: boolean) => run(() => fxEnable(on)),
    // Optimistic + quiet: sliders call this on every drag step.
    setConfig: (patch: FxPatch) => {
      setStatus((s) => (s ? { ...s, config: { ...s.config, ...patch } } : s));
      return fxSetConfig(patch)
        .then((next) => {
          setStatus(next);
          return true;
        })
        .catch((e) => {
          setError(errText(e));
          return false;
        });
    },
    add: (p: FxPlugin) => run(() => fxAdd(p)),
    remove: (key: string) => run(() => fxRemove(key)),
    move: (key: string, to: number) => run(() => fxMove(key, to)),
    bypass: (key: string, on: boolean) => run(() => fxBypass(key, on)),
    openEditor: (key: string) => run(() => fxOpenEditor(key)),
  };
};

export type FxController = ReturnType<typeof useFx>;

/** Peak level (0..1, max of both channels) from the FX host's meter events.
 *  Kept in its own hook so only the meter re-renders at 20 Hz. */
export const useFxMeter = (enabled: boolean, side: 'in' | 'out' = 'out'): number => {
  const [level, setLevel] = useState(0);
  useTauriEvent<FxMeter>(
    'recorder:fx:meter',
    (m) => setLevel(Math.min(1, Math.max(m[side]?.[0] ?? 0, m[side]?.[1] ?? 0))),
    enabled,
  );
  useEffect(() => {
    if (!enabled) setLevel(0);
  }, [enabled]);
  return level;
};
