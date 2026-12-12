//! Track data for the take player's timeline — waveform peaks and filmstrip
//! frames, the first-click marker of each audio lane — plus auto-sync:
//! lining the interface audio of a video take up against the reference
//! captured from a second microphone (the camera's own, else the Mac's).
//!
//! Everything derived from a take is cached under `<audio dir>/.thumbs` as
//! `<take id>.<what>.<size>-<mtime>…`. An in-place edit (trim / A/V shift)
//! rewrites the file, so its key changes and the old entry simply misses;
//! `purge_cache` sweeps the stale files once the edit has landed.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::UNIX_EPOCH;

use serde::Serialize;

use super::fx::mux::{ffmpeg_dir, run_ffmpeg_for};

const WHY: &str = "draw the take's tracks";

/// Cache folder inside the recorder audio dir.
pub const CACHE_DIR: &str = ".thumbs";

// -------------------- cache --------------------

pub fn cache_dir(audio_dir: &Path) -> PathBuf {
    audio_dir.join(CACHE_DIR)
}

/// `<size>-<mtime ms>` in hex — changes whenever the file is rewritten.
pub fn file_key(path: &Path) -> Result<String, String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("read take: {e}"))?;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_millis());
    Ok(format!("{:x}-{:x}", meta.len(), mtime))
}

