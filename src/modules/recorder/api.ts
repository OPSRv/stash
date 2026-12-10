import { invoke } from '@tauri-apps/api/core';
import type { CropRect, Recording } from './recorder.constants';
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
  /** Label of the camera that shot a video take. */
  camera?: string;
  /** Initial A/V offset applied while muxing (ms, > 0 = audio delayed) —
   *  the remembered calibration for `camera`. */
  avOffsetMs?: number;
  /** Set when the take was captured through plugin FX: the processed audio
   *  from the plugin host replaces the web audio (aligned by start times). */
  fx?: { web_start_ms: number; web_has_audio: boolean };
  /** Cut leading / trailing silence (count-in pre-roll, the reach for Stop).
   *  When it trims, the returned `note` says how much. */
  autoTrim?: boolean;
}): Promise<Recording> => invoke('recorder_finish', args);

/** Drop an open take and its partial file. */
export const recorderAbort = (takeId: string): Promise<void> =>
  invoke('recorder_abort', { takeId });

export const recorderRename = (id: string, name: string): Promise<Recording> =>
  invoke('recorder_rename', { id, name });

export const recorderSetFavorite = (id: string, favorite: boolean): Promise<Recording> =>
  invoke('recorder_set_favorite', { id, favorite });

/** Set the take's TOTAL A/V offset (ms, > 0 = audio delayed). The backend
 *  losslessly remuxes the file in place by the delta from the current one. */
export const recorderSetAvOffset = (id: string, offsetMs: number): Promise<Recording> =>
  invoke('recorder_set_av_offset', { id, offsetMs });

/** Cut the take to [startMs, endMs] — re-encodes the file in place. */
export const recorderTrim = (id: string, startMs: number, endMs: number): Promise<Recording> =>
  invoke('recorder_trim', { id, startMs, endMs });

/** Export a cropped copy of a video take as a NEW recording (the original is
 *  untouched). `rect` is normalized to the source frame; `startMs`/`endMs`
 *  limit the export to a range. */
export const recorderCrop = (args: {
  id: string;
  rect: CropRect;
  startMs?: number;
  endMs?: number;
}): Promise<Recording> => invoke('recorder_crop', args);

/** JPEG poster (`data:` URL) for a video take; null when unavailable. */
export const recorderThumbnail = (id: string): Promise<string | null> =>
  invoke('recorder_thumbnail', { id });

export const recorderDelete = (id: string): Promise<void> =>
  invoke('recorder_delete', { id });

/** Playback rides the shared media server — the recorder audio dir is
 *  registered as an Audio root in `lib.rs`, so the generic command resolves it. */
export const recorderStreamUrl = (path: string): Promise<string> =>
  invoke('media_stream_url', { path });

/** Stream URL with a cache-buster — takes are rewritten in place (trim / A/V
 *  sync), so each edit bumps `revision` to force a fresh fetch. The media
 *  server ignores unknown query params. */
export const recorderStreamUrlAt = async (path: string, revision: number): Promise<string> => {
  const url = await recorderStreamUrl(path);
  if (revision <= 0) return url;
  return `${url}${url.includes('?') ? '&' : '?'}v=${revision}`;
};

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
