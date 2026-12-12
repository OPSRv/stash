//! Media imported into the take editor ("Import media…", the assistant's
//! `import_media`): audio or video files that become sources of the take's
//! timeline (`SourceKind::Media`).
//!
//! Storage: one row per file in `recording_media`, owned by the take — the
//! file is copied (or transcoded) to `<audio dir>/media/<id>.<ext>` and
//! deleted with the take or by [`remove`]. Not the backing-lane table:
//! backing lanes are audio-only, shared with the recording session and get
//! a track of their own on every read (`timeline::reconcile`); an imported
//! file is placed where the user puts it, may carry a picture, and its clips
//! may be deleted without the file popping back as a track.
//!
//! Playability: the editor previews through WKWebView media elements.
//! Audio in the backing formats is copied as is (the same set the backing
//! lanes play); other sound-only files become AAC `.m4a`. Video in mp4 /
//! mov / m4v with H.264 / HEVC and AAC / MP3 / ALAC (or no) sound is copied;
//! anything else (WebM, MKV, AVI, VP8/9, AV1, Opus …) is transcoded to H.264 +
//! AAC `.mp4`.

use std::path::{Path, PathBuf};

use serde::Deserialize;
use tauri::State;

use super::commands::{self as rc, Filmstrip, RecorderState};
use super::repo::MediaRow;
use super::timeline::{self as tl, MediaSpec, Op, SourceRef, Timeline, TrackKind};
use super::timeline_clips::Bounds;
use super::timeline_store::{self as store, TimelineView};
use super::timeline_tracks as tt;

/// Sub-folder of the recorder audio dir holding imported media.
pub const MEDIA_DIR: &str = "media";

/// Largest file copied in.
const MAX_IMPORT_BYTES: u64 = 4 << 30;

const WHY: &str = "import media into the take editor";

/// What ffprobe says about a file.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Probe {
    pub video_codec: Option<String>,
    pub audio_codec: Option<String>,
    pub duration_ms: Option<i64>,
}

/// `ffprobe -show_entries stream=codec_type,codec_name:stream_disposition=attached_pic:format=duration -of json`.
/// Cover art (an attached picture) is not a picture track.
pub fn parse_probe(json: &str) -> Option<Probe> {
    let v: serde_json::Value = serde_json::from_str(json).ok()?;
    let mut out = Probe::default();
    for s in v.get("streams")?.as_array()? {
        let kind = s.get("codec_type").and_then(|x| x.as_str()).unwrap_or_default();
        let codec = s.get("codec_name").and_then(|x| x.as_str()).unwrap_or("unknown").to_ascii_lowercase();
        let cover = s.get("disposition").and_then(|d| d.get("attached_pic")).and_then(|x| x.as_i64()) == Some(1);
        match kind {
            "video" if !cover && out.video_codec.is_none() => out.video_codec = Some(codec),
            "audio" if out.audio_codec.is_none() => out.audio_codec = Some(codec),
            _ => {}
        }
    }
    out.duration_ms = v
        .get("format")
        .and_then(|f| f.get("duration"))
        .and_then(|d| d.as_str())
        .and_then(|d| d.parse::<f64>().ok())
        .filter(|d| d.is_finite() && *d > 0.0)
        .map(|d| (d * 1000.0).round() as i64);
    Some(out)
}

/// How a file gets into the pool.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ImportPlan {
    /// Copied as is, keeping its extension.
    Copy(String),
    /// Re-encoded to this container (`mp4` = H.264 + AAC, `m4a` = AAC).
    Transcode(&'static str),
}

/// Copy what WKWebView plays, transcode the rest (see the module docs).
pub fn plan_import(ext: &str, p: &Probe) -> Result<ImportPlan, String> {
    let ext = ext.to_ascii_lowercase();
    match (&p.video_codec, &p.audio_codec) {
        (None, None) => Err("that file has neither sound nor picture".into()),
        (None, Some(_)) => Ok(if super::backing::IMPORT_EXTS.contains(&ext.as_str()) {
            ImportPlan::Copy(ext)
        } else {
            ImportPlan::Transcode("m4a")
        }),
        (Some(v), a) => {
            let container = matches!(ext.as_str(), "mp4" | "mov" | "m4v");
            let video = matches!(v.as_str(), "h264" | "hevc");
            let audio = a.as_deref().is_none_or(|a| matches!(a, "aac" | "mp3" | "alac"));
            Ok(if container && video && audio { ImportPlan::Copy(ext) } else { ImportPlan::Transcode("mp4") })
        }
    }
}

