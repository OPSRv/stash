import { useEffect } from 'react';
import { listen } from '@tauri-apps/api/event';
import { clearActivity, reportActivity } from '../shared/activity/activityStore';
import { lightGet, lightOff, onLightState, type LightSnapshot } from '../modules/light/api';
import { fxStatus } from '../modules/recorder/api';
import type { FxStatus } from '../modules/recorder/fx/fx.types';
import { getState as pomodoroGetState, type SessionSnapshot } from '../modules/pomodoro/api';
import { listJobs as separatorListJobs, type SeparatorJob } from '../modules/separator/api';

/// Feeds the "Active now" strip with activities whose state lives in Rust
/// and can start without their tab ever mounting (assistant / Telegram / CLI,
/// global hotkeys): screen light, plugin-FX host, pomodoro, stem separation.
/// Listen-only — one status query per source at startup, then the modules'
/// existing events. Frontend-owned activities (metronome, drums, tuner,
/// recorder) report themselves from their own components.

/** Subscribe to a Tauri event; returns a synchronous disposer. */
const on = <T>(event: string, cb: (payload: T) => void): (() => void) => {
  const un = listen<T>(event, (e) => cb(e.payload));
  return () => {
    void un.then((f) => f()).catch(() => {});
  };
};

/** Run `query` once, ignoring the result after disposal. */
const once = <T>(query: () => Promise<T>, cb: (v: T) => void, alive: () => boolean) => {
  query()
    .then((v) => {
      if (alive()) cb(v);
    })
    .catch(() => {});
};

// ── Light ────────────────────────────────────────────────────────────────

const applyLight = (s: LightSnapshot | null | undefined) => {
  if (!s?.on || !s.settings) return clearActivity('light');
  reportActivity({
    id: 'light',
    label: 'Light',
    detail: `${s.settings.brightness}% · ${s.settings.kelvin} K`,
    target: { tab: 'studio', section: 'light' },
    stop: { title: 'Turn light off', run: stopLight },
  });
};
const stopLight = () => {
  void lightOff().catch(() => {});
};

// ── Plugin FX ────────────────────────────────────────────────────────────

const applyFx = (s: FxStatus | null | undefined) => {
  if (!s?.engine) return clearActivity('fx');
  const live = (s.config?.chain ?? []).filter((slot) => !slot.bypass);
  const detail =
    live.length === 0
      ? 'No active plugins'
      : live.length === 1
        ? live[0].name
        : `${live[0].name} + ${live.length - 1}`;
  reportActivity({
    id: 'fx',
    label: 'Plugin FX',
    detail,
    target: { tab: 'studio', section: 'recorder' },
    destination: 'Recorder',
  });
};

// ── Pomodoro ─────────────────────────────────────────────────────────────

const applyPomodoro = (s: SessionSnapshot | null | undefined) => {
  if (!s || (s.status !== 'running' && s.status !== 'paused')) return clearActivity('pomodoro');
  const block = s.blocks?.[s.current_idx]?.name;
  const running = s.status === 'running';
  reportActivity({
    id: 'pomodoro',
    label: 'Pomodoro',
    detail: running ? block : ['Paused', block].filter(Boolean).join(' · '),
    // Running: the chip counts down on its own between state events.
    until: running ? Date.now() + Math.max(0, s.remaining_ms) : undefined,
    target: { tab: 'pomodoro' },
  });
};

// ── Stem separation ──────────────────────────────────────────────────────

const applySeparator = (jobs: Map<string, SeparatorJob>) => {
  const active = [...jobs.values()].filter((j) => j.status === 'queued' || j.status === 'running');
  if (active.length === 0) return clearActivity('separator');
  const running = active.find((j) => j.status === 'running');
  const pct = running ? `${Math.round(running.progress * 100)}%` : 'Queued';
  reportActivity({
    id: 'separator',
    label: 'Stems',
    detail: active.length > 1 ? `${active.length} jobs · ${pct}` : pct,
    target: { tab: 'separator' },
  });
};

export const useShellActivities = (): void => {
  useEffect(() => {
    let alive = true;
    const isAlive = () => alive;
    const disposers: (() => void)[] = [];

    once(lightGet, applyLight, isAlive);
    void onLightState(applyLight).then((f) => {
      if (alive) disposers.push(f);
      else f();
    });

    once(fxStatus, applyFx, isAlive);
    disposers.push(on<FxStatus>('recorder:fx:changed', applyFx));
    disposers.push(on<unknown>('recorder:fx:exited', () => clearActivity('fx')));

    once(pomodoroGetState, applyPomodoro, isAlive);
    disposers.push(on<SessionSnapshot>('pomodoro:state', applyPomodoro));

    const jobs = new Map<string, SeparatorJob>();
    once(
      separatorListJobs,
      (list) => {
        if (!Array.isArray(list)) return;
        // Live events that already arrived are newer than the listing.
        for (const j of list) if (!jobs.has(j.id)) jobs.set(j.id, j);
        applySeparator(jobs);
      },
      isAlive,
    );
    disposers.push(
      on<SeparatorJob>('separator:job', (j) => {
        if (!j?.id) return;
        jobs.set(j.id, j);
        applySeparator(jobs);
      }),
    );

    return () => {
      alive = false;
      disposers.forEach((d) => d());
      ['light', 'fx', 'pomodoro', 'separator'].forEach(clearActivity);
    };
  }, []);
};
