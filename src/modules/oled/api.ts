import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';

/** `GET /api/info` from the ESP32; every field is optional. */
export interface OledDeviceInfo {
  name: string | null;
  fw: string | null;
  ip: string | null;
  rssi: number | null;
  uptime: number | null;
}

export interface OledScreen {
  title: string;
  text: string;
  progress: number | null;
}

export interface OledStatus {
  enabled: boolean;
  host: string;
  connected: boolean;
  last_error: string | null;
  last_ok_ms: number | null;
  device: OledDeviceInfo | null;
  /** Last frame the device accepted. */
  screen: OledScreen | null;
}

export const oledStatus = () => invoke<OledStatus>('oled_status');

export const oledSetEnabled = (enabled: boolean) =>
  invoke<OledStatus>('oled_set_enabled', { enabled });

export const oledSetHost = (host: string) => invoke<OledStatus>('oled_set_host', { host });

export const oledSendText = (text: string, title?: string, holdSec?: number) =>
  invoke<OledStatus>('oled_send_text', { text, title, holdSec });

export const oledRefreshInfo = () => invoke<OledStatus>('oled_refresh_info');

/** Pushed by Rust on connection transitions and settings changes. */
export const onOledStatus = (cb: (s: OledStatus) => void): Promise<UnlistenFn> =>
  listen<OledStatus>('oled:status', (e) => cb(e.payload));