fn probe_file(path: &Path) -> Result<Probe, String> {
    let dir = super::fx::mux::ffmpeg_dir(WHY)?;
    let out = std::process::Command::new(dir.join("ffprobe"))
        .args([
            "-v",
            "error",
            "-show_entries",
            "stream=codec_type,codec_name:stream_disposition=attached_pic:format=duration",
            "-of",
            "json",
        ])
        .arg(path)
        .stdin(std::process::Stdio::null())
        .output()
        .map_err(|e| format!("ffprobe: {e}"))?;
    if !out.status.success() {
        return Err("couldn't read that file — is it audio or video?".into());
    }
    parse_probe(&String::from_utf8_lossy(&out.stdout)).ok_or_else(|| "couldn't read that file".into())
}

/// Collision-free media id (`md-<nanos>-<seq>`).
pub fn new_media_id() -> String {
    super::backing::new_track_id().replacen("bk-", "md-", 1)
}

/// Delete an imported file (a `media/…` path) and its cached peaks / frames.
pub fn remove_file(audio_dir: &Path, file_name: &str) {
    if !file_name.starts_with(&format!("{MEDIA_DIR}/")) || file_name.contains("..") {
        return;
    }
    let abs = audio_dir.join(file_name);
    let _ = std::fs::remove_file(&abs);
    if let Some(stem) = abs.file_stem() {
        super::tracks::purge_cache(audio_dir, &stem.to_string_lossy());
    }
}

/// Copy / transcode `src` into the pool as `media/<id>.<ext>`. Blocking.
/// Returns the stored file name and the row's facts.
fn store_file(audio_dir: &Path, id: &str, src: &Path) -> Result<(String, Probe, (i64, i64, f64)), String> {
    let ext = super::edit::ext_of(src);
    let probe = probe_file(src)?;
    let plan = plan_import(&ext, &probe)?;
    let out_ext = match &plan {
        ImportPlan::Copy(e) => e.clone(),
        ImportPlan::Transcode(e) => e.to_string(),
    };
    let file_name = format!("{MEDIA_DIR}/{id}.{out_ext}");
    let dest = audio_dir.join(&file_name);
    std::fs::create_dir_all(audio_dir.join(MEDIA_DIR)).map_err(|e| format!("create media dir: {e}"))?;
    let has_video = probe.video_codec.is_some();
    let res = match plan {
        ImportPlan::Copy(_) => std::fs::copy(src, &dest).map(|_| ()).map_err(|e| format!("copy media: {e}")),
        ImportPlan::Transcode(e) => {
            let attempts = super::edit::encoder_attempts(e, has_video, |enc| {
                // H.264 wants even sizes and 4:2:0.
                let vf = has_video.then_some("scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p");
                super::edit::reencode_args(src, &dest, None, vf, e, has_video, enc)
            });
            super::edit::run_attempts(&attempts, &dest)
        }
    };
    if let Err(e) = res {
        let _ = std::fs::remove_file(&dest);
        return Err(e);
    }
    let duration = super::edit::probe_duration_ms(&dest).or(probe.duration_ms).unwrap_or(0);
    let picture = if has_video {
        let (w, h) = super::edit::probe_video_dims(&dest).unwrap_or((0, 0));
        let fps = super::tracks::probe_video(&dest).and_then(|v| v.fps).unwrap_or(0.0);
        (w as i64, h as i64, fps)
    } else {
        (0, 0, 0.0)
    };
    Ok((file_name, Probe { duration_ms: Some(duration), ..probe }, picture))
}

