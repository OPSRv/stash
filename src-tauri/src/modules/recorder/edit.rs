//! Post-capture edits on a stored take: A/V sync offset (lossless stream-copy
//! remux), trim (frame-accurate re-encode), auto-trim of silent edges, crop
//! export to a new take, and poster thumbnails.
//!
//! Pure argument builders + blocking ffmpeg runners. Every in-place edit
//! writes `<stem>.edit.<ext>` next to the take and only renames it over the
//! original once ffmpeg succeeded, so a failed edit never damages the take.

use std::path::{Path, PathBuf};

use super::fx::mux::{ffmpeg_dir, run_ffmpeg_for};

/// Largest A/V offset we accept either way, in ms.
pub const MAX_AV_OFFSET_MS: i64 = 2000;
/// Shortest trim result, in ms.
pub const MIN_TRIM_MS: i64 = 200;

const WHY: &str = "edit recorder takes";

fn prefix() -> Vec<String> {
    ["-nostdin", "-hide_banner", "-loglevel", "error", "-y"]
        .iter()
        .map(|s| s.to_string())
        .collect()
}

fn p(x: &Path) -> String {
    x.to_string_lossy().into_owned()
}

fn secs(ms: i64) -> String {
    format!("{:.3}", ms as f64 / 1000.0)
}

fn is_mp4_family(ext: &str) -> bool {
    matches!(ext, "mp4" | "m4v" | "mov" | "m4a")
}

fn ext_of(path: &Path) -> String {
    path.extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default()
}

/// Lossless A/V re-sync. `offset_ms > 0` delays the audio relative to the
/// video; `< 0` delays the video relative to the audio. Callers skip a zero
/// offset (nothing to do).
pub fn shift_args(input: &Path, out: &Path, offset_ms: i64) -> Vec<String> {
    let s = secs(offset_ms.abs());
    let mut args = prefix();
    if offset_ms >= 0 {
        args.extend(["-i".into(), p(input), "-itsoffset".into(), s, "-i".into(), p(input)]);
    } else {
        args.extend(["-itsoffset".into(), s, "-i".into(), p(input), "-i".into(), p(input)]);
    }
    args.extend(
        ["-map", "0:v:0", "-map", "1:a:0", "-c", "copy", "-avoid_negative_ts", "make_zero"]
            .map(String::from),
    );
    if is_mp4_family(&ext_of(out)) {
        args.extend(["-movflags".into(), "+faststart".into()]);
    }
    args.push(p(out));
    args
}

/// Video encoders tried in order for mp4-family trims.
pub const H264_ENCODERS: &[&str] = &["h264_videotoolbox", "libx264"];

/// Frame-accurate cut `[start_ms, end_ms)` — re-encodes. Input seeking
/// (`-ss` before `-i`) with a duration (`-t`) rather than `-to`, so the
/// window is unambiguous across ffmpeg versions.
pub fn trim_args(
    input: &Path,
    out: &Path,
    start_ms: i64,
    end_ms: i64,
    ext: &str,
    has_video: bool,
    video_encoder: &str,
) -> Vec<String> {
    reencode_args(input, out, Some((start_ms, end_ms)), None, ext, has_video, video_encoder)
}

/// Shared re-encode builder behind trim and crop: optional `[start, end)`
/// window, optional video filter chain (`-vf`), codecs picked per container.
#[allow(clippy::too_many_arguments)]
pub fn reencode_args(
    input: &Path,
    out: &Path,
    window: Option<(i64, i64)>,
    video_filter: Option<&str>,
    ext: &str,
    has_video: bool,
    video_encoder: &str,
) -> Vec<String> {
    let mut args = prefix();
    if let Some((start_ms, end_ms)) = window {
        args.extend([
            "-ss".into(),
            secs(start_ms.max(0)),
            "-t".into(),
            secs((end_ms - start_ms).max(0)),
        ]);
    }
    args.extend(["-i".into(), p(input)]);
    if has_video {
        args.extend(["-map".into(), "0:v:0".into(), "-map".into(), "0:a:0?".into()]);
        if let Some(vf) = video_filter {
            args.extend(["-vf".into(), vf.to_string()]);
        }
        match ext {
            "webm" | "mkv" => args.extend(["-c:v", "libvpx", "-b:v", "4M"].map(String::from)),
            _ if video_encoder == "libx264" => args.extend(
                ["-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p"]
                    .map(String::from),
            ),
            _ => args.extend(["-c:v", video_encoder, "-b:v", "8M"].map(String::from)),
        }
    } else {
        args.extend(["-vn".into(), "-map".into(), "0:a:0".into()]);
    }
    args.extend(audio_codec_args(ext));
    if is_mp4_family(ext) {
        args.extend(["-movflags".into(), "+faststart".into()]);
    }
    args.push(p(out));
    args
}

/// Audio encoder flags for a re-encoded take in container `ext`.
pub fn audio_codec_args(ext: &str) -> Vec<String> {
    match ext {
        "wav" => vec!["-c:a", "pcm_s24le"],
        "webm" | "ogg" | "opus" | "mkv" => vec!["-c:a", "libopus", "-b:a", "256k"],
        "mp3" => vec!["-c:a", "libmp3lame", "-b:a", "256k"],
        "flac" => vec!["-c:a", "flac"],
        _ => vec!["-c:a", "aac", "-b:a", "256k"],
    }
    .into_iter()
    .map(String::from)
    .collect()
}

// -------------------- export mix (backing tracks) --------------------

/// One backing track going into an export mix.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MixInput {
    /// Where the track's t = 0 sits on the take's timeline, ms. Negative =
    /// the track started before the take (its head is cut).
    pub offset_ms: i64,
    /// Linear gain.
    pub gain: f64,
}

/// Ceiling of the limiter after the sum, linear (≈ −0.5 dBFS).
pub const MIX_CEILING: f64 = 0.944;

/// Common format every mix input is brought to before summing. The `pan`
/// copies a mono source to both sides at unity — what WebAudio does while
/// monitoring — instead of the −3 dB pan law ffmpeg's own up-mix applies, so
/// the export sounds as loud as what was heard; stereo passes through as is.
const MIX_FORMAT: &str =
    "pan=stereo|FL=FL+FC|FR=FR+FC,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo";

/// `-filter_complex` graph for an export mix: input 0 is the take (its audio
/// padded to the container's t = 0, exactly like the waveform lane), inputs
/// 1..=n the backing tracks, each gain-scaled and delayed (or head-cut) to
/// its offset. Summed with `amix normalize=0` — every source keeps its own
/// level, nothing is silently halved — then a brick-wall `alimiter` (auto
/// level off) catches the peaks the sum can push past full scale. Output
/// label `[mix]`, as long as the take.
pub fn mix_filtergraph(inputs: &[MixInput]) -> String {
    let mut graph = format!("[0:a:0]aresample=async=1:first_pts=0,{MIX_FORMAT}[a0];");
    let mut labels = String::from("[a0]");
    for (i, m) in inputs.iter().enumerate() {
        let n = i + 1;
        let gain = if m.gain.is_finite() { m.gain.max(0.0) } else { 1.0 };
        let place = if m.offset_ms >= 0 {
            format!("adelay=delays={}:all=1", m.offset_ms)
        } else {
            format!("atrim=start={},asetpts=PTS-STARTPTS", secs(-m.offset_ms))
        };
        graph.push_str(&format!("[{n}:a:0]{MIX_FORMAT},volume={gain:.3},{place}[b{n}];"));
        labels.push_str(&format!("[b{n}]"));
    }
    graph.push_str(&format!(
        "{labels}amix=inputs={}:duration=first:dropout_transition=0:normalize=0,alimiter=limit={MIX_CEILING}:level=0[mix]",
        inputs.len() + 1
    ));
    graph
}

