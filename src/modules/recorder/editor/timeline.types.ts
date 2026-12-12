/** Non-destructive timeline of a take — mirrors `src-tauri/src/modules/
 *  recorder/timeline.rs` (serde shapes, snake_case on the wire). */

export type TrackKind = 'video' | 'audio';
export type SourceKind = 'take' | 'reference' | 'backing' | 'media';
export type StreamKind = 'video' | 'audio';

export type SourceRef = { kind: SourceKind; id?: string };

export type Clip = {
  /** Stable, unique across the document. */
  id: string;
  source: SourceRef;
  stream: StreamKind;
  src_in_ms: number;
  src_out_ms: number;
  /** Where the clip starts on the take's timeline (ms). */
  at_ms: number;
  /** The clip's own level (dB) on top of the track fader — sound clips. */
  gain_db: number;
  /** Linear fades (sound from / to silence, picture from / to black);
   *  in + out never exceed the clip. */
  fade_in_ms: number;
  fade_out_ms: number;
  /** Clips sharing a link move / cut / delete together (V1 ↔ A1 of the take). */
  link?: string;
};

export type ClipEdge = 'start' | 'end';

export type Track = {
  id: string;
  kind: TrackKind;
  name: string;
  gain_db: number;
  /** −1 hard left … 0 centre … 1 hard right. */
  pan: number;
  muted: boolean;
  solo: boolean;
  clips: Clip[];
  /** Insert chain (sound tracks; `timeline_fx.rs`) — between the clips and
   *  the fader. Absent when empty. */
  fx?: TrackFxSlot[];
  /** The whole chain is bypassed (absent = false). */
  fx_bypass?: boolean;
};

/** One plugin of a track's insert chain. Field order matches the backend's
 *  serde order (documents are compared as JSON). */
export type TrackFxSlot = {
  /** Stable, unique within the track. */
  key: string;
  format: 'vst3' | 'au';
  path: string;
  uid: string;
  name: string;
  vendor: string;
  bypass: boolean;
  /** SHA-256 of the stored plugin state; absent = the plugin's defaults. */
  state?: string;
};

/** A scanned plugin to insert. */
export type TrackFxPlugin = { format: 'vst3' | 'au'; path: string; uid: string; name: string; vendor: string };

export type Master = { gain_db: number; muted: boolean };

export type Timeline = { version: 1; master: Master; tracks: Track[] };

/** One edit (`timeline::Op`). */
export type TimelineOp =
  | {
      op: 'set_track';
      track: string;
      gain_db?: number;
      pan?: number;
      muted?: boolean;
      solo?: boolean;
      name?: string;
    }
  | { op: 'set_master'; gain_db?: number; muted?: boolean }
  /** Shift every clip so the first one's source t = 0 sits at `offset_ms`. */
  | { op: 'place_track'; track: string; offset_ms: number }
  /** Razor at `at_ms`: `clip` (+ its links), else `tracks`, else every track. */
  | { op: 'split_at'; at_ms: number; tracks?: string[]; clip?: string }
  /** Move one edge to `to_ms` (clamped); `ripple` = later clips follow. */
  | { op: 'trim_clip'; clip: string; edge: ClipEdge; to_ms: number; ripple?: boolean }
  /** Move `clip` (+ its links) to start at `to_ms`, optionally onto `track`; overwrites. */
  | { op: 'move_clip'; clip: string; to_ms: number; track?: string }
  /** Slip: shift the source window of `clip` (+ its links) by `delta_ms` under a fixed timeline window. */
  | { op: 'slip_clip'; clip: string; delta_ms: number }
  /** Lift / ripple-delete; linked clips go too unless `only`. */
  | { op: 'delete_clips'; clips: string[]; ripple?: boolean; only?: boolean }
  /** Cut `[from_ms, to_ms)` out of `tracks` (default all); `ripple` closes the gap. */
  | { op: 'delete_range'; from_ms: number; to_ms: number; tracks?: string[]; ripple?: boolean }
  | { op: 'set_link'; clips: string[]; linked: boolean }
  /** Clip level / fades; `linked` = the whole link group (level: sound only). */
  | { op: 'set_clip'; clip: string; gain_db?: number; fade_in_ms?: number; fade_out_ms?: number; linked?: boolean }
  /** New empty `v<n>` / `a<n>`; `index` among tracks of its kind (0 = top). */
  | { op: 'add_track'; kind: TrackKind; name?: string; index?: number }
  /** Only tracks the user added (`isUserTrack`). */
  | { op: 'remove_track'; track: string }
  | { op: 'move_track'; track: string; to_index: number }
  /** Place a window of `source` at `at_ms` (overwrites); `linked_track` gets its other stream. */
  | {
      op: 'insert_clip';
      track: string;
      source: SourceRef;
      at_ms: number;
      src_in_ms?: number;
      src_out_ms?: number;
      linked_track?: string;
    }
  /** Copy clips (+ link groups unless `only`) so the earliest starts at `at_ms`. */
  | { op: 'duplicate_clips'; clips: string[]; at_ms: number; track?: string; only?: boolean }
  /** Insert a plugin at `index` (default last); `key` = the slot key to use. */
  | { op: 'add_track_fx'; track: string; plugin: TrackFxPlugin; index?: number; key?: string }
  /** Slots are named by key, 1-based position or name fragment. */
  | { op: 'remove_track_fx'; track: string; slot: string }
  | { op: 'move_track_fx'; track: string; slot: string; to_index: number }
  /** Bypass a slot and / or point it at a stored state (SHA-256). */
  | { op: 'set_track_fx'; track: string; slot: string; bypass?: boolean; state?: string }
  | { op: 'bypass_track_fx'; track: string; on: boolean };