/// Delete cache entries whose name starts with `prefix`, except those
/// containing `keep`.
fn purge_matching(audio_dir: &Path, prefix: &str, keep: Option<&str>) {
    let Ok(entries) = std::fs::read_dir(cache_dir(audio_dir)) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with(prefix) && keep.map_or(true, |k| !name.contains(k)) {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// Drop every cached track file of take `id` (after an edit or a delete).
/// The trailing dot keeps `rec-1` from matching `rec-1-1`.
pub fn purge_cache(audio_dir: &Path, id: &str) {
    purge_matching(audio_dir, &format!("{id}."), None);
}

// -------------------- decoding --------------------

/// Decode the first audio stream to mono signed 16-bit PCM at `rate` on
/// stdout. `pad_to_zero` lays a late-starting stream (A/V shift) over the
/// container clock from t = 0, so sample `i` sits at `i / rate` seconds of
/// the take's timeline.
pub fn decode_args(input: &Path, rate: u32, pad_to_zero: bool, limit_s: Option<f64>) -> Vec<String> {
    let mut args: Vec<String> = ["-nostdin", "-hide_banner", "-loglevel", "error", "-i"]
        .map(String::from)
        .to_vec();
    args.push(input.to_string_lossy().into_owned());
    args.extend(["-vn", "-map", "0:a:0"].map(String::from));
    if pad_to_zero {
        args.extend(["-af".into(), "aresample=async=1:first_pts=0".into()]);
    }
    args.extend(["-ac".into(), "1".into(), "-ar".into(), rate.to_string()]);
    if let Some(t) = limit_s {
        args.extend(["-t".into(), format!("{t:.3}")]);
    }
    args.extend(["-f", "s16le", "-"].map(String::from));
    args
}

pub fn pcm_from_le(bytes: &[u8]) -> Vec<i16> {
    bytes.chunks_exact(2).map(|c| i16::from_le_bytes([c[0], c[1]])).collect()
}

/// Blocking ffmpeg decode, see [`decode_args`].
pub fn decode_mono(input: &Path, rate: u32, pad_to_zero: bool, limit_s: Option<f64>) -> Result<Vec<i16>, String> {
    let dir = ffmpeg_dir(WHY)?;
    let out = Command::new(dir.join("ffmpeg"))
        .args(decode_args(input, rate, pad_to_zero, limit_s))
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("ffmpeg: {e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        return Err(format!("ffmpeg failed: {}", err.trim().lines().last().unwrap_or("unknown error")));
    }
    Ok(pcm_from_le(&out.stdout))
}

// -------------------- probing --------------------

/// What the timeline needs to know about the picture.
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct VideoInfo {
    /// Where the first video frame sits on the container clock, ms. Non-zero
    /// after a negative A/V shift (the picture was delayed).
    pub start_ms: f64,
    pub fps: Option<f64>,
}

/// `30000/1001` → 29.97. Rejects 0/0 and timebase-like nonsense (> 240).
pub fn parse_rate(s: &str) -> Option<f64> {
    let (n, d) = s.split_once('/').unwrap_or((s, "1"));
    let (n, d): (f64, f64) = (n.trim().parse().ok()?, d.trim().parse().ok()?);
    (d > 0.0)
        .then_some(n / d)
        .filter(|r| r.is_finite() && (1.0..=240.0).contains(r))
}

/// ffprobe `-of json` with `stream=start_time,avg_frame_rate,r_frame_rate`.
pub fn parse_video_info(json: &str) -> Option<VideoInfo> {
    let v: serde_json::Value = serde_json::from_str(json).ok()?;
    let s = v.get("streams")?.as_array()?.first()?;
    let start_ms = s
        .get("start_time")
        .and_then(|x| x.as_str())
        .and_then(|x| x.parse::<f64>().ok())
        .filter(|x| x.is_finite())
        .map_or(0.0, |x| x * 1000.0);
    let fps = ["avg_frame_rate", "r_frame_rate"]
        .iter()
        .find_map(|k| s.get(*k).and_then(|x| x.as_str()).and_then(parse_rate));
    Some(VideoInfo { start_ms, fps })
}

/// Blocking ffprobe of the first video stream; `None` without ffprobe or video.
pub fn probe_video(path: &Path) -> Option<VideoInfo> {
    probe_stream(path, "v:0")
}

/// Where the first audio stream starts on the container clock, ms (moves
/// with an A/V shift). `None` without ffprobe or audio.
pub fn probe_audio_start_ms(path: &Path) -> Option<f64> {
    probe_stream(path, "a:0").map(|i| i.start_ms)
}

fn probe_stream(path: &Path, stream: &str) -> Option<VideoInfo> {
    let dir = ffmpeg_dir(WHY).ok()?;
    let out = Command::new(dir.join("ffprobe"))
        .args([
            "-v",
            "error",
            "-select_streams",
            stream,
            "-show_entries",
            "stream=start_time,avg_frame_rate,r_frame_rate",
            "-of",
            "json",
        ])
        .arg(path)
        .stdin(Stdio::null())
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    parse_video_info(&String::from_utf8_lossy(&out.stdout))
}

// -------------------- waveform --------------------

/// Decode rate for peaks — plenty for a 10 ms bin, cheap to decode.
pub const WAVE_RATE: u32 = 8000;
/// Target bin width: fine enough to line transients up at frame zoom.
pub const BIN_MS: i64 = 10;
pub const MIN_BINS: usize = 2000;
pub const MAX_BINS: usize = 30_000;

/// Peaks wanted for a take of `duration_ms`: 10 ms bins, at least 2000 over
/// the whole take (short takes), capped so a long take stays a small payload.
pub fn bins_for(duration_ms: i64) -> usize {
    ((duration_ms.max(0) / BIN_MS) as usize).clamp(MIN_BINS, MAX_BINS)
}

/// Absolute peak per bin, scaled to 0..=255 (255 = full scale). `samples`
/// is split into `bins` equal spans (a sample may cover several bins when
/// there are fewer samples than bins).
pub fn peak_bins(samples: &[i16], bins: usize) -> Vec<u8> {
    let n = samples.len();
    (0..bins)
        .map(|b| {
            let lo = b * n / bins;
            let hi = ((b + 1) * n / bins).max(lo + 1).min(n);
            let peak = samples
                .get(lo..hi)
                .and_then(|s| s.iter().map(|v| v.unsigned_abs()).max())
                .unwrap_or(0) as u32;
            ((peak * 255 + 16_384) / 32_768).min(255) as u8
        })
        .collect()
}

/// Peaks of one track, placed on the take's timeline.
#[derive(Debug, Clone, Serialize)]
pub struct Waveform {
    /// 0..=255 absolute peaks, evenly spread over `duration_ms`.
    pub peaks: Vec<u8>,
    /// Where the track's t = 0 sits on the take's timeline, ms.
    pub start_ms: i64,
    pub duration_ms: i64,
    /// First strong transient (clap / click / pick attack), ms from the
    /// TRACK's own t = 0 (add `start_ms` for the take's timeline). `None`
    /// when nothing stands out clearly. See [`first_click_ms`].
    pub first_click_ms: Option<f64>,
    /// Cache file of the zoomed-in peaks (`peaks::recorder_peaks_range`).
    pub pyramid: Option<String>,
}

/// Decoded once per file version: what a waveform lane needs.
#[derive(Debug, Clone, PartialEq)]
pub struct TrackPeaks {
    pub peaks: Vec<u8>,
    pub duration_ms: i64,
    pub first_click_ms: Option<f64>,
    /// Not in the overview file: set by [`waveform`].
    pub pyramid: Option<String>,
}

impl TrackPeaks {
    pub fn at(self, start_ms: i64) -> Waveform {
        Waveform { peaks: self.peaks, start_ms, duration_ms: self.duration_ms, first_click_ms: self.first_click_ms, pyramid: self.pyramid }
    }
}

/// Cache file: duration (i64 LE) · first click (f64 LE, NaN = none) · peaks.
fn encode_peaks_file(t: &TrackPeaks) -> Vec<u8> {
    let mut v = t.duration_ms.to_le_bytes().to_vec();
    v.extend_from_slice(&t.first_click_ms.unwrap_or(f64::NAN).to_le_bytes());
    v.extend_from_slice(&t.peaks);
    v
}

fn decode_peaks_file(bytes: &[u8]) -> Option<TrackPeaks> {
    let dur: [u8; 8] = bytes.get(..8)?.try_into().ok()?;
    let click: [u8; 8] = bytes.get(8..16)?.try_into().ok()?;
    let peaks = bytes[16..].to_vec();
    let click = f64::from_le_bytes(click);
    (!peaks.is_empty()).then(|| TrackPeaks {
        peaks,
        duration_ms: i64::from_le_bytes(dur),
        first_click_ms: click.is_finite().then_some(click),
        pyramid: None,
    })
}

/// Peaks, duration and first click of `media`'s audio, cached as
/// `<id>.<tag>.<key>.wave` (the older `.peaks` entries carry no click and
/// are swept on the first miss), plus its zoom pyramid (`peaks.rs`; an
/// overview cached before the pyramid existed decodes once more to add it).
/// Blocking (ffmpeg on a miss).
pub fn waveform(audio_dir: &Path, id: &str, tag: &str, media: &Path, pad_to_zero: bool) -> Result<TrackPeaks, String> {
    let key = file_key(media)?;
    let dir = cache_dir(audio_dir);
    let cached = dir.join(format!("{id}.{tag}.{key}.wave"));
    let pyramid = super::peaks::file_name(id, tag, &key);
    if let Some(hit) = std::fs::read(&cached).ok().as_deref().and_then(decode_peaks_file) {
        if dir.join(&pyramid).is_file() {
            return Ok(TrackPeaks { pyramid: Some(pyramid), ..hit });
        }
    }
    let samples = decode_mono(media, WAVE_RATE, pad_to_zero, None)?;
    if samples.is_empty() {
        return Err("this take has no audio".into());
    }
    let duration_ms = samples.len() as i64 * 1000 / WAVE_RATE as i64;
    let out = TrackPeaks {
        peaks: peak_bins(&samples, bins_for(duration_ms)),
        duration_ms,
        first_click_ms: first_click_ms(&samples, WAVE_RATE),
        pyramid: None,
    };
    purge_matching(audio_dir, &format!("{id}.{tag}."), None);
    let _ = std::fs::create_dir_all(&dir);
    let _ = std::fs::write(&cached, encode_peaks_file(&out));
    super::peaks::store(&dir, &pyramid, &samples);
    let pyramid = dir.join(&pyramid).is_file().then_some(pyramid);
    Ok(TrackPeaks { pyramid, ..out })
}

// -------------------- first click --------------------
//
// The lanes mark the first strong transient on each track (the sync clap,
// the first pick) so two recordings of the same moment can be compared by
// eye. A peak-hold envelope (instant attack, ~30 ms release) keeps low notes
// from rippling like transients; a click is where that envelope jumps by
// `CLICK_RISE_DB` within `CLICK_RISE_MS` AND lands in the upper half of the
// track's dynamic range. The exact onset is then the first sample that
// clears the local attack's level.

/// Envelope release time constant, ms.
const CLICK_RELEASE_MS: f64 = 30.0;
/// The jump has to happen within this many ms…
const CLICK_RISE_MS: usize = 10;
/// …by at least this much (dB).
const CLICK_RISE_DB: f32 = 12.0;
/// Below this the track is effectively silent (dBFS).
const CLICK_MIN_PEAK_DB: f32 = -45.0;
/// The loudest moment must stand this far above the noise floor (dB).
const CLICK_MIN_RANGE_DB: f32 = 20.0;
/// The click must reach at least this far above the floor (dB)…
const CLICK_MIN_ABOVE_FLOOR_DB: f32 = 15.0;
/// …and at least this share of the floor → peak range.
const CLICK_RANGE_SHARE: f32 = 0.5;

/// Time (ms from the first sample) of the first clear transient in
/// `samples` at `rate`, sub-millisecond; `None` for silence, steady noise,
/// drones and slow swells — anything without a distinct attack.
pub fn first_click_ms(samples: &[i16], rate: u32) -> Option<f64> {
    let hop = (rate / 1000).max(1) as usize;
    let frames = samples.len() / hop;
    if frames <= CLICK_RISE_MS {
        return None;
    }
    // Peak-hold envelope, one level (dBFS) per millisecond.
    let release = (-1.0 / (CLICK_RELEASE_MS * rate as f64 / 1000.0)).exp() as f32;
    let mut env = 0f32;
    let level: Vec<f32> = samples
        .chunks_exact(hop)
        .map(|frame| {
            let mut top = 0f32;
            for &s in frame {
                env = (s.unsigned_abs() as f32 / 32_768.0).max(env * release);
                top = top.max(env);
            }
            20.0 * (top + 1e-6).log10()
        })
        .collect();
    let mut sorted = level.clone();
    sorted.sort_by(f32::total_cmp);
    let floor = sorted[sorted.len() / 5];
    let peak = sorted[sorted.len() - 1];
    if peak < CLICK_MIN_PEAK_DB || peak - floor < CLICK_MIN_RANGE_DB {
        return None;
    }
    let threshold = floor + CLICK_MIN_ABOVE_FLOOR_DB.max((peak - floor) * CLICK_RANGE_SHARE);
    let k = (1..level.len()).find(|&k| {
        let base = level[k.saturating_sub(CLICK_RISE_MS)..k].iter().copied().fold(f32::MAX, f32::min);
        level[k] >= threshold && level[k] - base >= CLICK_RISE_DB
    })?;
    // Sample-accurate onset: the first sample in the rise window that clears
    // both the pre-attack level and a fifth of the attack's own peak.
    let base = level[k.saturating_sub(CLICK_RISE_MS)..k].iter().copied().fold(f32::MAX, f32::min);
    let lo = k.saturating_sub(CLICK_RISE_MS) * hop;
    let hi = ((k + 1) * hop).min(samples.len());
    let attack_end = (k * hop + 20 * hop).min(samples.len());
    let local_peak = samples[k * hop..attack_end].iter().map(|s| s.unsigned_abs()).max().unwrap_or(0) as f32;
    let need = (2.0 * 10f32.powf(base / 20.0) * 32_768.0).max(0.2 * local_peak);
    let i = (lo..hi).find(|&i| samples[i].unsigned_abs() as f32 >= need).unwrap_or(k * hop);
    Some(i as f64 * 1000.0 / rate as f64)
}

/// Where the first clicks of a take's main audio and its reference land on
/// the take's timeline, and how far apart they are.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct ClickGap {
    pub main_ms: Option<f64>,
    pub reference_ms: Option<f64>,
    /// `main − reference`, ms (> 0 = the main audio hears it later). Only
    /// when both clicks were found and lie within the A/V offset range —
    /// further apart they are almost certainly different events.
    pub delta_ms: Option<f64>,
}

/// [`ClickGap`] from two lanes already placed on the take's timeline.
pub fn click_gap(main: &Waveform, reference: &Waveform) -> ClickGap {
    let main_ms = main.first_click_ms.map(|c| c + main.start_ms as f64);
    let reference_ms = reference.first_click_ms.map(|c| c + reference.start_ms as f64);
    let delta_ms = match (main_ms, reference_ms) {
        (Some(m), Some(r)) if (m - r).abs() <= super::edit::MAX_AV_OFFSET_MS as f64 => Some(m - r),
        _ => None,
    };
    ClickGap { main_ms, reference_ms, delta_ms }
}

// -------------------- filmstrip --------------------

/// Filmstrip frame height, px (the lane is shorter; 2× for Retina).
pub const FILMSTRIP_HEIGHT: u32 = 80;

/// `(width, height)` from a JPEG's start-of-frame header.
pub fn jpeg_dims(b: &[u8]) -> Option<(u16, u16)> {
    if b.get(..2)? != [0xFF, 0xD8] {
        return None;
    }
    let mut i = 2;
    while i + 4 <= b.len() {
        if b[i] != 0xFF {
            return None;
        }
        let marker = b[i + 1];
        let len = u16::from_be_bytes([b[i + 2], b[i + 3]]) as usize;
        // SOF0..SOF15 minus DHT (C4), JPG (C8) and DAC (CC).
        if (0xC0..=0xCF).contains(&marker) && !matches!(marker, 0xC4 | 0xC8 | 0xCC) {
            let h = u16::from_be_bytes([*b.get(i + 5)?, *b.get(i + 6)?]);
            let w = u16::from_be_bytes([*b.get(i + 7)?, *b.get(i + 8)?]);
            return Some((w, h));
        }
        i += 2 + len;
    }
    None
}
pub const MAX_FRAMES: usize = 96;
/// Parallel ffmpeg seeks while extracting.
const FRAME_WORKERS: usize = 4;

/// Centre of each of `count` equal slots over the take, seconds.
pub fn frame_times(duration_ms: i64, count: usize) -> Vec<f64> {
    let dur = duration_ms.max(0) as f64 / 1000.0;
    (0..count).map(|i| (i as f64 + 0.5) * dur / count as f64).collect()
}

/// One `FILMSTRIP_HEIGHT`-tall JPEG at `at_s` (fast input seek).
pub fn frame_args(input: &Path, out: &Path, at_s: f64) -> Vec<String> {
    let mut args: Vec<String> = ["-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-ss"]
        .map(String::from)
        .to_vec();
    args.extend([
        format!("{at_s:.3}"),
        "-i".into(),
        input.to_string_lossy().into_owned(),
        "-frames:v".into(),
        "1".into(),
        "-vf".into(),
        format!("scale=-2:{FILMSTRIP_HEIGHT}"),
        "-q:v".into(),
        "6".into(),
        out.to_string_lossy().into_owned(),
    ]);
    args
}

/// Paths of `count` evenly spaced frames (cached as
/// `<id>.fs<count>.<key>.<i>.jpg`); extracts the missing ones. A frame that
/// couldn't be read is simply absent on disk. Blocking.
pub fn filmstrip(audio_dir: &Path, id: &str, media: &Path, count: usize) -> Result<Vec<PathBuf>, String> {
    let count = count.clamp(1, MAX_FRAMES);
    let key = file_key(media)?;
    let dir = cache_dir(audio_dir);
    let paths: Vec<PathBuf> = (0..count)
        .map(|i| dir.join(format!("{id}.fs{count}.{key}.{i:03}.jpg")))
        .collect();
    if paths.iter().all(|p| p.exists()) {
        return Ok(paths);
    }
    ffmpeg_dir(WHY)?;
    purge_matching(audio_dir, &format!("{id}.fs"), Some(&key));
    std::fs::create_dir_all(&dir).map_err(|e| format!("create cache dir: {e}"))?;
    let duration_ms = super::edit::probe_duration_ms(media).ok_or("couldn't read the take's duration")?;
    let jobs: Vec<(f64, &PathBuf)> = frame_times(duration_ms, count)
        .into_iter()
        .zip(paths.iter())
        .filter(|(_, p)| !p.exists())
        .collect();
    let per_worker = jobs.len().div_ceil(FRAME_WORKERS).max(1);
    std::thread::scope(|s| {
        for chunk in jobs.chunks(per_worker) {
            s.spawn(move || {
                for (t, out) in chunk {
                    let _ = run_ffmpeg_for(&frame_args(media, out, *t), WHY);
                }
            });
        }
    });
    Ok(paths)
}

// -------------------- auto-sync --------------------
//
// Both signals are reduced to an onset envelope (how sharply the level rises,
// 1 ms resolution) so a DI guitar and a camera mic hearing the room still
// agree on WHEN things happen, then cross-correlated over the A/V offset
// range. Timbre and level don't matter; transients do — hence the "clap
// once" hint when nothing distinct is found.

/// Decode rate for sync analysis.
pub const SYNC_RATE: u32 = 8000;
/// Envelope hop: 1 ms.
const HOP: usize = (SYNC_RATE / 1000) as usize;
/// RMS window per envelope step: 4 ms.
const RMS_WIN: usize = 4 * HOP;
/// Onset = level rise over this many envelope steps (ms).
const ONSET_SPAN: usize = 3;
/// How much of the take is analysed, seconds.
pub const SYNC_WINDOW_S: f64 = 20.0;
/// Below this the result is a guess — the UI and the agent change nothing.
pub const MIN_CONFIDENCE: f32 = 0.2;
/// Correlation peaks closer than this to the best one count as the same peak.
const PEAK_EXCLUDE_MS: i64 = 40;

fn normalize(v: &mut [f32]) {
    if v.is_empty() {
        return;
    }
    let n = v.len() as f64;
    let mean = v.iter().map(|&x| x as f64).sum::<f64>() / n;
    let var = v.iter().map(|&x| (x as f64 - mean).powi(2)).sum::<f64>() / n;
    let sd = var.sqrt();
    if sd < 1e-9 {
        v.fill(0.0);
        return;
    }
    for x in v.iter_mut() {
        *x = ((*x as f64 - mean) / sd) as f32;
    }
}

/// Onset-strength envelope of `samples` (at [`SYNC_RATE`]), one value per
/// millisecond, zero-mean / unit-variance. Log-level rises only, so a loud
/// and a quiet recording of the same performance look alike.
pub fn onset_envelope(samples: &[i16]) -> Vec<f32> {
    let n = samples.len() / HOP;
    let level: Vec<f32> = (0..n)
        .map(|k| {
            let w = &samples[k * HOP..(k * HOP + RMS_WIN).min(samples.len())];
            let e = w
                .iter()
                .map(|&s| {
                    let x = s as f32 / 32_768.0;
                    x * x
                })
                .sum::<f32>()
                / w.len() as f32;
            (e.sqrt() + 1e-4).ln()
        })
        .collect();
    let mut out: Vec<f32> = (0..n)
        .map(|k| if k >= ONSET_SPAN { (level[k] - level[k - ONSET_SPAN]).max(0.0) } else { 0.0 })
        .collect();
    normalize(&mut out);
    out
}

/// Result of [`best_lag`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct LagEstimate {
    /// Envelope samples (ms), sub-sample refined.
    pub lag: f64,
    /// Normalized correlation at the peak, −1..1.
    pub peak: f32,
    /// 0..1 — how far the best peak stands above the runner-up.
    pub confidence: f32,
}