/// ffmpeg arguments mixing `backing` into take `input` → `out`. The picture
/// (if any) is stream-copied; only the audio is re-encoded.
pub fn mix_args(input: &Path, backing: &[(PathBuf, MixInput)], out: &Path, ext: &str, has_video: bool) -> Vec<String> {
    let mut args = prefix();
    args.extend(["-i".into(), p(input)]);
    for (path, _) in backing {
        args.extend(["-i".into(), p(path)]);
    }
    let inputs: Vec<MixInput> = backing.iter().map(|(_, m)| *m).collect();
    args.extend(["-filter_complex".into(), mix_filtergraph(&inputs)]);
    if has_video {
        args.extend(["-map", "0:v:0", "-c:v", "copy"].map(String::from));
    }
    args.extend(["-map".into(), "[mix]".into()]);
    args.extend(audio_codec_args(ext));
    if is_mp4_family(ext) {
        args.extend(["-movflags".into(), "+faststart".into()]);
    }
    args.push(p(out));
    args
}

/// Render the mix to the new file `out`. Blocking; `out` never survives a
/// failure.
pub fn mix_to_new(input: &Path, backing: &[(PathBuf, MixInput)], out: &Path, has_video: bool) -> Result<(), String> {
    let ext = ext_of(out);
    run_attempts(&[mix_args(input, backing, out, &ext, has_video)], out)
}

/// One 320px-wide JPEG poster frame at `at_s` seconds.
pub fn thumb_args(input: &Path, out_jpg: &Path, at_s: f64) -> Vec<String> {
    let mut args = prefix();
    args.extend([
        "-ss".into(),
        format!("{at_s:.3}"),
        "-i".into(),
        p(input),
        "-frames:v".into(),
        "1".into(),
        "-vf".into(),
        "scale=320:-2".into(),
        "-q:v".into(),
        "4".into(),
        p(out_jpg),
    ]);
    args
}

/// `rec-123.mp4` → `rec-123.jpg`, next to the take.
pub fn thumb_path(take: &Path) -> PathBuf {
    take.with_extension("jpg")
}

/// Temp output for an in-place edit: `<stem>.edit.<ext>` in the same dir
/// (same filesystem, so the final rename is atomic).
fn edit_temp(path: &Path) -> PathBuf {
    let stem = path.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let ext = ext_of(path);
    path.with_file_name(format!("{stem}.edit.{ext}"))
}

/// Run each candidate argument list (built for the temp output) in turn until
/// one succeeds, then atomically replace `path`. The temp file never
/// survives a failure.
fn replace_with(path: &Path, attempts: &[Vec<String>], tmp: &Path) -> Result<(), String> {
    run_attempts(attempts, tmp)?;
    std::fs::rename(tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(tmp);
        format!("replace take: {e}")
    })
}

/// Run each candidate argument list (all writing `out`) until one produces a
/// non-empty file. `out` never survives a failure.
fn run_attempts(attempts: &[Vec<String>], out: &Path) -> Result<(), String> {
    let mut last = String::from("nothing to run");
    for args in attempts {
        match run_ffmpeg_for(args, WHY) {
            Ok(()) if out.metadata().is_ok_and(|m| m.len() > 0) => return Ok(()),
            Ok(()) => last = "ffmpeg produced an empty file".into(),
            Err(e) => last = e,
        }
        let _ = std::fs::remove_file(out);
        // A missing ffmpeg won't fix itself on the next attempt.
        if last.starts_with("ffmpeg is needed") {
            break;
        }
    }
    Err(last)
}

/// One argument list per video encoder worth trying: mp4-family video tries
/// the hardware H.264 encoder, then libx264; everything else has one shot.
fn encoder_attempts(ext: &str, has_video: bool, build: impl Fn(&str) -> Vec<String>) -> Vec<Vec<String>> {
    if has_video && !matches!(ext, "webm" | "mkv") {
        H264_ENCODERS.iter().map(|enc| build(enc)).collect()
    } else {
        vec![build("")]
    }
}

/// Shift the audio against the video in place by `offset_ms` (see
/// [`shift_args`]). Blocking.
pub fn shift_in_place(path: &Path, offset_ms: i64) -> Result<(), String> {
    if offset_ms == 0 {
        return Ok(());
    }
    let tmp = edit_temp(path);
    replace_with(path, &[shift_args(path, &tmp, offset_ms)], &tmp)
}

/// Trim the take in place to `[start_ms, end_ms)`. Video mp4-family takes try
/// the hardware H.264 encoder first, then libx264. Blocking.
pub fn trim_in_place(path: &Path, start_ms: i64, end_ms: i64, has_video: bool) -> Result<(), String> {
    let tmp = edit_temp(path);
    let ext = ext_of(path);
    let attempts = encoder_attempts(&ext, has_video, |enc| {
        trim_args(path, &tmp, start_ms, end_ms, &ext, has_video, enc)
    });
    replace_with(path, &attempts, &tmp)
}

/// (Re)generate `<stem>.jpg` for a video take. Tries 0.5 s in, then the very
/// first frame (clips shorter than half a second). Blocking.
pub fn make_thumbnail(path: &Path) -> Result<PathBuf, String> {
    let out = thumb_path(path);
    let _ = std::fs::remove_file(&out);
    let mut last = String::new();
    for at in [0.5, 0.0] {
        match run_ffmpeg_for(&thumb_args(path, &out, at), WHY) {
            Ok(()) if out.exists() => return Ok(out),
            Ok(()) => last = "no frame at that position".into(),
            Err(e) => {
                if e.starts_with("ffmpeg is needed") {
                    return Err(e);
                }
                last = e;
            }
        }
    }
    Err(format!("thumbnail: {last}"))
}

/// Container duration in ms via ffprobe, `None` if unavailable.
pub fn probe_duration_ms(path: &Path) -> Option<i64> {
    let dir = ffmpeg_dir(WHY).ok()?;
    crate::modules::converter::pipeline::probe_duration(&dir.join("ffprobe"), path)
        .map(|s| (s * 1000.0).round() as i64)
        .filter(|ms| *ms > 0)
}

// -------------------- auto-trim silent edges --------------------

/// Kept before the first note (the pick attack shouldn't start on frame 0).
pub const PRE_ROLL_S: f64 = 0.30;
/// Kept after the last sound (let the ring-out decay).
pub const TAIL_S: f64 = 1.0;
/// How close to 0 / the end a silence must reach to count as an edge.
const EDGE_S: f64 = 0.05;
/// Shortest silence silencedetect reports, seconds.
const MIN_SILENCE_S: f64 = 0.25;

/// Analysis runs need info-level logs (that's where the filters report).
fn analyze_prefix(input: &Path) -> Vec<String> {
    let mut args: Vec<String> = ["-nostdin", "-hide_banner", "-nostats", "-loglevel", "info", "-i"]
        .map(String::from)
        .to_vec();
    args.push(p(input));
    args.extend(["-vn", "-map", "0:a:0"].map(String::from));
    args
}