/** A file the document's clips read. */
export type MediaItem = {
  kind: SourceKind;
  id?: string;
  name: string;
  file_path: string;
  duration_ms: number | null;
  has_video: boolean;
  has_audio: boolean;
};

/** `recorder_timeline_*` result and the `recorder:timeline` payload. */
export type TimelineView = {
  recording_id: string;
  doc: Timeline;
  rev: number;
  /** False = the default document (nothing edited yet). */
  stored: boolean;
  media: MediaItem[];
};

/** `recorder:render` payload. */
export type RenderEvent = {
  recording_id: string;
  phase: 'running' | 'done' | 'error' | 'cancelled';
  /** While running: freezing track plugins, then the ffmpeg mix. */
  stage?: 'effects' | 'mix';
  progress: number;
  error?: string;
  /** The new take (`done`). */
  created?: import('../recorder.constants').Recording;
};

/** Freeze state of a track's insert chain (`track_fx::FxPhase`). */
export type TrackFxPhase = 'none' | 'stale' | 'rendering' | 'ready' | 'error';
/** Whether the plugin host can render track FX. */
export type FxHostState = 'ready' | 'missing' | 'outdated';

export type TrackFxStatus = {
  track_id: string;
  state: TrackFxPhase;
  progress?: number;
  error?: string;
  /** Key of the slot that failed. */
  error_slot?: string;
  /** The wet file the preview plays: the current render when `fresh`, else
   *  one of the same clips under older plugin settings. */
  file_path?: string;
  fresh: boolean;
  wet_len_ms?: number;
  tail_ms: number;
};

/** `recorder_track_fx_status` result and the `recorder:trackfx` payload
 *  (`partial` = only the listed tracks changed — progress ticks). */
export type TakeFxStatus = {
  recording_id: string;
  host: FxHostState;
  tracks: TrackFxStatus[];
  partial: boolean;
  /** The host can play a live audition (false = an older host: update it). */
  audition?: boolean;
};

/** `recorder:trackfx:audition` — a live audition's position (~10 / s). */
export type TrackFxAudition = {
  recording_id: string;
  track: string;
  pos_ms: number;
  playing: boolean;
  peak?: number;
};

export const VIDEO_TRACK = 'v1';
export const AUDIO_TRACK = 'a1';
export const REF_TRACK = 'ref';
const BACKING_PREFIX = 'b:';

/** Fader range (dB); the bottom is silence. */
export const GAIN_DB_MIN = -60;
export const GAIN_DB_MAX = 12;

/** Default fades of ⌘D (`timeline_tracks::DEFAULT_*_FADE_MS`). */
export const DEFAULT_AUDIO_FADE_MS = 10;
export const DEFAULT_VIDEO_FADE_MS = 500;

/** A track the user added — the only kind `remove_track` takes
 *  (`timeline::is_user_track`). */
export const isUserTrack = (id: string): boolean =>
  !(id === VIDEO_TRACK || id === AUDIO_TRACK || id === REF_TRACK || id.startsWith(BACKING_PREFIX));

export const backingTrackId = (laneId: string) => `${BACKING_PREFIX}${laneId}`;
export const laneIdOf = (trackId: string): string | null =>
  trackId.startsWith(BACKING_PREFIX) ? trackId.slice(BACKING_PREFIX.length) : null;

