import { invoke } from '@tauri-apps/api/core';
import { emit, listen, type UnlistenFn } from '@tauri-apps/api/event';

const THEME_EVENT = 'stash:theme-changed';

export type ThemeMode = 'dark' | 'light' | 'auto';

export type AccentKey =
  | 'blue'
  | 'indigo'
  | 'purple'
  | 'pink'
  | 'rose'
  | 'red'
  | 'orange'
  | 'amber'
  | 'green'
  | 'teal'
  | 'cyan'
  | 'graphite'
  | 'lime';

export type ThemeSettings = {
  mode: ThemeMode;
  blur: number; // px, 0–60; radius of the window blur behind the popup
  paneOpacity: number; // 0.0–1.0; 1 = solid, 0 = fully see-through
  accent: AccentKey;
};

export const DEFAULT_THEME: ThemeSettings = {
  mode: 'dark',
  blur: 30,
  paneOpacity: 0.5,
  accent: 'lime',
};

/// One accent swatch. `fg` is the text/icon colour placed *on* an accent
/// fill (buttons, checked toggles, active segments). `light` overrides the
/// swatch when the light theme is active: every preset whose dark-theme hex
/// reads below 4.5:1 as text on white gets a deeper (Tailwind 700-ish) shade
/// so accent-coloured labels stay readable. Graphite already passes.
export type AccentSwatch = {
  hex: string;
  rgb: string;
  fg: string;
};

export type AccentPreset = AccentSwatch & {
  label: string;
  light?: AccentSwatch;
};

export const ACCENTS: Record<AccentKey, AccentPreset> = {
  lime: {
    label: 'Lime',
    hex: '#B6F24A',
    rgb: '182, 242, 74',
    fg: '#111111',
    light: { hex: '#4D7A00', rgb: '77, 122, 0', fg: '#ffffff' },
  },
  blue: {
    label: 'Blue',
    hex: '#2F7AE5',
    rgb: '47, 122, 229',
    fg: '#ffffff',
    light: { hex: '#2563EB', rgb: '37, 99, 235', fg: '#ffffff' },
  },
  indigo: {
    label: 'Indigo',
    hex: '#6366F1',
    rgb: '99, 102, 241',
    fg: '#ffffff',
    light: { hex: '#4F46E5', rgb: '79, 70, 229', fg: '#ffffff' },
  },
  purple: {
    label: 'Purple',
    hex: '#8B5CF6',
    rgb: '139, 92, 246',
    fg: '#ffffff',
    light: { hex: '#7C3AED', rgb: '124, 58, 237', fg: '#ffffff' },
  },
  pink: {
    label: 'Pink',
    hex: '#EC4899',
    rgb: '236, 72, 153',
    fg: '#ffffff',
    light: { hex: '#BE185D', rgb: '190, 24, 93', fg: '#ffffff' },
  },
  rose: {
    label: 'Rose',
    hex: '#F43F5E',
    rgb: '244, 63, 94',
    fg: '#ffffff',
    light: { hex: '#BE123C', rgb: '190, 18, 60', fg: '#ffffff' },
  },
  red: {
    label: 'Red',
    hex: '#EF4444',
    rgb: '239, 68, 68',
    fg: '#ffffff',
    light: { hex: '#B91C1C', rgb: '185, 28, 28', fg: '#ffffff' },
  },
  orange: {
    label: 'Orange',
    hex: '#F97316',
    rgb: '249, 115, 22',
    fg: '#ffffff',
    light: { hex: '#C2410C', rgb: '194, 65, 12', fg: '#ffffff' },
  },
  amber: {
    label: 'Amber',
    hex: '#F59E0B',
    rgb: '245, 158, 11',
    fg: '#111111',
    light: { hex: '#B45309', rgb: '180, 83, 9', fg: '#ffffff' },
  },
  green: {
    label: 'Green',
    hex: '#22C55E',
    rgb: '34, 197, 94',
    fg: '#ffffff',
    light: { hex: '#15803D', rgb: '21, 128, 61', fg: '#ffffff' },
  },
  teal: {
    label: 'Teal',
    hex: '#14B8A6',
    rgb: '20, 184, 166',
    fg: '#ffffff',
    light: { hex: '#0F766E', rgb: '15, 118, 110', fg: '#ffffff' },
  },
  cyan: {
    label: 'Cyan',
    hex: '#06B6D4',
    rgb: '6, 182, 212',
    fg: '#111111',
    light: { hex: '#0E7490', rgb: '14, 116, 144', fg: '#ffffff' },
  },
  graphite: { label: 'Graphite', hex: '#6B7280', rgb: '107, 114, 128', fg: '#ffffff' },
};

const prefersLight = () =>
  typeof window !== 'undefined' &&
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-color-scheme: light)').matches;

/// Write the theme to the document root: sets the `.light`/`.dark` class and
/// overrides the `--stash-*` CSS variables used by tokens.css.
export const applyTheme = (t: ThemeSettings) => {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  const light = t.mode === 'light' || (t.mode === 'auto' && prefersLight());
  root.classList.toggle('light', light);
  root.classList.toggle('dark', !light);
  const blur = Math.max(0, Math.min(60, t.blur));
  const opacity = Math.max(0, Math.min(1, t.paneOpacity));
  root.style.setProperty(
    light ? '--stash-pane-opacity-light' : '--stash-pane-opacity-dark',
    opacity.toFixed(3)
  );
  root.style.setProperty('--stash-surface-opacity', opacity.toFixed(3));
  const preset = ACCENTS[t.accent] ?? ACCENTS.blue;
  const accent = light ? (preset.light ?? preset) : preset;
  root.style.setProperty('--stash-accent', accent.hex);
  root.style.setProperty('--stash-accent-rgb', accent.rgb);
  root.style.setProperty('--accent-fg', accent.fg);
  // Window-level blur radius behind the popup (WindowServer gaussian).
  invoke('set_popup_vibrancy', { strength: blur }).catch(() => {});
  // Keep the popup's NSAppearance in step with the in-app theme (native
  // menus, form controls and scroll indicators follow it).
  invoke('set_popup_appearance', { mode: t.mode }).catch(() => {});
};

/// Broadcast a theme change to every open Tauri window so floating shells
/// (popup, notes, music, translator) re-apply CSS vars without
/// needing a restart.
export const broadcastTheme = (t: ThemeSettings) => {
  emit(THEME_EVENT, t).catch(() => {});
};

/// Subscribe to remote theme changes; call from any shell that does not own
/// the Settings window so its document picks up new accent/blur/opacity.
export const subscribeTheme = (onChange: (t: ThemeSettings) => void): Promise<UnlistenFn> =>
  listen<ThemeSettings>(THEME_EVENT, (e) => onChange(e.payload));