/// The `lag` in `[min_lag, max_lag]` that best aligns `a[i]` with
/// `b[i − lag]` — i.e. how many samples LATER the events in `a` happen than
/// the same events in `b`. Correlation is normalized over each lag's overlap.
pub fn best_lag(a: &[f32], b: &[f32], min_lag: i64, max_lag: i64) -> Option<LagEstimate> {
    if a.is_empty() || b.is_empty() || min_lag > max_lag {
        return None;
    }
    let min_overlap = (a.len().min(b.len()) / 4).max(1) as i64;
    let corr: Vec<f32> = (min_lag..=max_lag)
        .map(|lag| {
            let lo = lag.max(0);
            let hi = (a.len() as i64).min(b.len() as i64 + lag);
            if hi - lo < min_overlap {
                return 0.0;
            }
            let (mut dot, mut ea, mut eb) = (0f32, 0f32, 0f32);
            for i in lo as usize..hi as usize {
                let x = a[i];
                let y = b[(i as i64 - lag) as usize];
                dot += x * y;
                ea += x * x;
                eb += y * y;
            }
            if ea <= 0.0 || eb <= 0.0 {
                0.0
            } else {
                dot / (ea * eb).sqrt()
            }
        })
        .collect();
    let (best, &peak) = corr.iter().enumerate().max_by(|x, y| x.1.total_cmp(y.1))?;
    let second = corr
        .iter()
        .enumerate()
        .filter(|(i, _)| (*i as i64 - best as i64).abs() > PEAK_EXCLUDE_MS)
        .map(|(_, &c)| c)
        .fold(0f32, f32::max);
    // Parabola through the peak and its neighbours → sub-millisecond lag.
    let frac = if best > 0 && best + 1 < corr.len() {
        let (l, c, r) = (corr[best - 1], corr[best], corr[best + 1]);
        let den = l - 2.0 * c + r;
        if den.abs() > 1e-9 { (0.5 * (l - r) / den).clamp(-0.5, 0.5) } else { 0.0 }
    } else {
        0.0
    };
    let p = peak.max(0.0);
    let s = second.max(0.0);
    let confidence = if p <= 0.0 { 0.0 } else { ((p - s) / (1.0 - s).max(1e-6)).clamp(0.0, 1.0) };
    Some(LagEstimate { lag: (min_lag + best as i64) as f64 + frac as f64, peak, confidence })
}