/** dB → linear; the fader floor is silence (same rule as `db_to_linear`). */
export const dbToLinear = (db: number): number =>
  !Number.isFinite(db) || db <= GAIN_DB_MIN ? 0 : 10 ** (db / 20);

/** Fader readout: "−6.0", "+3.5", "0.0", "−∞". */
export const formatGainDb = (db: number): string => {
  if (db <= GAIN_DB_MIN) return '−∞';
  const v = Math.abs(db) < 0.05 ? 0 : db;
  return `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(1)}`;
};

/** Pan readout: "C", "L 40", "R 100". */
export const formatPan = (pan: number): string => {
  const p = Math.round(pan * 100);
  return p === 0 ? 'C' : p < 0 ? `L ${-p}` : `R ${p}`;
};

/** Where the track's first clip's source t = 0 sits (ms) — what dragging a
 *  backing lane used to move (`place_track`). */
export const trackOrigin = (t: Track): number => {
  const c = t.clips[0];
  return c ? c.at_ms - c.src_in_ms : 0;
};

export const clipLen = (c: Clip): number => Math.max(0, c.src_out_ms - c.src_in_ms);
export const clipEnd = (c: Clip): number => c.at_ms + clipLen(c);

/** Source length used for "to the end" (`timeline::UNBOUNDED_MS`). */
export const UNBOUNDED_MS = 86_400_000;

/** Where the programme ends (ms) — `timeline::programme_end_ms`: the end of
 *  the take's own clips and of imported media; with none, the last clip of
 *  known length. */
export const programmeEndMs = (doc: Timeline, takeLenMs: number): number => {
  let spine = -1;
  let any = 0;
  for (const t of doc.tracks) {
    for (const c of t.clips) {
      const bounded = c.src_out_ms < UNBOUNDED_MS;
      if (bounded) any = Math.max(any, clipEnd(c));
      if (c.source.kind === 'take' && (takeLenMs > 0 || bounded)) {
        const out = takeLenMs > 0 ? Math.min(c.src_out_ms, takeLenMs) : c.src_out_ms;
        spine = Math.max(spine, c.at_ms + Math.max(0, out - c.src_in_ms));
      } else if (c.source.kind === 'media' && bounded) {
        spine = Math.max(spine, clipEnd(c));
      }
    }
  }
  return spine >= 0 ? spine : any;
};

/** Whether the take's own clips left their default layout or tracks /
 *  media were added — the destructive file Trim is off then
 *  (`timeline::layout_edited`). */
export const layoutEdited = (doc: Timeline, hasVideo: boolean, takeLenMs: number): boolean => {
  if (doc.tracks.some((t) => isUserTrack(t.id))) return true;
  const take: [string, Clip][] = [];
  for (const t of doc.tracks)
    for (const c of t.clips) {
      if (c.source.kind === 'media') return true;
      if (c.source.kind === 'take') take.push([t.id, c]);
    }
  const want = hasVideo ? [VIDEO_TRACK, AUDIO_TRACK] : [AUDIO_TRACK];
  const whole = (c: Clip) =>
    c.at_ms === 0 && c.src_in_ms === 0 && (takeLenMs <= 0 || c.src_out_ms >= takeLenMs - 1);
  return take.length !== want.length || !want.every((w) => take.some(([t, c]) => t === w && whole(c)));
};

/** The clip of `t` covering timeline `ms` (`at ≤ ms < end`). */
export const clipAtMs = (t: Track, ms: number): Clip | null => {
  for (const c of t.clips) {
    if (ms < c.at_ms) return null;
    if (ms < clipEnd(c)) return c;
  }
  return null;
};

/** Ids of `clip` and every clip linked to it. */
export const linkGroupOf = (doc: Timeline, clip: Clip): string[] => {
  if (!clip.link) return [clip.id];
  const out: string[] = [];
  for (const t of doc.tracks) for (const c of t.clips) if (c.link === clip.link) out.push(c.id);
  return out;
};

export const findClip = (doc: Timeline, id: string): { track: Track; clip: Clip } | null => {
  for (const track of doc.tracks) {
    const clip = track.clips.find((c) => c.id === id);
    if (clip) return { track, clip };
  }
  return null;
};

/** Stable key of a clip's source (`take`, `reference`, `backing:<id>`,
 *  `media:<id>`). */
export const sourceKey = (s: SourceRef): string =>
  s.kind === 'backing' || s.kind === 'media' ? `${s.kind}:${s.id ?? ''}` : s.kind;

/** Structural equality of two documents. */
export const sameTimeline = (a: Timeline, b: Timeline): boolean => JSON.stringify(a) === JSON.stringify(b);
