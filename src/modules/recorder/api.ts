import { invoke } from '@tauri-apps/api/core';
import type { Recording } from './recorder.constants';
import type { FxDevices, FxPatch, FxPlugin, FxParam, FxStatus } from './fx/fx.types';

export const recorderList = (): Promise<Recording[]> => invoke('recorder_list');

/** Open a streamed take on disk; returns the take id for `recorderChunk`. */
export const recorderBegin = (ext: string): Promise<string> => invoke('recorder_begin', { ext });

/** Append an encoded chunk. Sent as a raw IPC body — no JSON number array —
 *  so a 1080p camera stream stays cheap. */
export const recorderChunk = (takeId: string, bytes: Uint8Array): Promise<void> =>
  invoke('recorder_chunk', bytes, { headers: { 'x-take-id': takeId } });

export const recorderFinish = (args: {
  takeId: string;
  durationMs: number;
  name?: string;
  device?: string;
  hasVideo: boolean;
  /** Set when the take was captured through plugin FX: the processed audio
   *  from the plugin host replaces the web audio (aligned by start times). */
  fx?: { web_start_ms: number; web_has_audio: boolean };
}): Promise<Recording> => invoke('recorder_finish', args);

/** Drop an open take and its partial file. */
export const recorderAbort = (takeId: string): Promise<void> =>
  invoke('recorder_abort', { takeId });

export const recorderRename = (id: string, name: string): Promise<Recording> =>
  invoke('recorder_rename', { id, name });

export const recorderSetFavorite = (id: string, favorite: boolean): Promise<Recording> =>
  invoke('recorder_set_favorite', { id, favorite });

export const recorderDelete = (id: string): Promise<void> =>
  invoke('recorder_delete', { id });

/** Playback rides the shared media server — the recorder audio dir is
 *  registered as an Audio root in `lib.rs`, so the generic command resolves it. */
export const recorderStreamUrl = (path: string): Promise<string> =>
  invoke('media_stream_url', { path });

// ---- Plugin FX (VST3 / AU host sidecar) ----

export const fxStatus = (): Promise<FxStatus> => invoke('recorder_fx_status');

/** Download the plugin host; progress arrives on `recorder:fx:install`. */
export const fxInstall = (): Promise<FxStatus> => invoke('recorder_fx_install');

/** Installed effect plugins (cached; `rescan` probes the plugin folders again). */
export const fxPlugins = (rescan = false): Promise<FxPlugin[]> =>
  invoke('recorder_fx_plugins', { rescan });

export const fxDevices = (): Promise<FxDevices> => invoke('recorder_fx_devices');

export const fxEnable = (enabled: boolean): Promise<FxStatus> =>
  invoke('recorder_fx_enable', { enabled });

export const fxSetConfig = (patch: FxPatch): Promise<FxStatus> =>
  invoke('recorder_fx_set_config', { patch });

export const fxAdd = (plugin: FxPlugin): Promise<FxStatus> => invoke('recorder_fx_add', { plugin });

export const fxRemove = (key: string): Promise<FxStatus> => invoke('recorder_fx_remove', { key });

export const fxMove = (key: string, to: number): Promise<FxStatus> =>
  invoke('recorder_fx_move', { key, to });

export const fxBypass = (key: string, on: boolean): Promise<FxStatus> =>
  invoke('recorder_fx_bypass', { key, on });

/** Open the plugin's own window (shown by the plugin host). */
export const fxOpenEditor = (key: string): Promise<void> =>
  invoke('recorder_fx_open_editor', { key });

export const fxParams = (key: string): Promise<FxParam[]> => invoke('recorder_fx_params', { key });

export const fxSetParam = (key: string, id: number, value: number): Promise<void> =>
  invoke('recorder_fx_set_param', { key, id, value });

/** Start capturing the processed signal into an open take. */
export const fxRecordStart = (takeId: string): Promise<void> =>
  invoke('recorder_fx_record_start', { takeId });