/// The ops that place freshly imported `media` at `at_ms`: a picture on a
/// new video track on top of the stack (or `track` when it is a video
/// track), its sound linked on a new audio track (or `track` when it is an
/// audio track). Track names default to the file's name.
pub fn import_ops(doc: &Timeline, media: &MediaSpec, name: &str, track: Option<&str>, at_ms: i64) -> Result<Vec<Op>, String> {
    let given = match track.map(str::trim).filter(|t| !t.is_empty()) {
        Some(q) => Some(tl::find_track(doc, q).ok_or_else(|| format!("no track matching \"{q}\""))?),
        None => None,
    };
    let mut work = doc.clone();
    let mut ops = Vec::new();
    let target = |kind: TrackKind, work: &mut Timeline, ops: &mut Vec<Op>| -> String {
        if let Some(i) = given.filter(|i| doc.tracks[*i].kind == kind) {
            return doc.tracks[i].id.clone();
        }
        ops.push(Op::AddTrack { kind, name: Some(name.to_string()), index: None });
        tt::add_track(work, kind, Some(name), None)
    };
    if given.is_some_and(|i| doc.tracks[i].kind == TrackKind::Video) && !media.has_video {
        return Err("that file has no picture — put it on an audio track".into());
    }
    let video = media.has_video.then(|| target(TrackKind::Video, &mut work, &mut ops));
    let audio = media.has_audio.then(|| target(TrackKind::Audio, &mut work, &mut ops));
    let (track, linked_track) = match (video, audio) {
        (Some(v), a) => (v, a),
        (None, Some(a)) => (a, None),
        (None, None) => return Err("that file has neither sound nor picture".into()),
    };
    ops.push(Op::InsertClip {
        track,
        source: SourceRef::media(&media.id),
        at_ms: at_ms.max(0),
        src_in_ms: None,
        src_out_ms: None,
        linked_track,
    });
    Ok(ops)
}

/// Import the file at `path` into take `take_id` and place it at `at_ms`
/// (default 0). Returns the updated timeline (also broadcast).
pub async fn import(
    app: Option<&tauri::AppHandle>,
    state: &RecorderState,
    take_id: &str,
    path: &Path,
    track: Option<&str>,
    at_ms: Option<i64>,
) -> Result<TimelineView, String> {
    let row = rc::load_row(state, take_id)?;
    let meta = std::fs::metadata(path).map_err(|e| format!("can't read {}: {e}", path.display()))?;
    if !meta.is_file() {
        return Err(format!("{} is not a file", path.display()));
    }
    if meta.len() > MAX_IMPORT_BYTES {
        return Err("that file is too large to import (max 4 GB)".into());
    }
    let id = new_media_id();
    let (dir, src, mid) = (state.audio_dir.clone(), path.to_path_buf(), id.clone());
    let (file_name, probe, (width, height, fps)) =
        tauri::async_runtime::spawn_blocking(move || store_file(&dir, &mid, &src)).await.map_err(|e| e.to_string())??;
    let name = super::backing::track_name(None, path);
    let media = MediaRow {
        id: id.clone(),
        recording_id: row.id.clone(),
        name: name.clone(),
        file_name: file_name.clone(),
        has_video: probe.video_codec.is_some(),
        has_audio: probe.audio_codec.is_some(),
        duration_ms: probe.duration_ms.unwrap_or(0),
        width,
        height,
        fps,
        created_at: rc::now_ms(),
    };
    let undo = |state: &RecorderState| {
        if let Ok(mut repo) = state.repo.lock() {
            let _ = repo.delete_media(&id);
        }
        remove_file(&state.audio_dir, &file_name);
    };
    if let Err(e) = state.repo.lock().map_err(|e| e.to_string()).and_then(|mut r| r.insert_media(&media).map_err(|e| e.to_string())) {
        undo(state);
        return Err(e);
    }
    let spec = MediaSpec { id: id.clone(), duration_ms: media.duration_ms, has_video: media.has_video, has_audio: media.has_audio };
    let placed = store::mutate(app, state, take_id, None, |doc, take| {
        let ops = import_ops(doc, &spec, &name, track, at_ms.unwrap_or(0))?;
        tl::apply_in(doc, &ops, &Bounds::from_spec(take))
    })
    .await;
    if placed.is_err() {
        undo(state);
    }
    placed
}

/// Drop imported media `media_id` of take `take_id`: its clips leave the
/// timeline and the file is deleted (not undoable).
pub async fn remove(app: Option<&tauri::AppHandle>, state: &RecorderState, take_id: &str, media_id: &str) -> Result<TimelineView, String> {
    {
        let mut repo = state.repo.lock().map_err(|e| e.to_string())?;
        let m = repo
            .get_media(media_id)
            .map_err(|e| e.to_string())?
            .filter(|m| m.recording_id == take_id)
            .ok_or_else(|| format!("take {take_id} has no imported media {media_id}"))?;
        repo.delete_media(&m.id).map_err(|e| e.to_string())?;
        remove_file(&state.audio_dir, &m.file_name);
    }
    // The read reconciles the clips of the gone file away; store that.
    store::mutate(app, state, take_id, None, |doc, _| Ok(doc.clone())).await
}