pub fn volumedetect_args(input: &Path) -> Vec<String> {
    let mut args = analyze_prefix(input);
    args.extend(["-af", "volumedetect", "-f", "null", "-"].map(String::from));
    args
}

/// silencedetect on the audio laid over the whole container timeline:
/// `aresample first_pts=0` pads a late-starting stream (A/V shift) from 0 and
/// `apad whole_dur` pads a short one to the end, so silence timestamps line up
/// with the trim window.
pub fn silencedetect_args(input: &Path, threshold_db: f64, duration_s: f64) -> Vec<String> {
    let mut args = analyze_prefix(input);
    args.extend([
        "-af".into(),
        format!(
            "aresample=async=1:first_pts=0,apad=whole_dur={duration_s:.3},silencedetect=noise={threshold_db:.1}dB:d={MIN_SILENCE_S}"
        ),
        "-f".into(),
        "null".into(),
        "-".into(),
    ]);
    args
}

/// `max_volume: -20.3 dB` from volumedetect. `None` when absent or `-inf`
/// (digital silence).
pub fn parse_max_volume(stderr: &str) -> Option<f64> {
    stderr.lines().find_map(|l| {
        let rest = l.split("max_volume:").nth(1)?;
        rest.split_whitespace().next()?.parse::<f64>().ok().filter(|v| v.is_finite())
    })
}

/// Silence floor relative to the loudest peak: 35 dB under it, kept within
/// −60 … −30 dBFS so neither a whisper-quiet nor a slammed take goes silly.
pub fn silence_threshold_db(max_volume_db: f64) -> f64 {
    (max_volume_db - 35.0).clamp(-60.0, -30.0)
}

fn value_after(line: &str, key: &str) -> Option<f64> {
    line.split(key).nth(1)?.split_whitespace().next()?.parse().ok()
}

/// silencedetect stderr → `(start, end)` intervals in seconds. A silence still
/// open at EOF (no `silence_end`) runs to `duration_s`.
pub fn parse_silences(stderr: &str, duration_s: f64) -> Vec<(f64, f64)> {
    let mut out = Vec::new();
    let mut open: Option<f64> = None;
    for line in stderr.lines() {
        if let Some(s) = value_after(line, "silence_start:") {
            open = Some(s.max(0.0));
        } else if let Some(e) = value_after(line, "silence_end:") {
            out.push((open.take().unwrap_or(0.0), e));
        }
    }
    if let Some(s) = open {
        out.push((s, duration_s.max(s)));
    }
    out
}

/// Plan a trim that drops the silent head/tail: keep `pre_roll` before the
/// first sound and `tail` after the last. `None` = leave the take alone (no
/// edge silence worth cutting, too little would remain, or it's all silent).
pub fn plan_edge_trim(silences: &[(f64, f64)], duration_s: f64, pre_roll: f64, tail: f64) -> Option<(i64, i64)> {
    if duration_s.is_nan() || duration_s <= 0.0 {
        return None;
    }
    let lead = silences.iter().find(|(s, _)| *s <= EDGE_S).map(|(_, e)| *e);
    let trail = silences.iter().find(|(_, e)| *e >= duration_s - EDGE_S).map(|(s, _)| *s);
    // All silent: one interval spans the file, or head and tail meet.
    if lead.is_some_and(|e| e >= duration_s - EDGE_S) || trail.is_some_and(|s| s <= EDGE_S) {
        return None;
    }
    if let (Some(e), Some(s)) = (lead, trail) {
        if e >= s {
            return None;
        }
    }
    let start = lead.map_or(0.0, |e| (e - pre_roll).max(0.0));
    let end = trail.map_or(duration_s, |s| (s + tail).min(duration_s));
    if start + (duration_s - end) < 0.5 || end - start < 1.0 {
        return None;
    }
    Some(((start * 1000.0).round() as i64, (end * 1000.0).round() as i64))
}

/// Run ffmpeg for its log output (analysis filters). Errors with the last
/// stderr line.
fn ffmpeg_stderr(args: &[String]) -> Result<String, String> {
    let dir = ffmpeg_dir(WHY)?;
    let out = std::process::Command::new(dir.join("ffmpeg"))
        .args(args)
        .stdin(std::process::Stdio::null())
        .output()
        .map_err(|e| format!("ffmpeg: {e}"))?;
    let err = String::from_utf8_lossy(&out.stderr).into_owned();
    if !out.status.success() {
        return Err(format!("ffmpeg failed: {}", err.trim().lines().last().unwrap_or("unknown error")));
    }
    Ok(err)
}

/// Where the silent edges of `path` are, as a trim window (see
/// [`plan_edge_trim`]). Blocking.
pub fn detect_edge_trim(path: &Path) -> Result<Option<(i64, i64)>, String> {
    let duration_s = probe_duration_ms(path).ok_or("couldn't read the take's duration")? as f64 / 1000.0;
    let Some(max) = parse_max_volume(&ffmpeg_stderr(&volumedetect_args(path))?) else {
        return Ok(None);
    };
    let thr = silence_threshold_db(max);
    let log = ffmpeg_stderr(&silencedetect_args(path, thr, duration_s))?;
    Ok(plan_edge_trim(&parse_silences(&log, duration_s), duration_s, PRE_ROLL_S, TAIL_S))
}

/// Result of [`auto_trim_in_place`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AutoTrim {
    /// Where the kept window started in the original take, ms.
    pub start_ms: i64,
    /// How much was cut off in total, ms.
    pub cut_ms: i64,
    /// Duration of the trimmed take, ms.
    pub duration_ms: i64,
}

/// Cut the silent head/tail of a take in place. `Ok(None)` = nothing to cut.
/// Blocking; the take is untouched on any error.
pub fn auto_trim_in_place(path: &Path, has_video: bool) -> Result<Option<AutoTrim>, String> {
    let before = probe_duration_ms(path).ok_or("couldn't read the take's duration")?;
    let Some((start, end)) = detect_edge_trim(path)? else {
        return Ok(None);
    };
    trim_in_place(path, start, end, has_video)?;
    let duration_ms = probe_duration_ms(path).unwrap_or(end - start);
    Ok(Some(AutoTrim { start_ms: start, cut_ms: (before - duration_ms).max(0), duration_ms }))
}

// -------------------- crop export --------------------

/// Crop rectangle, normalized 0..1 in the displayed (rotation-applied,
/// unmirrored) source frame.
#[derive(Debug, Clone, Copy, PartialEq, serde::Deserialize, serde::Serialize)]
pub struct CropRect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

/// Crop in pixels; all values even (H.264 4:2:0 needs even dimensions).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PixelCrop {
    pub w: u32,
    pub h: u32,
    pub x: u32,
    pub y: u32,
}

/// Smallest crop side we export, px.
pub const MIN_CROP_PX: u32 = 64;
/// Longest output side; bigger crops are scaled down (never up).
pub const MAX_EXPORT_EDGE: u32 = 1920;

