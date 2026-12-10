/** One stored take, mirrors the Rust `Recording` (serde snake_case). */
export type Recording = {
  id: string;
  name: string;
  /** Absolute path on disk — feed to `media_stream_url` / `revealItemInDir`. */
  file_path: string;
  ext: string;
  duration_ms: number;
  size_bytes: number;
  device: string | null;
  favorite: boolean;
  /** Epoch milliseconds. */
  created_at: number;
  /** Camera take (video + audio) rather than audio-only. */
  has_video: boolean;
  /** Label of the camera that shot a video take; null for audio takes. */
  camera: string | null;
  /** Current A/V offset baked into the file (ms). > 0 = audio delayed
   *  relative to video (the fix when the picture lags). */
  av_offset_ms: number;
  /** One-off note about how the take was saved (FX mux fallback, "Trimmed
   *  3.2 s of silence"). */
  note?: string;
};

export type RecordMode = 'audio' | 'video';

/** Normalized (0..1) rectangle in SOURCE (unmirrored) frame coordinates. */
export type CropRect = { x: number; y: number; w: number; h: number };

/** Which interface input feeds the take. `left`/`right` take one input of a
 *  stereo interface (guitar in input 1) and centre it, instead of recording
 *  it hard-panned to one side. */
export type InputChannel = 'stereo' | 'left' | 'right';

/** Mime-type / file-extension pairs we try in order of preference.
 *
 *  **Order matters.** WKWebView (macOS, the production shell) records
 *  `audio/mp4`/AAC natively, which every audio stack — including the macOS
 *  media element behind the shared media server — plays without fuss. We keep
 *  WebM/Opus as the Chromium-dev fallback; the media server serves `.webm`
 *  too, so playback works in both. */
export const RECORD_CANDIDATES: { mime: string; ext: string }[] = [
  { mime: 'audio/mp4;codecs=mp4a.40.2', ext: 'm4a' },
  { mime: 'audio/mp4', ext: 'm4a' },
  { mime: 'audio/webm;codecs=opus', ext: 'webm' },
  { mime: 'audio/webm', ext: 'webm' },
  { mime: 'audio/ogg;codecs=opus', ext: 'ogg' },
];

/** Camera takes — same ordering rationale: WKWebView records H.264/AAC MP4
 *  (plays everywhere, drops straight into any editor); WebM for Chromium dev. */
export const VIDEO_RECORD_CANDIDATES: { mime: string; ext: string }[] = [
  { mime: 'video/mp4;codecs=avc1,mp4a.40.2', ext: 'mp4' },
  { mime: 'video/mp4', ext: 'mp4' },
  { mime: 'video/webm;codecs=vp9,opus', ext: 'webm' },
  { mime: 'video/webm;codecs=vp8,opus', ext: 'webm' },
  { mime: 'video/webm', ext: 'webm' },
];

export const pickRecordFormat = (mode: RecordMode = 'audio'): { mime: string; ext: string } => {
  const ctor = typeof MediaRecorder !== 'undefined' ? MediaRecorder : null;
  const fallback = { mime: '', ext: mode === 'video' ? 'mp4' : 'webm' };
  if (!ctor) return fallback;
  const list = mode === 'video' ? VIDEO_RECORD_CANDIDATES : RECORD_CANDIDATES;
  for (const c of list) {
    if (ctor.isTypeSupported?.(c.mime)) return c;
  }
  return fallback;
};

/** Encoder bitrates. The browser default for AAC/Opus is ~128 kbps — fine for
 *  voice, audibly soft on a guitar through an interface. 256 kbps AAC is
 *  transparent for this material; 8 Mbps keeps 1080p30 crisp. */
export const AUDIO_BITRATE = 256_000;
export const VIDEO_BITRATE = 8_000_000;

/** Encoded chunks are flushed to disk this often while recording. */
export const CHUNK_MS = 1000;

/** Remembered input device, scoped to the recorder. */
export const MIC_PREF_KEY = 'stash:recorder:micDeviceId';

/** Remembered camera, capture mode, input channel and backing-mix toggle. */
export const CAMERA_PREF_KEY = 'stash:recorder:cameraDeviceId';
export const MODE_PREF_KEY = 'stash:recorder:mode';
export const CHANNEL_PREF_KEY = 'stash:recorder:inputChannel';
export const BACKING_PREF_KEY = 'stash:recorder:includeBacking';

/** Remembered count-in length (bars, 0 = off) and silence auto-trim toggle. */
export const COUNT_IN_PREF_KEY = 'stash:recorder:countInBars';
export const AUTO_TRIM_PREF_KEY = 'stash:recorder:autoTrim';

/** Count-in bars accepted from the UI / assistant. */
export const COUNT_IN_MAX_BARS = 4;

/** Remembered input gain (linear multiplier), scoped to the recorder. */
export const GAIN_PREF_KEY = 'stash:recorder:inputGain';

/** Input-gain bounds. `1` is unity (mic passed through untouched); below
 *  attenuates, above boosts. Capped at 4× so a genuinely quiet mic can be
 *  brought up to a usable level — high enough to clip a hot input, so the
 *  upper half of the range is a "use with care" zone. */
export const GAIN_MIN = 0;
export const GAIN_MAX = 4;
export const GAIN_DEFAULT = 1;

/** Per-camera A/V calibration: camera label → offset (ms) that puts takes from
 *  that camera in sync. Applied automatically to new takes on save. */
export const AV_OFFSET_BY_CAMERA_KEY = 'stash:recorder:avOffsetByCamera';

/** Take player: remembered mirror (selfie) view. */
export const PLAYER_MIRROR_KEY = 'stash:recorder:playerMirror';

/** A/V offset bounds (ms) — mirrors the backend clamp. */
export const AV_OFFSET_LIMIT_MS = 2000;

/** One video frame at 30 fps — the frame-step / ±1 frame nudge unit. */
export const FRAME_SEC = 1 / 30;