fn media_file(state: &RecorderState, id: &str) -> Result<(MediaRow, PathBuf), String> {
    let m = state
        .repo
        .lock()
        .map_err(|e| e.to_string())?
        .get_media(id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("imported media {id} not found"))?;
    let path = state.audio_dir.join(&m.file_name);
    Ok((m, path))
}

// -------------------- Tauri commands --------------------

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportArgs {
    pub take_id: String,
    pub path: String,
    #[serde(default)]
    pub track: Option<String>,
    #[serde(default)]
    pub at_ms: Option<i64>,
}

/// JS: `invoke('recorder_media_import', { args: { takeId, path, track?, atMs? } })`.
#[tauri::command]
pub async fn recorder_media_import(app: tauri::AppHandle, state: State<'_, RecorderState>, args: ImportArgs) -> Result<TimelineView, String> {
    import(Some(&app), &state, &args.take_id, Path::new(args.path.trim()), args.track.as_deref(), args.at_ms).await
}

#[tauri::command]
pub async fn recorder_media_remove(
    app: tauri::AppHandle,
    state: State<'_, RecorderState>,
    take_id: String,
    media_id: String,
) -> Result<TimelineView, String> {
    remove(Some(&app), &state, &take_id, &media_id).await
}

/// Peaks of an imported file's sound (cached per file), its t = 0 at 0.
#[tauri::command]
pub async fn recorder_media_waveform(state: State<'_, RecorderState>, id: String) -> Result<super::tracks::Waveform, String> {
    let (m, path) = media_file(&state, &id)?;
    if !m.has_audio {
        return Err("that file has no sound".into());
    }
    let dir = state.audio_dir.clone();
    tauri::async_runtime::spawn_blocking(move || Ok(super::tracks::waveform(&dir, &m.id, "media", &path, true)?.at(0)))
        .await
        .map_err(|e| e.to_string())?
}