/// Normalized rect → even pixel crop clamped inside a `frame_w`×`frame_h`
/// frame. Errors on a non-finite rect or a crop under [`MIN_CROP_PX`].
pub fn crop_pixels(rect: CropRect, frame_w: u32, frame_h: u32) -> Result<PixelCrop, String> {
    if ![rect.x, rect.y, rect.w, rect.h].iter().all(|v| v.is_finite()) {
        return Err("crop rect must be finite numbers".into());
    }
    let down_even = |v: f64| (v.max(0.0).floor() as u32) & !1;
    let w = down_even(rect.w.clamp(0.0, 1.0) * frame_w as f64).min(frame_w & !1);
    let h = down_even(rect.h.clamp(0.0, 1.0) * frame_h as f64).min(frame_h & !1);
    if w < MIN_CROP_PX || h < MIN_CROP_PX {
        return Err(format!("crop is too small ({w}×{h} px) — at least {MIN_CROP_PX} px a side"));
    }
    let place = |v: f64, size: u32, frame: u32| {
        let at = (v.clamp(0.0, 1.0) * frame as f64).round() as u32;
        at.min(frame - size) & !1
    };
    Ok(PixelCrop { w, h, x: place(rect.x, w, frame_w), y: place(rect.y, h, frame_h) })
}

/// Output size when the crop exceeds [`MAX_EXPORT_EDGE`] on either side
/// (aspect kept, even dims); `None` = export at native size.
pub fn export_scale(c: PixelCrop) -> Option<(u32, u32)> {
    let long = c.w.max(c.h);
    if long <= MAX_EXPORT_EDGE {
        return None;
    }
    let f = MAX_EXPORT_EDGE as f64 / long as f64;
    let even = |v: u32| ((((v as f64) * f).round() as u32) & !1).clamp(2, MAX_EXPORT_EDGE);
    Some((even(c.w), even(c.h)))
}

/// `crop=w:h:x:y[,scale=W:H]`.
pub fn crop_filter(c: PixelCrop, scale: Option<(u32, u32)>) -> String {
    let mut f = format!("crop={}:{}:{}:{}", c.w, c.h, c.x, c.y);
    if let Some((w, h)) = scale {
        f.push_str(&format!(",scale={w}:{h}"));
    }
    f
}

/// Displayed frame size: a ±90°/270° rotation (iPhone portrait clips) swaps
/// the coded width and height.
pub fn display_dims(w: u32, h: u32, rotation_deg: i64) -> (u32, u32) {
    if rotation_deg.rem_euclid(180) == 90 {
        (h, w)
    } else {
        (w, h)
    }
}

/// Parse `ffprobe -show_entries stream=width,height:stream_tags=rotate:
/// stream_side_data=rotation -of json` into the displayed frame size.
pub fn parse_probe_dims(json: &str) -> Option<(u32, u32)> {
    let v: serde_json::Value = serde_json::from_str(json).ok()?;
    let s = v.get("streams")?.get(0)?;
    let w = u32::try_from(s.get("width")?.as_u64()?).ok()?;
    let h = u32::try_from(s.get("height")?.as_u64()?).ok()?;
    let from_side = s
        .get("side_data_list")
        .and_then(|l| l.as_array())
        .and_then(|l| l.iter().find_map(|d| d.get("rotation")?.as_f64()));
    let from_tag = s
        .get("tags")
        .and_then(|t| t.get("rotate"))
        .and_then(|r| r.as_str().and_then(|s| s.trim().parse::<f64>().ok()).or_else(|| r.as_f64()));
    let rot = from_side.or(from_tag).unwrap_or(0.0).round() as i64;
    (w > 0 && h > 0).then(|| display_dims(w, h, rot))
}

/// Displayed size of the first video stream via ffprobe. Blocking.
pub fn probe_video_dims(path: &Path) -> Option<(u32, u32)> {
    let dir = ffmpeg_dir(WHY).ok()?;
    let out = std::process::Command::new(dir.join("ffprobe"))
        .args([
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=width,height:stream_tags=rotate:stream_side_data=rotation",
            "-of",
            "json",
        ])
        .arg(path)
        .stdin(std::process::Stdio::null())
        .output()
        .ok()?;
    out.status.success().then(|| parse_probe_dims(&String::from_utf8_lossy(&out.stdout)))?
}

/// The named aspects the UI / agent offer, as `(w, h)` ratio pairs.
pub const ASPECTS: &[(&str, (u32, u32))] = &[("9:16", (9, 16)), ("1:1", (1, 1)), ("4:5", (4, 5)), ("16:9", (16, 9))];

pub fn parse_aspect(s: &str) -> Option<(u32, u32)> {
    let s = s.trim();
    ASPECTS.iter().find(|(name, _)| *name == s).map(|(_, r)| *r)
}

/// Name of the aspect a `w`×`h` crop matches (within 2 %), else `"crop"`.
pub fn aspect_label(w: u32, h: u32) -> &'static str {
    if h == 0 {
        return "crop";
    }
    let r = w as f64 / h as f64;
    ASPECTS
        .iter()
        .find(|(_, (aw, ah))| {
            let t = *aw as f64 / *ah as f64;
            (r - t).abs() / t <= 0.02
        })
        .map_or("crop", |(name, _)| name)
}

/// The largest `aspect` rect inside a `frame_w`×`frame_h` frame, shrunk by
/// `zoom` (1–3) and centred on `(focus_x, focus_y)` (0..1), clamped inside the
/// frame. Normalized, ready for [`crop_pixels`].
pub fn aspect_rect(aspect: (u32, u32), frame_w: u32, frame_h: u32, zoom: f64, focus_x: f64, focus_y: f64) -> CropRect {
    let (fw, fh) = (frame_w.max(1) as f64, frame_h.max(1) as f64);
    let ratio = aspect.0.max(1) as f64 / aspect.1.max(1) as f64;
    let (mut w, mut h) = if fw / fh > ratio { (fh * ratio, fh) } else { (fw, fw / ratio) };
    let zoom = if zoom.is_finite() { zoom.clamp(1.0, 3.0) } else { 1.0 };
    w /= zoom;
    h /= zoom;
    let centre = |f: f64, size: f64, frame: f64| {
        let f = if f.is_finite() { f.clamp(0.0, 1.0) } else { 0.5 };
        (f * frame - size / 2.0).clamp(0.0, frame - size)
    };
    let (x, y) = (centre(focus_x, w, fw), centre(focus_y, h, fh));
    CropRect { x: x / fw, y: y / fh, w: w / fw, h: h / fh }
}

