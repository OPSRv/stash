import { invoke } from '@tauri-apps/api/core';
import type { Recording } from './recorder.constants';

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
