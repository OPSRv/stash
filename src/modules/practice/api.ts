import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { PracticeDashboard, PracticeRange } from './types';

const inTauri = () => typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

/** Plain-Vite dev build (no IPC): an empty journal, or sample data with
 *  `localStorage['stash:practice:demo'] = '1'`. Compiled out of production
 *  builds, so `demo.ts` never ships. */
const devFallback = async (range: PracticeRange): Promise<PracticeDashboard> => {
  const demo = await import('./demo');
  return localStorage.getItem('stash:practice:demo') === '1'
    ? demo.demoDashboard(range)
    : demo.emptyDashboard(range);
};

export const practiceDashboard = (range: PracticeRange): Promise<PracticeDashboard> => {
  if (import.meta.env.DEV && !inTauri()) return devFallback(range);
  return invoke('practice_dashboard', { range });
};

export const practiceDeleteSession = (id: number): Promise<boolean> => {
  if (import.meta.env.DEV && !inTauri()) return Promise.resolve(false);
  return invoke('practice_delete_session', { id });
};

/** Fires whenever the journal changes (a run saved, a take logged, a
 *  delete). Returns the unsubscribe fn. */
export const onPracticeChanged = (cb: () => void): (() => void) => {
  if (!inTauri()) return () => {};
  const un = listen('practice:changed', () => cb());
  return () => {
    void un.then((f) => f()).catch(() => {});
  };
};
