import { invoke } from '@tauri-apps/api/core';
import type { BackingTrack, CropRect, Recording } from './recorder.constants';
import type { TakeFxStatus, Timeline, TimelineOp, TimelineView } from './editor/timeline.types';
import type { FxDevices, FxPatch, FxPlugin, FxParam, FxStatus } from './fx/fx.types';

export const recorderList = (): Promise<Recording[]> => invoke('recorder_list');

/** Open a streamed take on disk; returns the take id for `recorderChunk`.
 *  With `refOf` (an open take's id) it opens that take's reference-mic
 *  sidecar instead — indexed by the main take's `recorderFinish`. */
export const recorderBegin = (ext: string, refOf?: string): Promise<string> =>
  invoke('recorder_begin', { ext, refOf });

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
  /** A reference mic was captured alongside: where its t = 0 sits on the
   *  take's clock (reference start − main start, ms). */
  reference?: { skew_ms: number };
  /** Session backing tracks played under the take: where their t = 0 (the
   *  downbeat, as heard and played along to) sits on the take file's clock
   *  (ms). The backend snapshots the session lanes onto the take with it. */
  backing?: { anchor_ms: number };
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

/** Peaks (0..255) of one track, placed on the take's timeline. */
export type TrackWaveform = {
  peaks: number[];
  /** Where the track's t = 0 sits on the take's timeline (ms). */
  start_ms: number;
  duration_ms: number;
  /** First strong transient (clap / click / pick), ms from the track's OWN
   *  t = 0 — add `start_ms` for the take's timeline. null = none clear. */
  first_click_ms: number | null;
  /** Cache file of the zoomed-in min / max peaks (`recorderPeaksRange`). */
  pyramid?: string | null;
};

/** Min / max peaks of source seconds `fromS`..`toS` from a waveform's
 *  `pyramid`, at the level for `pxPerS` device pixels per second. Wire:
 *  spb · rate · first bucket (u32 LE) · `[min, max]` i8 pairs. */
export const recorderPeaksRange = (file: string, pxPerS: number, fromS: number, toS: number): Promise<ArrayBuffer> =>
  invoke('recorder_peaks_range', { file, pxPerS, fromS, toS });

/** Waveform of the take's own audio or of its reference mic — cached
 *  on disk per file version, so only the first call decodes. */
export const recorderWaveform = (id: string, track: 'audio' | 'reference'): Promise<TrackWaveform> =>
  invoke('recorder_waveform', { id, track });

/** `count` evenly spaced frames (`data:` JPEGs) + the take's frame rate. */
export type TakeFilmstrip = {
  frames: string[];
  fps: number | null;
  /** Width / height of the frames as shown (rotation applied). */
  aspect?: number | null;
};

export const recorderFilmstrip = (id: string, count: number): Promise<TakeFilmstrip> =>
  invoke('recorder_filmstrip', { id, count });

/** Absolute target A/V offset (ms, > 0 = audio delayed) found by lining the
 *  audio up with the reference mic (video takes only). Never changes the file. */
export type AutoSyncResult = { offset_ms: number; confidence: number; confident: boolean };

export const recorderAutosync = (id: string): Promise<AutoSyncResult> =>
  invoke('recorder_autosync', { id });

// ---- Backing tracks ----

/** Lanes of take `recordingId`, or the pending session with `null`. */
export const recorderTracks = (recordingId: string | null): Promise<BackingTrack[]> =>
  invoke('recorder_tracks', { recordingId });

/** Copy an audio file into the recorder's backing folder and add it as a lane
 *  (of the session unless `recordingId`). */
export const recorderTrackImport = (path: string, recordingId?: string): Promise<BackingTrack> =>
  invoke('recorder_track_import', { path, recordingId });

/** Add a rendered WAV (Drums groove) as a session lane. Raw IPC body; the
 *  metadata rides in ASCII headers. */
export const recorderTrackAddWav = (
  wav: Uint8Array,
  meta: { kind: 'drums' | 'file'; durationMs: number; bars?: number; bpm?: number },
): Promise<BackingTrack> =>
  invoke('recorder_track_add_wav', wav, {
    headers: {
      'x-track-kind': meta.kind,
      'x-track-duration-ms': String(Math.round(meta.durationMs)),
      ...(meta.bars ? { 'x-track-bars': String(meta.bars) } : {}),
      ...(meta.bpm ? { 'x-track-bpm': String(meta.bpm) } : {}),
    },
  });

export type BackingPatch = Partial<Pick<BackingTrack, 'name' | 'offset_ms' | 'gain' | 'muted'>>;

export const recorderTrackUpdate = (id: string, patch: BackingPatch): Promise<BackingTrack> =>
  invoke('recorder_track_update', { id, patch });

/** Remove a lane; its file is deleted once no take references it. */
export const recorderTrackRemove = (id: string): Promise<void> =>
  invoke('recorder_track_remove', { id });

/** Peaks of a backing file (cached on disk); `start_ms` is 0. */
export const recorderTrackWaveform = (id: string): Promise<TrackWaveform> =>
  invoke('recorder_track_waveform', { id });

/** Render the take with its unmuted lanes mixed in as a NEW take. */
export const recorderExportMix = (id: string): Promise<Recording> =>
  invoke('recorder_export_mix', { id });

// ---- take editor: non-destructive timeline + render ----

/** The take's timeline (the default one when nothing was edited yet). */
export const recorderTimelineGet = (id: string): Promise<TimelineView> =>
  invoke('recorder_timeline_get', { id });

/** Apply edits on top of revision `baseRev` — rejected with "stale timeline"
 *  when the document moved on meanwhile (refetch and retry). */
export const recorderTimelineApply = (
  id: string,
  ops: TimelineOp[],
  baseRev: number | null,
): Promise<TimelineView> => invoke('recorder_timeline_apply', { id, ops, baseRev });

