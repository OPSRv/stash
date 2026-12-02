import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';

export interface OledScreen {
  title: string;
  text: string;
  progress: number | null;
}

export interface OledManual {
  title: string;
  text: string;
  remaining_sec: number;
}

/** Stash runs a small HTTP server the device polls (`GET /oled/screen`). */
export interface OledStatus {
  enabled: boolean;
  port: number;
  listening: boolean;
  bind_error: string | null;
  /** This Mac's LAN IPv4 — the address the device should poll. */
  lan_ip: string | null;
  device_online: boolean;
  device_ip: string | null;
  device_fw: string | null;
  last_poll_ms: number | null;
  last_poll_ago_sec: number | null;
  /** Active manual message (Send test, `/oled <text>`), if any. */
  manual: OledManual | null;
  /** Last frame served to the device. */
  screen: OledScreen | null;
}

export const oledStatus = () => invoke<OledStatus>('oled_status');

export const oledSetEnabled = (enabled: boolean) =>
  invoke<OledStatus>('oled_set_enabled', { enabled });

export const oledSetPort = (port: number) => invoke<OledStatus>('oled_set_port', { port });

export const oledSendText = (text: string, title?: string, holdSec?: number) =>
  invoke<OledStatus>('oled_send_text', { text, title, holdSec });

/** Pushed by Rust on listener/device transitions and settings changes. */
export const onOledStatus = (cb: (s: OledStatus) => void): Promise<UnlistenFn> =>
  listen<OledStatus>('oled:status', (e) => cb(e.payload));