/// What auto-sync found.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct SyncResult {
    /// Absolute TARGET A/V offset for `set_av_offset` (> 0 delays audio).
    pub offset_ms: i64,
    pub confidence: f32,
    /// `confidence ≥ MIN_CONFIDENCE` — safe to move the audio.
    pub confident: bool,
}

/// Auto-sync core.
///
/// * `take_audio` — the take's audio on its container timeline from t = 0.
/// * `reference` — camera-mic audio; its t = 0 sits at `ref_start_ms` on the
///   same timeline (it shares the picture's clock).
/// * `applied_ms` — the offset already baked into the take.
///
/// Sign: if the audio's events land `L` ms after the reference's (the
/// picture's), the audio must come `L` ms earlier. A positive offset DELAYS
/// the audio (`shift_in_place`), so the new total is `applied − L`.
pub fn estimate_offset(
    take_audio: &[i16],
    reference: &[i16],
    ref_start_ms: f64,
    applied_ms: i64,
    max_offset_ms: i64,
) -> Option<SyncResult> {
    let a = onset_envelope(take_audio);
    let r = onset_envelope(reference);
    // a[i] ≈ r[i − total] with total = ref_start + L; the target stays in
    // ±max_offset, so L ∈ [applied − max, applied + max].
    let rs = ref_start_ms.round() as i64;
    let est = best_lag(&a, &r, applied_ms - max_offset_ms + rs, applied_ms + max_offset_ms + rs)?;
    let late_ms = est.lag - ref_start_ms;
    let offset_ms = ((applied_ms as f64 - late_ms).round() as i64).clamp(-max_offset_ms, max_offset_ms);
    Some(SyncResult { offset_ms, confidence: est.confidence, confident: est.confidence >= MIN_CONFIDENCE })
}