/// Filmstrip frames of an imported video.
#[tauri::command]
pub async fn recorder_media_filmstrip(state: State<'_, RecorderState>, id: String, count: usize) -> Result<Filmstrip, String> {
    let (m, path) = media_file(&state, &id)?;
    if !m.has_video {
        return Err("that file has no picture".into());
    }
    let dir = state.audio_dir.clone();
    tauri::async_runtime::spawn_blocking(move || rc::filmstrip_of(&dir, &m.id, &path, count))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::modules::recorder::timeline::{apply_in, default_for, TakeSpec};

    #[test]
    fn probe_json_ignores_cover_art() {
        let mp3 = r#"{"streams":[{"codec_name":"mp3","codec_type":"audio"},{"codec_name":"mjpeg","codec_type":"video","disposition":{"attached_pic":1}}],"format":{"duration":"12.500000"}}"#;
        let p = parse_probe(mp3).unwrap();
        assert_eq!(p, Probe { video_codec: None, audio_codec: Some("mp3".into()), duration_ms: Some(12_500) });
        let mov = r#"{"streams":[{"codec_name":"h264","codec_type":"video","disposition":{"attached_pic":0}},{"codec_name":"aac","codec_type":"audio"}],"format":{"duration":"N/A"}}"#;
        let p = parse_probe(mov).unwrap();
        assert_eq!((p.video_codec.as_deref(), p.audio_codec.as_deref(), p.duration_ms), (Some("h264"), Some("aac"), None));
        assert!(parse_probe("nope").is_none());
    }

    #[test]
    fn plans_copy_what_the_web_view_plays() {
        let p = |v: Option<&str>, a: Option<&str>| Probe { video_codec: v.map(Into::into), audio_codec: a.map(Into::into), duration_ms: None };
        assert_eq!(plan_import("WAV", &p(None, Some("pcm_s16le"))).unwrap(), ImportPlan::Copy("wav".into()));
        assert_eq!(plan_import("opus", &p(None, Some("opus"))).unwrap(), ImportPlan::Transcode("m4a"));
        assert_eq!(plan_import("mov", &p(Some("h264"), Some("aac"))).unwrap(), ImportPlan::Copy("mov".into()));
        assert_eq!(plan_import("mp4", &p(Some("hevc"), None)).unwrap(), ImportPlan::Copy("mp4".into()));
        assert_eq!(plan_import("webm", &p(Some("vp9"), Some("opus"))).unwrap(), ImportPlan::Transcode("mp4"));
        assert_eq!(plan_import("mp4", &p(Some("h264"), Some("opus"))).unwrap(), ImportPlan::Transcode("mp4"));
        assert!(plan_import("txt", &p(None, None)).is_err());
    }

    fn spec(media: MediaSpec) -> TakeSpec {
        TakeSpec { has_video: false, duration_ms: 8_000, media: vec![media], ..TakeSpec::default() }
    }

    #[test]
    fn import_ops_place_picture_and_sound() {
        let clip = MediaSpec { id: "md-1".into(), duration_ms: 3_000, has_video: true, has_audio: true };
        let s = spec(clip.clone());
        let doc = default_for(&s);
        let ops = import_ops(&doc, &clip, "Intro", None, 1_000).unwrap();
        let out = apply_in(&doc, &ops, &Bounds::from_spec(&s)).unwrap();
        let ids: Vec<_> = out.tracks.iter().map(|t| (t.id.as_str(), t.name.as_str(), t.clips.len())).collect();
        assert_eq!(ids, [("v2", "Intro", 1), ("a1", "Audio", 1), ("a2", "Intro", 1)], "an audio take gains a picture track");
        assert_eq!(out.tracks[0].clips[0].link, out.tracks[2].clips[0].link);
        assert_eq!((out.tracks[2].clips[0].at_ms, out.tracks[2].clips[0].src_out_ms), (1_000, 3_000));

        // A sound file onto a given audio track.
        let loop_ = MediaSpec { id: "md-2".into(), duration_ms: 2_000, has_video: false, has_audio: true };
        let s2 = spec(loop_.clone());
        let ops = import_ops(&doc, &loop_, "Loop", Some("a1"), 9_000).unwrap();
        assert_eq!(ops.len(), 1, "no new track");
        let out = apply_in(&doc, &ops, &Bounds::from_spec(&s2)).unwrap();
        assert_eq!(out.tracks[0].clips.len(), 2);
        assert!(import_ops(&out, &loop_, "Loop", Some("nope"), 0).is_err());
        let with_v = apply_in(&doc, &[Op::AddTrack { kind: TrackKind::Video, name: None, index: None }], &Bounds::from_spec(&s2)).unwrap();
        assert!(import_ops(&with_v, &loop_, "Loop", Some("v2"), 0).is_err(), "no picture to put on a video track");
    }

    /// Real files: a WAV is copied as is, a WebM (VP9 + Opus — not playable
    /// in WKWebView) becomes an H.264 + AAC mp4 with its size and length.
    #[test]
    fn stores_real_media() {
        let Some(bin) = crate::modules::downloader::resolver::find_ffmpeg_dir(&[]) else {
            eprintln!("ffmpeg not available — skipping");
            return;
        };
        use crate::modules::recorder::edit::tests::make_clip;
        let dir = std::env::temp_dir().join(format!("stash-media-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("src")).unwrap();
        let wav = dir.join("src/loop.wav");
        make_clip(&bin, &wav, &["sine=f=440:d=1:r=48000"], &[]);
        let (name, probe, picture) = store_file(&dir, "md-a", &wav).unwrap();
        assert_eq!(name, "media/md-a.wav");
        assert_eq!((probe.video_codec, picture), (None, (0, 0, 0.0)));
        assert!((950..=1_050).contains(&probe.duration_ms.unwrap()));

        let webm = dir.join("src/clip.webm");
        make_clip(
            &bin,
            &webm,
            &["testsrc=d=1:s=161x121:r=25", "sine=f=880:d=1:r=48000"],
            &["-t", "1", "-c:v", "libvpx-vp9", "-c:a", "libopus"],
        );
        let (name, probe, (w, h, fps)) = store_file(&dir, "md-b", &webm).unwrap();
        assert_eq!(name, "media/md-b.mp4");
        let stored = parse_probe(&{
            let out = std::process::Command::new(bin.join("ffprobe"))
                .args(["-v", "error", "-show_entries", "stream=codec_type,codec_name:format=duration", "-of", "json"])
                .arg(dir.join(&name))
                .output()
                .unwrap();
            String::from_utf8_lossy(&out.stdout).into_owned()
        })
        .unwrap();
        assert_eq!((stored.video_codec.as_deref(), stored.audio_codec.as_deref()), (Some("h264"), Some("aac")));
        assert_eq!((w, h), (160, 120), "even size for H.264");
        assert!((fps - 25.0).abs() < 0.5 && probe.duration_ms.unwrap() > 800);
        remove_file(&dir, &name);
        assert!(!dir.join(&name).exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
