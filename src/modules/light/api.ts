import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';

export type LightShape = 'full' | 'frame' | 'left' | 'right';

export type LightSettings = {
  /** CoreGraphics display ids; empty = the main display. */
  displays: number[];
  /** 0–100 %. */
  brightness: number;
  /** 2700–6500 K. */
  kelvin: number;
  shape: LightShape;
  /** Frame width in points (shape `frame`). */
  frameThickness: number;
  boost: boolean;
  autoWithRec: boolean;
  autoAtCountIn: boolean;
};

export type LightSnapshot = {
  on: boolean;
  /** Turned on by auto mode — goes off again after the take. */
  auto: boolean;
  settings: LightSettings;
};

export type LightDisplay = {
  id: number;
  name: string;
  main: boolean;
  builtin: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
  /** The display's own backlight can be boosted. */
  supportsBrightness: boolean;
};

export const KELVIN_MIN = 2700;
export const KELVIN_MAX = 6500;
export const THICKNESS_MIN = 8;
export const THICKNESS_MAX = 600;
/** Global hotkey registered by Rust. */
export const LIGHT_HOTKEY = '⌃⌥L';

export const LIGHT_STATE_EVENT = 'light:state';

export const lightDisplays = (): Promise<LightDisplay[]> => invoke('light_displays');
export const lightGet = (): Promise<LightSnapshot> => invoke('light_get');
export const lightSet = (patch: Partial<LightSettings>): Promise<LightSnapshot> =>
  invoke('light_set', { patch });
export const lightOn = (): Promise<LightSnapshot> => invoke('light_on');
export const lightOff = (): Promise<LightSnapshot> => invoke('light_off');
export const lightToggle = (): Promise<LightSnapshot> => invoke('light_toggle');

export const onLightState = (cb: (s: LightSnapshot) => void): Promise<UnlistenFn> =>
  listen<LightSnapshot>(LIGHT_STATE_EVENT, (e) => cb(e.payload));

/** Track just the on/off flag (popup Esc handling). Returns an unsubscribe. */
export const subscribeLightOn = (cb: (on: boolean) => void): (() => void) => {
  let disposed = false;
  void lightGet()
    .then((s) => {
      if (!disposed) cb(s.on);
    })
    .catch(() => {});
  const un = onLightState((s) => cb(s.on));
  return () => {
    disposed = true;
    void un.then((f) => f()).catch(() => {});
  };
};