/// Export `crop` (optionally scaled, optionally only `window`) of video take
/// `input` to the new file `out`. Same encoder fallback as trim. Blocking;
/// `out` never survives a failure.
pub fn crop_to_new(
    input: &Path,
    out: &Path,
    crop: PixelCrop,
    scale: Option<(u32, u32)>,
    window: Option<(i64, i64)>,
) -> Result<(), String> {
    let ext = ext_of(out);
    let vf = crop_filter(crop, scale);
    let attempts = encoder_attempts(&ext, true, |enc| reencode_args(input, out, window, Some(&vf), &ext, true, enc));
    run_attempts(&attempts, out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn j(v: &[String]) -> String {
        v.join(" ")
    }

    #[test]
    fn shift_positive_delays_audio_input() {
        let s = j(&shift_args(Path::new("/t/a.mp4"), Path::new("/t/a.edit.mp4"), 120));
        assert!(s.starts_with("-nostdin -hide_banner -loglevel error -y"));
        assert!(s.contains("-i /t/a.mp4 -itsoffset 0.120 -i /t/a.mp4 -map 0:v:0 -map 1:a:0 -c copy"));
        assert!(s.contains("-avoid_negative_ts make_zero"));
        assert!(s.ends_with("-movflags +faststart /t/a.edit.mp4"));
    }

    #[test]
    fn shift_negative_delays_video_input() {
        let s = j(&shift_args(Path::new("a.webm"), Path::new("o.webm"), -45));
        assert!(s.contains("-itsoffset 0.045 -i a.webm -i a.webm -map 0:v:0 -map 1:a:0 -c copy"));
        assert!(!s.contains("faststart"));
    }

    #[test]
    fn zero_shift_is_a_noop() {
        // No ffmpeg call is made at all — the path need not exist.
        assert!(shift_in_place(Path::new("/nonexistent/x.mp4"), 0).is_ok());
    }

    #[test]
    fn trim_codecs_per_container() {
        let mp4 = j(&trim_args(Path::new("i.mp4"), Path::new("o.mp4"), 500, 1500, "mp4", true, "h264_videotoolbox"));
        assert!(mp4.contains("-ss 0.500 -t 1.000 -i i.mp4"));
        assert!(mp4.contains("-c:v h264_videotoolbox -b:v 8M"));
        assert!(mp4.contains("-c:a aac -b:a 256k"));
        assert!(mp4.ends_with("-movflags +faststart o.mp4"));

        let x264 = j(&trim_args(Path::new("i.mp4"), Path::new("o.mp4"), 0, 1000, "mp4", true, "libx264"));
        assert!(x264.contains("-c:v libx264 -preset veryfast -crf 18"));

        let webm = j(&trim_args(Path::new("i.webm"), Path::new("o.webm"), 0, 1000, "webm", true, ""));
        assert!(webm.contains("-c:v libvpx -b:v 4M"));
        assert!(webm.contains("-c:a libopus -b:a 256k"));
        assert!(!webm.contains("faststart"));

        let wav = j(&trim_args(Path::new("i.wav"), Path::new("o.wav"), 0, 1000, "wav", false, ""));
        assert!(wav.contains("-vn -map 0:a:0 -c:a pcm_s24le"));
        assert!(!wav.contains("-c:v"));

        let m4a = j(&trim_args(Path::new("i.m4a"), Path::new("o.m4a"), 0, 1000, "m4a", false, ""));
        assert!(m4a.contains("-c:a aac") && m4a.contains("faststart"));
    }

    #[test]
    fn thumb_args_and_path() {
        let s = j(&thumb_args(Path::new("v.mp4"), Path::new("v.jpg"), 0.5));
        assert!(s.contains("-ss 0.500 -i v.mp4 -frames:v 1 -vf scale=320:-2 -q:v 4 v.jpg"));
        assert_eq!(thumb_path(Path::new("/d/rec-123.mp4")), PathBuf::from("/d/rec-123.jpg"));
        assert_eq!(edit_temp(Path::new("/d/rec-123.mp4")), PathBuf::from("/d/rec-123.edit.mp4"));
    }

    // ---- auto-trim ----

    const STDERR: &str = "\
Input #0, wav, from 'x.wav':
  Duration: 00:00:06.00, bitrate: 1536 kb/s
[silencedetect @ 0x6000012] silence_start: 0
[silencedetect @ 0x6000012] silence_end: 2.0115 | silence_duration: 2.0115
[silencedetect @ 0x6000012] silence_start: 3.1
[silencedetect @ 0x6000012] silence_end: 3.5 | silence_duration: 0.4
[silencedetect @ 0x6000012] silence_start: 4.0021
[out#0/null @ 0x6000013] video:0KiB audio:1125KiB
";

    #[test]
    fn parses_silencedetect_stderr() {
        let s = parse_silences(STDERR, 6.0);
        assert_eq!(s, vec![(0.0, 2.0115), (3.1, 3.5), (4.0021, 6.0)], "open silence runs to EOF");
        // Closed at EOF too (newer ffmpeg flushes silence_end), negative start clamps.
        let s = parse_silences("silence_start: -0.0021\nsilence_end: 1 | silence_duration: 1\nsilence_start: 5\nsilence_end: 6 | silence_duration: 1\n", 6.0);
        assert_eq!(s, vec![(0.0, 1.0), (5.0, 6.0)]);
        assert!(parse_silences("no silence here\n", 6.0).is_empty());
        // An end without a start counts from 0.
        assert_eq!(parse_silences("silence_end: 0.7 | silence_duration: 0.7", 3.0), vec![(0.0, 0.7)]);
    }

    #[test]
    fn parses_max_volume_and_threshold() {
        let log = "[Parsed_volumedetect_0 @ 0x1] mean_volume: -27.3 dB\n[Parsed_volumedetect_0 @ 0x1] max_volume: -18.1 dB\n";
        assert_eq!(parse_max_volume(log), Some(-18.1));
        assert_eq!(parse_max_volume("max_volume: -inf dB"), None, "digital silence");
        assert_eq!(parse_max_volume("nothing"), None);
        assert_eq!(silence_threshold_db(-18.0), -53.0);
        assert_eq!(silence_threshold_db(0.0), -35.0);
        assert_eq!(silence_threshold_db(5.0), -30.0, "clamped high");
        assert_eq!(silence_threshold_db(-40.0), -60.0, "clamped low");
    }

    #[test]
    fn plans_edge_trim() {
        let plan = |s: &[(f64, f64)], d: f64| plan_edge_trim(s, d, PRE_ROLL_S, TAIL_S);
        // Both edges: keep 0.3 s pre-roll + 1.0 s tail.
        assert_eq!(plan(&[(0.0, 2.0), (4.0, 6.0)], 6.0), Some((1700, 5000)));
        // Head only / tail only.
        assert_eq!(plan(&[(0.0, 3.0)], 10.0), Some((2700, 10000)));
        assert_eq!(plan(&[(6.0, 10.0)], 10.0), Some((0, 7000)));
        // Mid-take silences are not edges.
        assert_eq!(plan(&[(3.0, 5.0)], 10.0), None);
        // Edge tolerance: starts within 50 ms of 0 / ends within 50 ms of the end.
        assert_eq!(plan(&[(0.04, 2.0), (8.0, 9.96)], 10.0), Some((1700, 9000)));
        assert_eq!(plan(&[(0.06, 2.0)], 10.0), None);
        assert_eq!(plan(&[(8.0, 9.9)], 10.0), None);
        // Cut shorter than 0.5 s in total → leave it.
        assert_eq!(plan(&[(0.0, 0.6)], 10.0), None, "0.3 s cut");
        assert_eq!(plan(&[(0.0, 0.81)], 10.0), Some((510, 10000)));
        // Kept part under 1 s → leave it.
        assert_eq!(plan(&[(0.0, 1.0)], 1.5), None, "0.8 s would remain");
        assert_eq!(plan(&[(0.0, 1.0), (1.1, 2.0)], 2.0), Some((700, 2000)));
        // Whole file silent → never trim.
        assert_eq!(plan(&[(0.0, 6.0)], 6.0), None);
        assert_eq!(plan(&[(0.0, 3.0), (3.0, 6.0)], 6.0), None);
        // Pre-roll / tail clamp to the file.
        assert_eq!(plan(&[(0.0, 0.2), (5.5, 6.0)], 6.0), None, "0.5 s tail → no cut there");
        assert_eq!(plan(&[(0.0, 0.2), (4.0, 6.0)], 6.0), Some((0, 5000)));
        assert_eq!(plan(&[], 6.0), None);
        assert_eq!(plan(&[(0.0, 2.0)], 0.0), None);
        assert_eq!(plan(&[(0.0, 2.0)], f64::NAN), None);
    }

    #[test]
    fn analysis_args() {
        let v = j(&volumedetect_args(Path::new("t.mp4")));
        assert!(v.contains("-loglevel info -i t.mp4 -vn -map 0:a:0 -af volumedetect -f null -"), "{v}");
        let s = j(&silencedetect_args(Path::new("t.mp4"), -53.0, 6.0));
        assert!(
            s.contains("-af aresample=async=1:first_pts=0,apad=whole_dur=6.000,silencedetect=noise=-53.0dB:d=0.25 -f null -"),
            "{s}"
        );
    }

    // ---- crop ----

    fn rect(x: f64, y: f64, w: f64, h: f64) -> CropRect {
        CropRect { x, y, w, h }
    }

    #[test]
    fn crop_pixels_rounds_even_and_clamps() {
        let c = crop_pixels(rect(0.1, 0.1, 0.5, 0.5), 1920, 1080).unwrap();
        assert_eq!(c, PixelCrop { w: 960, h: 540, x: 192, y: 108 });
        // Odd results go down to even.
        let c = crop_pixels(rect(0.333, 0.0, 0.333, 1.0), 1001, 721).unwrap();
        assert_eq!((c.w, c.h), (332, 720));
        assert!(c.x.is_multiple_of(2) && c.y.is_multiple_of(2));
        // Rect hanging off the frame is pulled back inside.
        let c = crop_pixels(rect(0.9, 0.9, 0.5, 0.5), 1920, 1080).unwrap();
        assert_eq!(c, PixelCrop { w: 960, h: 540, x: 960, y: 540 });
        assert!(c.x + c.w <= 1920 && c.y + c.h <= 1080);
        // Out-of-range values clamp; w > 1 means full frame.
        let c = crop_pixels(rect(-1.0, -1.0, 2.0, 2.0), 1280, 720).unwrap();
        assert_eq!(c, PixelCrop { w: 1280, h: 720, x: 0, y: 0 });
        // Odd frame: full-frame crop stays inside and even.
        let c = crop_pixels(rect(0.0, 0.0, 1.0, 1.0), 641, 481).unwrap();
        assert_eq!((c.w, c.h, c.x, c.y), (640, 480, 0, 0));
        let c = crop_pixels(rect(1.0, 1.0, 0.5, 0.5), 641, 481).unwrap();
        assert!(c.x + c.w <= 641 && c.y + c.h <= 481 && c.x.is_multiple_of(2), "{c:?}");
    }

    #[test]
    fn crop_pixels_rejects_tiny_and_nan() {
        assert!(crop_pixels(rect(0.0, 0.0, 0.03, 0.5), 1920, 1080).is_err(), "57 px wide");
        assert!(crop_pixels(rect(0.0, 0.0, 0.5, 0.5), 160, 120).is_err(), "80×60");
        assert!(crop_pixels(rect(0.0, 0.0, 0.4, 0.54), 160, 120).is_ok(), "64×64");
        assert!(crop_pixels(rect(f64::NAN, 0.0, 0.5, 0.5), 1920, 1080).is_err());
    }

    #[test]
    fn export_scale_never_upscales() {
        let pc = |w, h| PixelCrop { w, h, x: 0, y: 0 };
        assert_eq!(export_scale(pc(1080, 1920)), None);
        assert_eq!(export_scale(pc(640, 360)), None);
        assert_eq!(export_scale(pc(2160, 3840)), Some((1080, 1920)));
        assert_eq!(export_scale(pc(3840, 2160)), Some((1920, 1080)));
        assert_eq!(export_scale(pc(2000, 2000)), Some((1920, 1920)));
        let (w, h) = export_scale(pc(2002, 1502)).unwrap();
        assert_eq!(w, 1920);
        assert!(h.is_multiple_of(2) && (h as f64 - 1440.0).abs() <= 2.0, "{h}");
        assert_eq!(crop_filter(pc(1080, 1920), None), "crop=1080:1920:0:0");
        assert_eq!(crop_filter(pc(2160, 3840), Some((1080, 1920))), "crop=2160:3840:0:0,scale=1080:1920");
    }

    #[test]
    fn rotation_swaps_dims() {
        assert_eq!(display_dims(1920, 1080, 0), (1920, 1080));
        assert_eq!(display_dims(1920, 1080, 90), (1080, 1920));
        assert_eq!(display_dims(1920, 1080, -90), (1080, 1920));
        assert_eq!(display_dims(1920, 1080, 270), (1080, 1920));
        assert_eq!(display_dims(1920, 1080, 180), (1920, 1080));
        let side = r#"{"programs":[],"streams":[{"width":1920,"height":1080,"side_data_list":[{"side_data_type":"Display Matrix","rotation":-90}]}]}"#;
        assert_eq!(parse_probe_dims(side), Some((1080, 1920)));
        let tag = r#"{"streams":[{"width":1280,"height":720,"tags":{"rotate":"90"}}]}"#;
        assert_eq!(parse_probe_dims(tag), Some((720, 1280)));
        let plain = r#"{"streams":[{"width":320,"height":180}]}"#;
        assert_eq!(parse_probe_dims(plain), Some((320, 180)));
        assert_eq!(parse_probe_dims(r#"{"streams":[]}"#), None);
        assert_eq!(parse_probe_dims("garbage"), None);
    }

    #[test]
    fn aspect_rects_and_labels() {
        let close = |a: f64, b: f64| (a - b).abs() < 1e-9;
        // 9:16 out of 16:9 — full height, centred.
        let r = aspect_rect((9, 16), 1920, 1080, 1.0, 0.5, 0.5);
        assert!(close(r.h, 1.0) && close(r.w * 1920.0, 607.5) && close(r.y, 0.0));
        assert!(close(r.x * 1920.0 + r.w * 1920.0 / 2.0, 960.0));
        // 16:9 out of 16:9 is the whole frame.
        let r = aspect_rect((16, 9), 1920, 1080, 1.0, 0.5, 0.5);
        assert!(close(r.x, 0.0) && close(r.y, 0.0) && close(r.w, 1.0) && close(r.h, 1.0));
        // 16:9 out of a portrait frame — full width.
        let r = aspect_rect((16, 9), 1080, 1920, 1.0, 0.5, 0.5);
        assert!(close(r.w, 1.0) && close(r.h * 1920.0, 607.5));
        // Zoom 2 halves both sides; focus near an edge clamps inside.
        let r = aspect_rect((1, 1), 1920, 1080, 2.0, 0.0, 1.0);
        assert!(close(r.w * 1920.0, 540.0) && close(r.h, 0.5));
        assert!(close(r.x, 0.0) && close(r.y + r.h, 1.0));
        // Zoom clamps to 1..3.
        let r = aspect_rect((1, 1), 1000, 1000, 10.0, 0.5, 0.5);
        assert!(close(r.w, 1.0 / 3.0));
        let r = aspect_rect((1, 1), 1000, 1000, 0.1, 0.5, 0.5);
        assert!(close(r.w, 1.0));
        // Round-trips through crop_pixels to the expected label.
        let c = crop_pixels(aspect_rect((9, 16), 1920, 1080, 1.0, 0.5, 0.5), 1920, 1080).unwrap();
        assert_eq!(aspect_label(c.w, c.h), "9:16");
        let c = crop_pixels(aspect_rect((4, 5), 1920, 1080, 1.5, 0.3, 0.5), 1920, 1080).unwrap();
        assert_eq!(aspect_label(c.w, c.h), "4:5");

        assert_eq!(aspect_label(1080, 1080), "1:1");
        assert_eq!(aspect_label(1920, 1080), "16:9");
        assert_eq!(aspect_label(1000, 700), "crop");
        assert_eq!(aspect_label(10, 0), "crop");
        assert_eq!(parse_aspect(" 4:5 "), Some((4, 5)));
        assert_eq!(parse_aspect("3:2"), None);
    }

    #[test]
    fn crop_args_shape() {
        let c = PixelCrop { w: 100, h: 178, x: 110, y: 0 };
        let vf = crop_filter(c, None);
        let s = j(&reencode_args(Path::new("i.mp4"), Path::new("o.mp4"), None, Some(&vf), "mp4", true, "h264_videotoolbox"));
        assert!(s.contains("-y -i i.mp4 -map 0:v:0 -map 0:a:0? -vf crop=100:178:110:0 -c:v h264_videotoolbox -b:v 8M"), "{s}");
        assert!(!s.contains("-ss"));
        assert!(s.ends_with("-c:a aac -b:a 256k -movflags +faststart o.mp4"));
        let s = j(&reencode_args(Path::new("i.webm"), Path::new("o.webm"), Some((1000, 3000)), Some(&vf), "webm", true, ""));
        assert!(s.contains("-ss 1.000 -t 2.000 -i i.webm") && s.contains("-c:v libvpx -b:v 4M"), "{s}");
    }

    #[test]
    fn mix_filtergraph_places_and_scales_each_track() {
        let g = mix_filtergraph(&[
            MixInput { offset_ms: 1250, gain: 0.8 },
            MixInput { offset_ms: -500, gain: 1.0 },
        ]);
        assert!(g.starts_with(&format!("[0:a:0]aresample=async=1:first_pts=0,{MIX_FORMAT}[a0];")), "{g}");
        assert!(g.contains(&format!("[1:a:0]{MIX_FORMAT},volume=0.800,adelay=delays=1250:all=1[b1];")), "{g}");
        assert!(g.contains(&format!("[2:a:0]{MIX_FORMAT},volume=1.000,atrim=start=0.500,asetpts=PTS-STARTPTS[b2];")), "{g}");
        assert!(
            g.ends_with("[a0][b1][b2]amix=inputs=3:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.944:level=0[mix]"),
            "{g}"
        );
    }

    #[test]
    fn mix_filtergraph_sanitizes_gain() {
        let g = mix_filtergraph(&[MixInput { offset_ms: 0, gain: f64::NAN }, MixInput { offset_ms: 0, gain: -2.0 }]);
        assert!(g.contains("[1:a:0]") && g.contains("volume=1.000,adelay=delays=0:all=1[b1]"), "{g}");
        assert!(g.contains("volume=0.000,adelay=delays=0:all=1[b2]"), "{g}");
    }

    #[test]
    fn mix_args_copy_video_and_reencode_audio() {
        let backing = vec![(PathBuf::from("/r/backing/a.wav"), MixInput { offset_ms: 0, gain: 1.0 })];
        let a = j(&mix_args(Path::new("/r/t.mp4"), &backing, Path::new("/r/n.mp4"), "mp4", true));
        assert!(a.contains("-i /r/t.mp4 -i /r/backing/a.wav -filter_complex "), "{a}");
        assert!(a.contains("-map 0:v:0 -c:v copy -map [mix] -c:a aac -b:a 256k -movflags +faststart /r/n.mp4"), "{a}");
        let a = j(&mix_args(Path::new("/r/t.webm"), &backing, Path::new("/r/n.webm"), "webm", false));
        assert!(!a.contains("0:v:0"), "{a}");
        assert!(a.ends_with("-map [mix] -c:a libopus -b:a 256k /r/n.webm"), "{a}");
    }

    fn make_clip(bin: &Path, out: &Path, inputs: &[&str], extra: &[&str]) {
        let mut cmd = std::process::Command::new(bin.join("ffmpeg"));
        cmd.args(["-hide_banner", "-loglevel", "error", "-y"]);
        for i in inputs {
            cmd.args(["-f", "lavfi", "-i", i]);
        }
        let st = cmd.args(extra).arg(out).status().unwrap();
        assert!(st.success(), "making {}", out.display());
    }

    /// A silent 2 s video take + a full-scale 1 s mono tone placed at 0.5 s
    /// with gain 1.5: the mix keeps the picture (stream copy) and the take
    /// length, and the tone is in at unity pan, held under the limiter
    /// ceiling although the gain alone would clip.
    #[test]
    fn export_mix_real_media() {
        let Some(bin) = crate::modules::downloader::resolver::find_ffmpeg_dir(&[]) else {
            eprintln!("ffmpeg not available — skipping");
            return;
        };
        let dir = std::env::temp_dir().join(format!("stash-recmix-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let take = dir.join("take.mp4");
        make_clip(
            &bin,
            &take,
            &["testsrc=d=2:s=160x120:r=30", "anullsrc=r=48000:cl=stereo"],
            &["-t", "2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac"],
        );
        let tone = dir.join("tone.wav");
        // lavfi's sine is −18 dBFS; ×8 brings it to full scale.
        make_clip(&bin, &tone, &["sine=f=440:d=1:r=44100"], &["-af", "volume=8"]);
        let out = dir.join("mix.mp4");
        let backing = vec![(tone.clone(), MixInput { offset_ms: 500, gain: 1.5 })];
        mix_to_new(&take, &backing, &out, true).unwrap();
        assert_eq!(probe_video_dims(&out), Some((160, 120)));
        let dur = probe_duration_ms(&out).unwrap();
        assert!((1900..=2200).contains(&dur), "duration {dur}");
        let max = parse_max_volume(&ffmpeg_stderr(&volumedetect_args(&out)).unwrap()).unwrap();
        assert!(max > -3.0 && max <= 0.0, "max_volume {max}");
        // Negative offset (head cut) works too.
        let out2 = dir.join("mix2.mp4");
        let backing = vec![(tone, MixInput { offset_ms: -300, gain: 0.5 })];
        mix_to_new(&take, &backing, &out2, true).unwrap();
        assert!(out2.metadata().unwrap().len() > 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Silence 2 s + tone 2 s + silence 2 s → ≈ 0.3 + 2 + 1.0 s, for audio
    /// and video takes; crop of a 320×180 clip to 9:16.
    #[test]
    fn auto_trim_and_crop_real_media() {
        let Some(bin) = crate::modules::downloader::resolver::find_ffmpeg_dir(&[]) else {
            eprintln!("ffmpeg not available — skipping");
            return;
        };
        let dir = std::env::temp_dir().join(format!("stash-recedit2-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let tone = "sine=f=440:d=6:r=48000";
        let gate = "volume=volume=0:enable='lt(t,2)+gte(t,4)'";

        let wav = dir.join("rec-a.wav");
        make_clip(&bin, &wav, &[tone], &["-af", gate, "-c:a", "pcm_s16le"]);
        let mp4 = dir.join("rec-v.mp4");
        make_clip(
            &bin,
            &mp4,
            &["testsrc=d=6:s=320x180:r=30", tone],
            &["-af", gate, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac"],
        );
        let m4a = dir.join("rec-a.m4a");
        make_clip(&bin, &m4a, &[tone], &["-af", gate, "-c:a", "aac"]);
        let webm = dir.join("rec-v.webm");
        make_clip(
            &bin,
            &webm,
            &["testsrc=d=6:s=320x180:r=30", tone],
            &["-af", gate, "-c:v", "libvpx", "-b:v", "1M", "-c:a", "libopus"],
        );
        for (path, video) in [(&wav, false), (&m4a, false), (&mp4, true), (&webm, true)] {
            let t = auto_trim_in_place(path, video).unwrap().expect("should trim");
            let d = probe_duration_ms(path).unwrap();
            assert!((d - 3300).abs() <= 120, "{}: trimmed to {d} ms", path.display());
            assert!((t.cut_ms - 2700).abs() <= 150, "cut {} ms", t.cut_ms);
            // Second pass: edges are now within the pre-roll / tail → no-op.
            assert_eq!(auto_trim_in_place(path, video).unwrap(), None);
        }

        // Shift → trim (the finish order): a delayed audio stream still has
        // its edges found on the container timeline.
        let synced = dir.join("rec-s.mp4");
        make_clip(
            &bin,
            &synced,
            &["testsrc=d=6:s=320x180:r=30", tone],
            &["-af", gate, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac"],
        );
        shift_in_place(&synced, 300).unwrap();
        auto_trim_in_place(&synced, true).unwrap().expect("should trim the shifted take");
        let d = probe_duration_ms(&synced).unwrap();
        assert!((d - 3300).abs() <= 150, "shifted take trimmed to {d} ms");

        // All-silent take is left alone.
        let quiet = dir.join("rec-q.wav");
        make_clip(&bin, &quiet, &["anullsrc=r=48000:cl=mono"], &["-t", "3", "-c:a", "pcm_s16le"]);
        let before = std::fs::read(&quiet).unwrap();
        assert_eq!(auto_trim_in_place(&quiet, false).unwrap(), None);
        assert_eq!(std::fs::read(&quiet).unwrap(), before);

        // Crop 320×180 → 9:16.
        let src = dir.join("rec-c.mp4");
        make_clip(
            &bin,
            &src,
            &["testsrc=d=2:s=320x180:r=30", "sine=f=440:d=2:r=48000"],
            &["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac"],
        );
        let (fw, fh) = probe_video_dims(&src).unwrap();
        assert_eq!((fw, fh), (320, 180));
        let c = crop_pixels(aspect_rect((9, 16), fw, fh, 1.0, 0.5, 0.5), fw, fh).unwrap();
        assert_eq!((c.w, c.h), (100, 180));
        let out = dir.join("rec-c-crop.mp4");
        crop_to_new(&src, &out, c, export_scale(c), Some((500, 1500))).unwrap();
        assert_eq!(probe_video_dims(&out), Some((100, 180)));
        let d = probe_duration_ms(&out).unwrap();
        assert!((d - 1000).abs() <= 80, "cropped window {d} ms");
        let streams = std::process::Command::new(bin.join("ffprobe"))
            .args(["-v", "error", "-show_entries", "stream=codec_type", "-of", "csv=p=0"])
            .arg(&out)
            .output()
            .unwrap();
        let types = String::from_utf8_lossy(&streams.stdout);
        assert!(types.contains("video") && types.contains("audio"), "{types}");
        // Bad source → error, no output left behind.
        let bad = dir.join("bad.mp4");
        std::fs::write(&bad, b"nope").unwrap();
        let bad_out = dir.join("bad-crop.mp4");
        assert!(crop_to_new(&bad, &bad_out, c, None, None).is_err());
        assert!(!bad_out.exists());

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// End-to-end through real ffmpeg (skipped when it isn't installed).
    #[test]
    fn edits_real_media() {
        let Some(bin) = crate::modules::downloader::resolver::find_ffmpeg_dir(&[]) else {
            eprintln!("ffmpeg not available — skipping");
            return;
        };
        let dir = std::env::temp_dir().join(format!("stash-recedit-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("rec-1.mp4");
        let st = std::process::Command::new(bin.join("ffmpeg"))
            .args(["-hide_banner", "-loglevel", "error", "-y"])
            .args(["-f", "lavfi", "-i", "testsrc=d=2:s=160x120:r=30"])
            .args(["-f", "lavfi", "-i", "sine=f=440:d=2:r=48000"])
            .args(["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac"])
            .arg(&src)
            .status()
            .unwrap();
        assert!(st.success());

        // Presentation time of the first *real* audio packet (pts ≥ 0 in the
        // source — AAC priming packets sit before it) minus the first video
        // packet. Compared before/after so encoder priming cancels out.
        let av_gap = |path: &Path| -> f64 {
            let pts = |sel: &str| -> Vec<f64> {
                let o = std::process::Command::new(bin.join("ffprobe"))
                    .args(["-v", "error", "-select_streams", sel, "-show_entries", "packet=pts_time", "-of", "csv=p=0"])
                    .arg(path)
                    .output()
                    .unwrap();
                String::from_utf8_lossy(&o.stdout)
                    .lines()
                    .filter_map(|l| l.trim().trim_end_matches(',').parse().ok())
                    .collect()
            };
            let (a, v) = (pts("a"), pts("v"));
            a[1] - v.iter().cloned().fold(f64::INFINITY, f64::min)
        };
        let before = av_gap(&src);

        shift_in_place(&src, 120).unwrap();
        let shifted = av_gap(&src) - before;
        assert!((shifted - 0.120).abs() < 0.01, "shift +120 moved audio by {shifted}");
        assert!(!dir.join("rec-1.edit.mp4").exists());

        shift_in_place(&src, -120).unwrap();
        let back = av_gap(&src) - before;
        assert!(back.abs() < 0.01, "shift back left {back}");

        trim_in_place(&src, 500, 1500, true).unwrap();
        let dur = probe_duration_ms(&src).unwrap();
        assert!((dur - 1000).abs() <= 60, "trimmed duration {dur} ms");
        assert!(!dir.join("rec-1.edit.mp4").exists());

        let thumb = make_thumbnail(&src).unwrap();
        assert_eq!(thumb, dir.join("rec-1.jpg"));
        assert!(std::fs::metadata(&thumb).unwrap().len() > 0);

        // Failed edit leaves the original untouched and no temp behind.
        let bad = dir.join("bad.mp4");
        std::fs::write(&bad, b"not media").unwrap();
        assert!(shift_in_place(&bad, 50).is_err());
        assert_eq!(std::fs::read(&bad).unwrap(), b"not media");
        assert!(!dir.join("bad.edit.mp4").exists());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