/** Replace the whole document (undo / redo). */
export const recorderTimelinePut = (
  id: string,
  doc: Timeline,
  baseRev: number | null,
): Promise<TimelineView> => invoke('recorder_timeline_put', { id, doc, baseRev });

/** Drop every edit: the take is back to its default timeline. */
export const recorderTimelineReset = (id: string): Promise<TimelineView> =>
  invoke('recorder_timeline_reset', { id });

/** Freeze state of the take's track insert chains. */
export const recorderTrackFxStatus = (takeId: string): Promise<TakeFxStatus> =>
  invoke('recorder_track_fx_status', { takeId });

/** Render `track`'s plugins (every stale track when omitted; retries failed
 *  ones). `force` re-renders an up-to-date track. Progress on
 *  `recorder:trackfx`. */
export const recorderTrackFxFreeze = (takeId: string, track?: string, force?: boolean): Promise<TakeFxStatus> =>
  invoke('recorder_track_fx_freeze', { takeId, track: track ?? null, force: force ?? null });

/** Play `track`'s dry sound through its plugins LIVE (the plugin-window
 *  host, default output) from `fromMs`, looping `[loopFromMs, loopToMs)` or
 *  the whole track. Position on `recorder:trackfx:audition`. */
export const recorderTrackFxAuditionStart = (
  takeId: string,
  track: string,
  fromMs?: number,
  loop?: { fromMs: number; toMs: number },
): Promise<unknown> =>
  invoke('recorder_track_fx_audition_start', {
    takeId,
    track,
    fromMs: fromMs === undefined ? null : Math.round(fromMs),
    loopFromMs: loop ? Math.round(loop.fromMs) : null,
    loopToMs: loop ? Math.round(loop.toMs) : null,
  });

export const recorderTrackFxAuditionStop = (takeId: string): Promise<void> =>
  invoke('recorder_track_fx_audition_stop', { takeId });

/** Open a track plugin's own window (the plugin-window host; heard live
 *  while the track is auditioned). */
export const recorderTrackFxOpenEditor = (takeId: string, track: string, slot: string): Promise<void> =>
  invoke('recorder_track_fx_open_editor', { takeId, track, slot });

/** Save what plugin windows changed and close them (the editor closed). */
export const recorderTrackFxCloseEditors = (takeId: string): Promise<void> =>
  invoke('recorder_track_fx_close_editors', { takeId });

/** Render the timeline as a NEW take "<name> (<label>)"; progress arrives on
 *  `recorder:render`. */
export const recorderRender = (id: string, label?: string): Promise<Recording> =>
  invoke('recorder_render', { id, opts: label ? { label } : null });

/** Copy (or convert) an audio / video file into take `takeId` and place it
 *  at `atMs` (default 0): a video on a new picture track on top + its sound
 *  linked on a new audio track; `track` places it there instead. */
export const recorderMediaImport = (args: {
  takeId: string;
  path: string;
  track?: string;
  atMs?: number;
}): Promise<TimelineView> => invoke('recorder_media_import', { args });

/** Delete imported media (its clips and file) — not undoable. */
export const recorderMediaRemove = (takeId: string, mediaId: string): Promise<TimelineView> =>
  invoke('recorder_media_remove', { takeId, mediaId });

/** Peaks of an imported file's sound (its t = 0 at 0). */
export const recorderMediaWaveform = (id: string): Promise<TrackWaveform> =>
  invoke('recorder_media_waveform', { id });

/** Filmstrip frames of an imported video. */
export const recorderMediaFilmstrip = (id: string, count: number): Promise<TakeFilmstrip> =>
  invoke('recorder_media_filmstrip', { id, count });

export const recorderRenderCancel = (id: string): Promise<boolean> =>
  invoke('recorder_render_cancel', { id });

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

// ---- Floating camera preview + hidden-popup capture safety ----

/** Tell Rust a take is counting in / recording / saving. While active the
 *  popup is never ordered out (hidden = alpha 0 ghost) so WKWebView keeps
 *  capturing at full speed. `phase` is re-broadcast app-wide as
 *  `recorder:capture` (the screen fill light's auto mode listens). */
export const recorderSetCaptureActive = (active: boolean, phase: string): Promise<void> =>
  invoke('recorder_set_capture_active', { active, phase });

// ---- Screen fill light (floating preview's light button) ----
// The Light module owns these commands; the camera window calls them by name
// so its bundle never pulls the Light module in.

/** Light on/off snapshot (subset of `light:state`). */
export type FloatLightState = { on: boolean };

/** Event the Light module broadcasts on every change. */
export const LIGHT_STATE_EVENT = 'light:state';

export const floatLightGet = (): Promise<FloatLightState> => invoke('light_get');

export const floatLightToggle = (): Promise<FloatLightState> => invoke('light_toggle');

/** Show (or re-target) the floating preview on this camera. */
export const cameraFloatOpen = (deviceId: string | null, label: string | null): Promise<void> =>
  invoke('camera_float_open', { config: { deviceId, label } });

/** Hide the floating preview and release its camera. */
export const cameraFloatClose = (): Promise<void> => invoke('camera_float_close');

/** Camera the floating preview should show right now (`null` = none). */
export const cameraFloatConfig = (): Promise<{ deviceId: string | null } | null> =>
  invoke('camera_float_config');

/** Resize the floating preview (aspect locked, clamped by Rust). */
export const cameraFloatResize = (width: number): Promise<[number, number]> =>
  invoke('camera_float_resize', { width });

/** REC / Stop / Show Stash from the floating preview. */
export const cameraFloatCommand = (
  action: 'start' | 'stop' | 'toggle' | 'show_stash',
): Promise<void> => invoke('camera_float_command', { action });