/// Decode + analyse: the take's first [`SYNC_WINDOW_S`] against the
/// reference. `ref_offset_ms` = reference t = 0 relative to the take's first
/// video frame. Blocking.
pub fn autosync_files(take: &Path, reference: &Path, ref_offset_ms: i64, applied_ms: i64) -> Result<SyncResult, String> {
    let max = super::edit::MAX_AV_OFFSET_MS;
    let video_start = probe_video(take).unwrap_or_default().start_ms;
    let audio = decode_mono(take, SYNC_RATE, true, Some(SYNC_WINDOW_S))?;
    let span = SYNC_WINDOW_S + (applied_ms.abs() + max + ref_offset_ms.abs()) as f64 / 1000.0 + 1.0;
    let refpcm = decode_mono(reference, SYNC_RATE, false, Some(span))?;
    estimate_offset(&audio, &refpcm, video_start + ref_offset_ms as f64, applied_ms, max)
        .ok_or_else(|| "not enough audio to compare".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Deterministic pseudo-random generator (no rand dependency).
    struct Lcg(u64);
    impl Lcg {
        fn next(&mut self) -> f32 {
            self.0 = self.0.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            ((self.0 >> 33) as f32 / (1u64 << 31) as f32) * 2.0 - 1.0
        }
    }

    /// Irregular click times (s) — no periodicity, so one clear peak.
    const CLICKS: &[f64] = &[0.31, 0.87, 1.22, 2.05, 2.43, 3.31, 3.77, 4.6, 5.02, 5.71];

    /// `len_s` of noise floor with decaying `freq` bursts at `clicks + shift_s`.
    fn render(len_s: f64, shift_s: f64, freq: f64, gain: f32, seed: u64) -> Vec<i16> {
        let sr = SYNC_RATE as f64;
        let mut rng = Lcg(seed);
        (0..(len_s * sr) as usize)
            .map(|i| {
                let t = i as f64 / sr;
                let mut x = rng.next() * 0.01;
                for &c in CLICKS {
                    let dt = t - (c + shift_s);
                    if (0.0..0.06).contains(&dt) {
                        x += gain * ((2.0 * std::f64::consts::PI * freq * dt).sin() * (-dt * 60.0).exp()) as f32;
                    }
                }
                (x.clamp(-1.0, 1.0) * 32_000.0) as i16
            })
            .collect()
    }

    #[test]
    fn jpeg_dims_read_the_frame_header() {
        // SOI · APP0 (len 4) · SOF0: len 17, precision 8, h = 80, w = 142.
        let jpg = [0xFF, 0xD8, 0xFF, 0xE0, 0, 4, 0, 0, 0xFF, 0xC0, 0, 17, 8, 0, 80, 0, 142, 3];
        assert_eq!(jpeg_dims(&jpg), Some((142, 80)));
        assert_eq!(jpeg_dims(&jpg[..10]), None);
        assert_eq!(jpeg_dims(b"PNG"), None);
    }

    #[test]
    fn peak_bins_scale_and_cover_the_take() {
        let s = [0i16, 100, -32768, 5, 0, 0, 16384, -10];
        assert_eq!(peak_bins(&s, 4), vec![1, 255, 0, 128]);
        // More bins than samples: samples stretch across bins, never panics.
        assert_eq!(peak_bins(&[32767], 3), vec![255, 255, 255]);
        assert!(peak_bins(&[], 2).iter().all(|&p| p == 0));
        assert!(peak_bins(&s, 0).is_empty());
    }

    #[test]
    fn bin_count_tracks_duration() {
        assert_eq!(bins_for(1_000), MIN_BINS);
        assert_eq!(bins_for(60_000), 6000);
        assert_eq!(bins_for(3_600_000), MAX_BINS);
    }

    #[test]
    fn peaks_cache_file_roundtrips() {
        let t = TrackPeaks { peaks: vec![1, 2, 3], duration_ms: 4321, first_click_ms: Some(1240.5), pyramid: None };
        let bytes = encode_peaks_file(&t);
        assert_eq!(decode_peaks_file(&bytes), Some(t.clone()));
        let none = TrackPeaks { first_click_ms: None, ..t };
        assert_eq!(decode_peaks_file(&encode_peaks_file(&none)), Some(none));
        assert_eq!(decode_peaks_file(&bytes[..16]), None);
        assert_eq!(decode_peaks_file(&[1, 2]), None);
    }

    /// `len_s` of a faint noise floor with one decaying 1 kHz burst of
    /// `gain` at each `(time_s, gain)`.
    fn bursts(len_s: f64, at: &[(f64, f32)], seed: u64) -> Vec<i16> {
        let sr = WAVE_RATE as f64;
        let mut rng = Lcg(seed);
        (0..(len_s * sr) as usize)
            .map(|i| {
                let t = i as f64 / sr;
                let mut x = rng.next() * 0.005;
                for &(c, g) in at {
                    let dt = t - c;
                    if (0.0..0.08).contains(&dt) {
                        x += g * ((2.0 * std::f64::consts::PI * 1000.0 * dt).sin() * (-dt * 50.0).exp()) as f32;
                    }
                }
                (x.clamp(-1.0, 1.0) * 32_000.0) as i16
            })
            .collect()
    }

    #[test]
    fn first_click_finds_a_clap_to_the_millisecond() {
        let s = bursts(3.0, &[(1.24, 0.8)], 11);
        let t = first_click_ms(&s, WAVE_RATE).unwrap();
        assert!((t - 1240.0).abs() <= 1.0, "{t}");
        // Only the first of several.
        let s = bursts(3.0, &[(0.731, 0.6), (2.0, 0.9)], 12);
        let t = first_click_ms(&s, WAVE_RATE).unwrap();
        assert!((t - 731.0).abs() <= 1.0, "{t}");
    }

    #[test]
    fn first_click_skips_a_faint_tick_before_the_clap() {
        // ~30 dB below the clap: noise, not the sync point.
        let s = bursts(3.0, &[(0.3, 0.025), (1.5, 0.8)], 13);
        let t = first_click_ms(&s, WAVE_RATE).unwrap();
        assert!((t - 1500.0).abs() <= 1.0, "{t}");
    }

    #[test]
    fn first_click_ignores_material_without_an_attack() {
        assert_eq!(first_click_ms(&vec![0i16; 24_000], WAVE_RATE), None, "silence");
        let mut rng = Lcg(14);
        let noise: Vec<i16> = (0..24_000).map(|_| (rng.next() * 12_000.0) as i16).collect();
        assert_eq!(first_click_ms(&noise, WAVE_RATE), None, "steady noise");
        // A low E (82 Hz) drone and a 2 s fade-in: loud, but no attack.
        let sr = WAVE_RATE as f64;
        let drone: Vec<i16> = (0..24_000)
            .map(|i| ((2.0 * std::f64::consts::PI * 82.4 * i as f64 / sr).sin() * 20_000.0) as i16)
            .collect();
        assert_eq!(first_click_ms(&drone[800..], WAVE_RATE), None, "drone");
        let swell: Vec<i16> = (0..16_000)
            .map(|i| {
                let t = i as f64 / sr;
                ((2.0 * std::f64::consts::PI * 220.0 * t).sin() * (t / 2.0) * 25_000.0) as i16
            })
            .collect();
        assert_eq!(first_click_ms(&swell, WAVE_RATE), None, "swell");
        assert_eq!(first_click_ms(&[], WAVE_RATE), None);
    }

    #[test]
    fn click_gap_lives_on_the_take_timeline() {
        let lane = |start_ms: i64, click: Option<f64>| Waveform { peaks: vec![1], start_ms, duration_ms: 1, first_click_ms: click, pyramid: None };
        // Reference started 20 ms into the take; its click at 1200 → 1220.
        let g = click_gap(&lane(0, Some(1258.0)), &lane(20, Some(1200.0)));
        assert_eq!((g.main_ms, g.reference_ms), (Some(1258.0), Some(1220.0)));
        assert_eq!(g.delta_ms, Some(38.0));
        assert_eq!(click_gap(&lane(0, None), &lane(0, Some(5.0))).delta_ms, None);
        // Seconds apart: different events, no distance.
        assert_eq!(click_gap(&lane(0, Some(9000.0)), &lane(0, Some(1000.0))).delta_ms, None);
    }

    #[test]
    fn pcm_is_little_endian() {
        assert_eq!(pcm_from_le(&[0x01, 0x00, 0xff, 0xff, 0x7f]), vec![1, -1]);
    }

    #[test]
    fn parses_rates_and_video_info() {
        assert!((parse_rate("30000/1001").unwrap() - 29.97).abs() < 0.01);
        assert_eq!(parse_rate("30"), Some(30.0));
        assert_eq!(parse_rate("0/0"), None);
        assert_eq!(parse_rate("90000/1"), None);
        let json = r#"{"streams":[{"start_time":"0.221029","avg_frame_rate":"0/0","r_frame_rate":"30/1"}]}"#;
        let info = parse_video_info(json).unwrap();
        assert!((info.start_ms - 221.029).abs() < 1e-6);
        assert_eq!(info.fps, Some(30.0));
        assert_eq!(parse_video_info(r#"{"streams":[]}"#), None);
    }

    #[test]
    fn frame_times_are_slot_centres() {
        assert_eq!(frame_times(4000, 4), vec![0.5, 1.5, 2.5, 3.5]);
    }

    #[test]
    fn decode_args_pad_and_limit() {
        let a = decode_args(Path::new("/t/a.mp4"), 8000, true, Some(20.0)).join(" ");
        assert!(a.contains("-vn -map 0:a:0 -af aresample=async=1:first_pts=0 -ac 1 -ar 8000 -t 20.000 -f s16le -"));
        let b = decode_args(Path::new("r.m4a"), 8000, false, None).join(" ");
        assert!(!b.contains("aresample") && !b.contains("-t "));
    }

    #[test]
    fn recovers_a_known_delay() {
        // Audio lands 137 ms after the picture; nothing applied yet.
        let reference = render(6.5, 0.0, 900.0, 0.4, 1);
        let audio = render(6.5, 0.137, 2200.0, 0.9, 2);
        let r = estimate_offset(&audio, &reference, 0.0, 0, 2000).unwrap();
        assert!((r.offset_ms + 137).abs() <= 1, "{r:?}");
        assert!(r.confident, "{r:?}");
    }

    #[test]
    fn sign_accounts_for_applied_offset_and_reference_start() {
        // Reference recorder started 20 ms after the video; the take already
        // carries +50 ms and its audio still lands 80 ms late → 50 − 80.
        let reference = render(6.5, -0.020, 900.0, 0.5, 3);
        let audio = render(6.5, 0.080, 2200.0, 0.8, 4);
        let r = estimate_offset(&audio, &reference, 20.0, 50, 2000).unwrap();
        assert!((r.offset_ms + 30).abs() <= 1, "{r:?}");
        // Audio EARLY by 60 ms → delay it: 0 + 60.
        let audio = render(6.5, -0.060, 2200.0, 0.8, 5);
        let reference = render(6.5, 0.0, 900.0, 0.5, 6);
        let r = estimate_offset(&audio, &reference, 0.0, 0, 2000).unwrap();
        assert!((r.offset_ms - 60).abs() <= 1, "{r:?}");
    }

    #[test]
    fn noise_is_not_confident() {
        let mut ra = Lcg(7);
        let mut rb = Lcg(8);
        let a: Vec<i16> = (0..48_000).map(|_| (ra.next() * 20_000.0) as i16).collect();
        let b: Vec<i16> = (0..48_000).map(|_| (rb.next() * 20_000.0) as i16).collect();
        let r = estimate_offset(&a, &b, 0.0, 0, 2000).unwrap();
        assert!(!r.confident, "{r:?}");
        // Pure silence carries no information at all.
        let silent = vec![0i16; 48_000];
        let r = estimate_offset(&silent, &silent, 0.0, 0, 2000).unwrap();
        assert!(!r.confident, "{r:?}");
    }

    #[test]
    fn periodic_material_is_ambiguous() {
        // A metronome-steady pulse fits several lags equally well.
        let sr = SYNC_RATE as usize;
        let pulse = |shift: usize| -> Vec<i16> {
            (0..6 * sr)
                .map(|i| if i >= shift && (i - shift) % (sr / 2) < 80 { 20_000 } else { 0 })
                .collect()
        };
        let r = estimate_offset(&pulse(400), &pulse(0), 0.0, 0, 2000).unwrap();
        assert!(!r.confident, "{r:?}");
    }

    /// End-to-end through real ffmpeg (skipped when it isn't installed):
    /// the sign convention survives the actual `shift_in_place` remux.
    #[test]
    fn autosync_matches_shift_in_place() {
        let have = Command::new("ffmpeg").arg("-version").output().is_ok_and(|o| o.status.success());
        if !have || crate::modules::downloader::resolver::find_ffmpeg_dir(&[]).is_none() {
            eprintln!("ffmpeg not available — skipping");
            return;
        }
        let dir = std::env::temp_dir().join(format!("stash-autosync-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let clicks = |shift: f64, gain: f64| -> String {
            let terms: Vec<String> = CLICKS
                .iter()
                .map(|c| format!("between(t,{0:.3},{1:.3})*sin(2*PI*1500*t)", c + shift, c + shift + 0.02))
                .collect();
            format!("aevalsrc='{gain}*({})':s=48000", terms.join("+"))
        };
        let gen = |args: &[&str]| {
            let st = Command::new("ffmpeg")
                .args(["-hide_banner", "-loglevel", "error", "-y"])
                .args(args)
                .status()
                .unwrap();
            assert!(st.success(), "{args:?}");
        };
        let p = |n: &str| dir.join(n).to_string_lossy().into_owned();
        // Reference = the picture's clock; the take's audio lands 70 ms late.
        gen(&["-f", "lavfi", "-i", &clicks(0.0, 0.3), "-t", "6.5", "-c:a", "aac", &p("ref.m4a")]);
        let take = |name: &str, shift: f64| {
            gen(&[
                "-f", "lavfi", "-i", "testsrc=size=160x120:rate=30", "-f", "lavfi", "-i", &clicks(shift, 0.8),
                "-t", "6.5", "-c:v", "libx264", "-bf", "0", "-pix_fmt", "yuv420p", "-c:a", "aac", &p(name),
            ]);
            dir.join(name)
        };
        let reference = dir.join("ref.m4a");

        let late = take("late.mp4", 0.070);
        let r = autosync_files(&late, &reference, 0, 0).unwrap();
        assert!((r.offset_ms + 70).abs() <= 3 && r.confident, "late: {r:?}");

        // Already in sync, then remuxed by ±120 ms: auto-sync must point
        // straight back to a 0 total, i.e. undo exactly what was applied.
        for applied in [120, -90] {
            let synced = take(&format!("s{applied}.mp4"), 0.0);
            super::super::edit::shift_in_place(&synced, applied).unwrap();
            let r = autosync_files(&synced, &reference, 0, applied).unwrap();
            assert!(r.offset_ms.abs() <= 3 && r.confident, "applied {applied}: {r:?}");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
