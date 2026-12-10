//! Tauri commands backing the embedded Recorder widget (hosted inside the
//! Valeton editor, but a standalone module — own SQLite store, own audio dir,
//! own agent surface — exactly like the Metronome).
//!
//! Capture happens browser-side via `MediaRecorder` (audio-only takes, or
//! camera + audio takes). The encoded stream is pushed here while recording —
//! `recorder_begin` → `recorder_chunk`* → `recorder_finish` — so a long video
//! take never has to fit in one IPC payload or in WebView memory. Metadata
//! lives in `recorder.sqlite`. Playback
//! reuses the shared media server — the audio dir is registered as an Audio
//! root in `lib.rs`, so the frontend streams takes through the generic
//! `media_stream_url` command. Deletes remove both the row and the file.

use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::Serialize;
use tauri::{Manager, State};

use crate::modules::recorder::repo::{RecorderRepo, RecordingRow};

/// A take being streamed to disk chunk by chunk (see `recorder_begin`).
pub struct PendingTake {
    file: std::fs::File,
    file_name: String,
    ext: String,
    bytes: u64,
}

pub struct RecorderState {
    pub repo: Mutex<RecorderRepo>,
    pub audio_dir: PathBuf,
    pending: Mutex<HashMap<String, PendingTake>>,
}

impl RecorderState {
    pub fn new(repo: RecorderRepo, audio_dir: PathBuf) -> Self {
        Self {
            repo: Mutex::new(repo),
            audio_dir,
            pending: Mutex::new(HashMap::new()),
        }
    }
}

/// What the frontend sees. `file_path` is absolute (joined from the live audio
/// dir) so it can be handed straight to `media_stream_url` / `revealItemInDir`.
#[derive(Debug, Clone, Serialize)]
pub struct Recording {
    pub id: String,
    pub name: String,
    pub file_path: String,
    pub ext: String,
    pub duration_ms: i64,
    pub size_bytes: i64,
    pub device: Option<String>,
    pub favorite: bool,
    pub created_at: i64,
    pub has_video: bool,
    /// Camera label the take was shot with (video takes).
    pub camera: Option<String>,
    /// A/V sync offset baked into the file, ms (`> 0` = audio delayed).
    pub av_offset_ms: i64,
    /// One-off message about how the take was saved (e.g. FX mux fallback).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

fn to_recording(row: RecordingRow, audio_dir: &Path) -> Recording {
    Recording {
        file_path: audio_dir.join(&row.file_name).display().to_string(),
        id: row.id,
        name: row.name,
        ext: row.ext,
        duration_ms: row.duration_ms,
        size_bytes: row.size_bytes,
        device: row.device,
        favorite: row.favorite,
        created_at: row.created_at,
        has_video: row.has_video,
        camera: row.camera,
        av_offset_ms: row.av_offset_ms,
        note: None,
    }
}

/// Lowercase, ASCII-alnum, ≤8 chars — anything else collapses to `webm`, the
/// browser default. Keeps the on-disk suffix meaningful without ever trusting
/// a free-form string into a filesystem path.
fn sanitize_ext(ext: &str) -> String {
    let cleaned = ext.trim().trim_start_matches('.').to_ascii_lowercase();
    if !cleaned.is_empty() && cleaned.len() <= 8 && cleaned.chars().all(|c| c.is_ascii_alphanumeric())
    {
        cleaned
    } else {
        "webm".into()
    }
}

fn clamp_offset(ms: i64) -> i64 {
    ms.clamp(-super::edit::MAX_AV_OFFSET_MS, super::edit::MAX_AV_OFFSET_MS)
}

/// Monotonic-ish, collision-free take id keyed off the wall clock in nanos —
/// two takes in the same millisecond still land on distinct files.
fn new_take_id() -> String {
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("rec-{nonce}")
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[tauri::command]
pub fn recorder_list(state: State<'_, RecorderState>) -> Result<Vec<Recording>, String> {
    let repo = state.repo.lock().map_err(|e| e.to_string())?;
    let rows = repo.list().map_err(|e| e.to_string())?;
    Ok(rows
        .into_iter()
        .map(|r| to_recording(r, &state.audio_dir))
        .collect())
}

/// Open a new streamed take. Returns the take id the frontend tags every
/// `recorder_chunk` with. The bytes land in `<id>.<ext>.part` and are only
/// renamed + indexed by `recorder_finish`, so a crash mid-take never leaves a
/// half-written file masquerading as a finished one in the list.
#[tauri::command]
pub fn recorder_begin(state: State<'_, RecorderState>, ext: String) -> Result<String, String> {
    std::fs::create_dir_all(&state.audio_dir)
        .map_err(|e| format!("create recorder dir: {e}"))?;
    let ext = sanitize_ext(&ext);
    let id = new_take_id();
    let file_name = format!("{id}.{ext}");
    let part = part_path(&state.audio_dir, &file_name);
    let file = std::fs::File::create(&part).map_err(|e| format!("open take: {e}"))?;
    state
        .pending
        .lock()
        .map_err(|e| e.to_string())?
        .insert(
            id.clone(),
            PendingTake {
                file,
                file_name,
                ext,
                bytes: 0,
            },
        );
    Ok(id)
}

/// Append one encoded chunk to an open take. Raw IPC body (no JSON number
/// array) so a 1080p camera stream costs a memcpy, not a 4× text blow-up; the
/// take id rides in the `x-take-id` header.
#[tauri::command]
pub fn recorder_chunk(
    state: State<'_, RecorderState>,
    request: tauri::ipc::Request<'_>,
) -> Result<(), String> {
    let id = request
        .headers()
        .get("x-take-id")
        .and_then(|v| v.to_str().ok())
        .ok_or("missing x-take-id header")?
        .to_string();
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("expected a raw byte body".into());
    };
    let mut pending = state.pending.lock().map_err(|e| e.to_string())?;
    let take = pending
        .get_mut(&id)
        .ok_or_else(|| format!("take {id} is not open"))?;
    take.file
        .write_all(bytes)
        .map_err(|e| format!("write take: {e}"))?;
    take.bytes += bytes.len() as u64;
    Ok(())
}

/// Extra info the frontend sends when the take was recorded through FX.
#[derive(Debug, Clone, serde::Deserialize)]
pub struct FxFinish {
    /// Wall-clock ms when the WebView recorder actually started (0 = no web capture).
    pub web_start_ms: f64,
    /// The web take carries backing audio (metronome / drums).
    pub web_has_audio: bool,
}

/// Close an open take, move it into place and index it. With `fx`, the
/// processed audio captured by the plugin host replaces the web audio: the
/// two are lined up and muxed (see `fx::mux`). With `auto_trim`, the silent
/// head/tail of the finished (synced) take is cut off — best effort.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn recorder_finish(
    app: tauri::AppHandle,
    state: State<'_, RecorderState>,
    take_id: String,
    duration_ms: i64,
    name: Option<String>,
    device: Option<String>,
    has_video: bool,
    fx: Option<FxFinish>,
    camera: Option<String>,
    av_offset_ms: Option<i64>,
    auto_trim: Option<bool>,
) -> Result<Recording, String> {
    let take = state
        .pending
        .lock()
        .map_err(|e| e.to_string())?
        .remove(&take_id)
        .ok_or_else(|| format!("take {take_id} is not open"))?;
    let part = part_path(&state.audio_dir, &take.file_name);
    take.file
        .sync_all()
        .map_err(|e| format!("flush take: {e}"))?;
    drop(take.file);

    let name = name
        .map(|n| n.trim().to_string())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| "Take".to_string());
    let device = device.map(|d| d.trim().to_string()).filter(|d| !d.is_empty());
    let camera = camera.map(|c| c.trim().to_string()).filter(|c| !c.is_empty());
    let av_offset = if has_video { clamp_offset(av_offset_ms.unwrap_or(0)) } else { 0 };

    let fx_take = match &fx {
        Some(_) => match super::fx::commands::stop_recording(&app, &take_id).await {
            Ok(t) => t,
            Err(e) => {
                tracing::warn!("fx take lost: {e}");
                None
            }
        },
        None => None,
    };

    let fx_lost = fx.is_some() && fx_take.is_none();
    // The A/V offset actually baked into the saved file(s).
    let mut applied_offset = 0;
    let (files, mut note) = if let (Some(fx), Some(fx_take)) = (fx, fx_take) {
        let sync = app
            .try_state::<super::fx::FxState>()
            .and_then(|s| s.config.lock().ok().map(|c| c.sync_offset_ms))
            .unwrap_or(0) as f64;
        let offset = if fx.web_start_ms > 0.0 && fx_take.start_unix_ms > 0.0 {
            fx_take.start_unix_ms - fx.web_start_ms + sync
        } else {
            sync
        };
        // A positive A/V offset delays the audio — the FX alignment shift has
        // the same sign, so the camera offset folds straight into it.
        let offset = if has_video { offset + av_offset as f64 } else { offset };
        let dir = state.audio_dir.clone();
        let (id, ext, bytes, web_audio) = (take_id.clone(), take.ext.clone(), take.bytes, fx.web_has_audio);
        let part2 = part.clone();
        let done = tauri::async_runtime::spawn_blocking(move || {
            super::fx::mux::finalize(&dir, &id, &part2, &ext, bytes, has_video, web_audio, &fx_take.path, offset)
        })
        .await
        .map_err(|e| e.to_string())??;
        // A failed mux keeps the raw web take (unshifted) + the FX WAV.
        if done.note.is_none() && done.files.iter().any(|f| f.has_video) {
            applied_offset = av_offset;
        }
        (done.files, done.note)
    } else {
        if take.bytes == 0 {
            let _ = std::fs::remove_file(&part);
            return Err("empty recording".into());
        }
        let abs = state.audio_dir.join(&take.file_name);
        std::fs::rename(&part, &abs).map_err(|e| format!("finalize take: {e}"))?;
        let file = super::fx::mux::OutFile {
            file_name: take.file_name.clone(),
            ext: take.ext.clone(),
            has_video,
            name_suffix: None,
        };
        let mut note = fx_lost.then(|| {
            "The plugin FX audio for this take was lost (the plugin host stopped); saved what the camera side captured.".to_string()
        });
        if has_video && av_offset != 0 {
            let path = abs.clone();
            let res = tauri::async_runtime::spawn_blocking(move || {
                super::edit::shift_in_place(&path, av_offset)
            })
            .await
            .map_err(|e| e.to_string())?;
            match res {
                Ok(()) => applied_offset = av_offset,
                Err(e) => {
                    tracing::warn!("recorder: A/V offset failed: {e}");
                    note = Some(format!("Couldn't apply the A/V sync offset: {e}"));
                }
            }
        }
        (vec![file], note)
    };

    // Auto-trim after the shift / mux so the edges are found on synced audio.
    // Only a single-file result: trimming the halves of a failed FX mux
    // independently would knock them out of step with each other.
    let mut trimmed_ms: Option<i64> = None;
    if auto_trim == Some(true) {
        if let [f] = files.as_slice() {
            let (path, video) = (state.audio_dir.join(&f.file_name), f.has_video);
            match tauri::async_runtime::spawn_blocking(move || super::edit::auto_trim_in_place(&path, video)).await {
                Ok(Ok(Some(t))) => {
                    trimmed_ms = Some(t.duration_ms);
                    note = Some(append_note(note, &format!("Trimmed {:.1} s of silence", t.cut_ms as f64 / 1000.0)));
                }
                Ok(Ok(None)) => {}
                Ok(Err(e)) => tracing::warn!("recorder: auto-trim skipped: {e}"),
                Err(e) => tracing::warn!("recorder: auto-trim task failed: {e}"),
            }
        } else {
            tracing::info!("recorder: auto-trim skipped for a split FX take");
        }
    }

    // Best-effort poster frames for the player; a missing ffmpeg just means
    // the list shows no thumbnail.
    let video_paths: Vec<PathBuf> = files
        .iter()
        .filter(|f| f.has_video)
        .map(|f| state.audio_dir.join(&f.file_name))
        .collect();
    if !video_paths.is_empty() {
        let _ = tauri::async_runtime::spawn_blocking(move || {
            for p in video_paths {
                let _ = super::edit::make_thumbnail(&p);
            }
        })
        .await;
    }

    let mut first: Option<Recording> = None;
    let mut repo = state.repo.lock().map_err(|e| e.to_string())?;
    for (i, f) in files.into_iter().enumerate() {
        let abs = state.audio_dir.join(&f.file_name);
        let size = std::fs::metadata(&abs).map(|m| m.len()).unwrap_or(0);
        let row = RecordingRow {
            id: if i == 0 { take_id.clone() } else { format!("{take_id}-{i}") },
            name: format!("{name}{}", f.name_suffix.unwrap_or_default()),
            file_name: f.file_name,
            ext: f.ext,
            duration_ms: trimmed_ms.unwrap_or(duration_ms).max(0),
            size_bytes: size as i64,
            device: device.clone(),
            favorite: false,
            created_at: now_ms(),
            has_video: f.has_video,
            camera: if f.has_video { camera.clone() } else { None },
            av_offset_ms: if f.has_video { applied_offset } else { 0 },
        };
        if let Err(e) = repo.insert(&row) {
            // Don't leave an orphan file if the metadata write fails.
            let _ = std::fs::remove_file(&abs);
            return Err(e.to_string());
        }
        if first.is_none() {
            let mut rec = to_recording(row, &state.audio_dir);
            rec.note = note.clone();
            first = Some(rec);
        }
    }
    first.ok_or_else(|| "empty recording".to_string())
}

/// Drop an open take (capture failed / was cancelled) and its partial file.
/// Unknown ids are a no-op — the caller only wants the take gone.
#[tauri::command]
pub async fn recorder_abort(
    app: tauri::AppHandle,
    state: State<'_, RecorderState>,
    take_id: String,
) -> Result<(), String> {
    let take = state
        .pending
        .lock()
        .map_err(|e| e.to_string())?
        .remove(&take_id);
    if let Some(take) = take {
        drop(take.file);
        let _ = std::fs::remove_file(part_path(&state.audio_dir, &take.file_name));
    }
    if let Ok(Some(fx)) = super::fx::commands::stop_recording(&app, &take_id).await {
        let _ = std::fs::remove_file(fx.path);
    }
    Ok(())
}

fn append_note(note: Option<String>, msg: &str) -> String {
    match note {
        Some(n) if !n.trim().is_empty() => format!("{} {msg}", n.trim_end()),
        _ => msg.to_string(),
    }
}

fn part_path(dir: &Path, file_name: &str) -> PathBuf {
    dir.join(format!("{file_name}.part"))
}

#[tauri::command]
pub fn recorder_rename(
    state: State<'_, RecorderState>,
    id: String,
    name: String,
) -> Result<Recording, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("name cannot be empty".into());
    }
    let mut repo = state.repo.lock().map_err(|e| e.to_string())?;
    repo.rename(&id, trimmed).map_err(|e| e.to_string())?;
    let row = repo
        .get(&id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("recording {id} not found"))?;
    Ok(to_recording(row, &state.audio_dir))
}

#[tauri::command]
pub fn recorder_set_favorite(
    state: State<'_, RecorderState>,
    id: String,
    favorite: bool,
) -> Result<Recording, String> {
    let mut repo = state.repo.lock().map_err(|e| e.to_string())?;
    repo.set_favorite(&id, favorite).map_err(|e| e.to_string())?;
    let row = repo
        .get(&id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("recording {id} not found"))?;
    Ok(to_recording(row, &state.audio_dir))
}

/// Deletes the row *and* the underlying file. A missing file is not an error —
/// the user's intent is "make this take gone", and a half-deleted record left
/// in the list would be more surprising than a silently-already-gone file.
#[tauri::command]
pub fn recorder_delete(state: State<'_, RecorderState>, id: String) -> Result<(), String> {
    let mut repo = state.repo.lock().map_err(|e| e.to_string())?;
    if let Some(row) = repo.get(&id).map_err(|e| e.to_string())? {
        let abs = state.audio_dir.join(&row.file_name);
        let _ = std::fs::remove_file(&abs);
        let _ = std::fs::remove_file(super::edit::thumb_path(&abs));
    }
    repo.delete(&id).map_err(|e| e.to_string())?;
    Ok(())
}

// -------------------- post-capture edits --------------------
//
// Plain fns shared by the Tauri commands and the agent tool
// (`recorder/agent.rs`). The repo lock is never held across an await.

fn load_row(state: &RecorderState, id: &str) -> Result<RecordingRow, String> {
    state
        .repo
        .lock()
        .map_err(|e| e.to_string())?
        .get(id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("recording {id} not found"))
}

/// The newest take, optionally only among video takes (agent "latest take").
pub fn latest_take(state: &RecorderState, video_only: bool) -> Result<Recording, String> {
    let rows = state.repo.lock().map_err(|e| e.to_string())?.list().map_err(|e| e.to_string())?;
    rows.into_iter()
        .find(|r| !video_only || r.has_video)
        .map(|r| to_recording(r, &state.audio_dir))
        .ok_or_else(|| if video_only { "there are no video takes yet" } else { "there are no takes yet" }.to_string())
}

fn store_media(state: &RecorderState, row: &RecordingRow, duration_ms: i64, av_offset_ms: i64) -> Result<Recording, String> {
    let abs = state.audio_dir.join(&row.file_name);
    let size = std::fs::metadata(&abs).map(|m| m.len() as i64).unwrap_or(row.size_bytes);
    let mut repo = state.repo.lock().map_err(|e| e.to_string())?;
    repo.update_media(&row.id, duration_ms, size, av_offset_ms).map_err(|e| e.to_string())?;
    let row = repo.get(&row.id).map_err(|e| e.to_string())?.ok_or("recording vanished")?;
    Ok(to_recording(row, &state.audio_dir))
}

/// Set a video take's total A/V offset to `offset_ms` (clamped to ±2 s),
/// remuxing the file losslessly by the difference to what is already baked in.
pub async fn set_av_offset(state: &RecorderState, id: &str, offset_ms: i64) -> Result<Recording, String> {
    let row = load_row(state, id)?;
    if !row.has_video {
        return Err("the A/V sync offset only applies to video takes".into());
    }
    let target = clamp_offset(offset_ms);
    let delta = target - row.av_offset_ms;
    if delta == 0 {
        return Ok(to_recording(row, &state.audio_dir));
    }
    let abs = state.audio_dir.join(&row.file_name);
    tauri::async_runtime::spawn_blocking(move || super::edit::shift_in_place(&abs, delta))
        .await
        .map_err(|e| e.to_string())??;
    store_media(state, &row, row.duration_ms, target)
}

/// Cut a take (audio or video) down to `[start_ms, end_ms)`, re-encoding.
pub async fn trim(state: &RecorderState, id: &str, start_ms: i64, end_ms: i64) -> Result<Recording, String> {
    let row = load_row(state, id)?;
    validate_trim(start_ms, end_ms, row.duration_ms)?;
    let abs = state.audio_dir.join(&row.file_name);
    let has_video = row.has_video;
    let duration = tauri::async_runtime::spawn_blocking(move || {
        super::edit::trim_in_place(&abs, start_ms, end_ms, has_video)?;
        if has_video {
            let _ = super::edit::make_thumbnail(&abs);
        }
        Ok::<_, String>(super::edit::probe_duration_ms(&abs).unwrap_or(end_ms - start_ms))
    })
    .await
    .map_err(|e| e.to_string())??;
    store_media(state, &row, duration, row.av_offset_ms)
}

/// The take `id`, or the newest (video) take when `None` — the agent's
/// "latest take" default.
pub fn take_or_latest(state: &RecorderState, id: Option<&str>, video_only: bool) -> Result<Recording, String> {
    match id.map(str::trim).filter(|s| !s.is_empty()) {
        Some(id) => Ok(to_recording(load_row(state, id)?, &state.audio_dir)),
        None => latest_take(state, video_only),
    }
}

/// Export a cropped copy of video take `id` as a NEW take (the original is
/// untouched). `rect` is normalized in the displayed source frame; an
/// optional `[start_ms, end_ms)` window limits the exported range. `label`
/// names the copy (`<name> · <label>`); derived from the crop aspect when
/// omitted.
pub async fn crop(
    state: &RecorderState,
    id: &str,
    rect: super::edit::CropRect,
    start_ms: Option<i64>,
    end_ms: Option<i64>,
    label: Option<String>,
) -> Result<Recording, String> {
    use super::edit;
    let src = load_row(state, id)?;
    if !src.has_video {
        return Err("only video takes can be cropped".into());
    }
    let window = match (start_ms, end_ms) {
        (None, None) => None,
        (s, e) => {
            let s = s.unwrap_or(0);
            let e = e
                .or((src.duration_ms > 0).then_some(src.duration_ms))
                .ok_or("`end_ms` is needed — the take's duration is unknown")?;
            validate_trim(s, e, src.duration_ms)?;
            Some((s, e))
        }
    };
    let new_id = new_take_id();
    let file_name = format!("{new_id}.{}", src.ext);
    let input = state.audio_dir.join(&src.file_name);
    let out = state.audio_dir.join(&file_name);
    let out2 = out.clone();
    let (pixels, duration) = tauri::async_runtime::spawn_blocking(move || {
        let (fw, fh) = edit::probe_video_dims(&input)
            .ok_or("couldn't read the video size — is ffmpeg installed (Settings → Downloads)?")?;
        let px = edit::crop_pixels(rect, fw, fh)?;
        edit::crop_to_new(&input, &out2, px, edit::export_scale(px), window)?;
        let _ = edit::make_thumbnail(&out2);
        let fallback = window.map_or(0, |(s, e)| e - s);
        Ok::<_, String>((px, edit::probe_duration_ms(&out2).unwrap_or(fallback)))
    })
    .await
    .map_err(|e| e.to_string())??;

    let label = label
        .map(|l| l.trim().chars().take(24).collect::<String>())
        .filter(|l| !l.is_empty())
        .unwrap_or_else(|| edit::aspect_label(pixels.w, pixels.h).to_string());
    let row = RecordingRow {
        id: new_id,
        name: format!("{} · {label}", src.name),
        file_name,
        ext: src.ext.clone(),
        duration_ms: duration.max(0),
        size_bytes: std::fs::metadata(&out).map(|m| m.len() as i64).unwrap_or(0),
        device: src.device.clone(),
        favorite: false,
        created_at: now_ms(),
        has_video: true,
        camera: src.camera.clone(),
        // The sync is baked into the source pixels/audio already.
        av_offset_ms: src.av_offset_ms,
    };
    let inserted = state.repo.lock().map_err(|e| e.to_string()).and_then(|mut r| r.insert(&row).map_err(|e| e.to_string()));
    if let Err(e) = inserted {
        let _ = std::fs::remove_file(&out);
        let _ = std::fs::remove_file(edit::thumb_path(&out));
        return Err(e);
    }
    Ok(to_recording(row, &state.audio_dir))
}

fn validate_trim(start_ms: i64, end_ms: i64, duration_ms: i64) -> Result<(), String> {
    if start_ms < 0 || end_ms <= start_ms {
        return Err("trim needs 0 ≤ start < end".into());
    }
    if duration_ms > 0 && end_ms > duration_ms + 500 {
        return Err(format!("trim end {end_ms} ms is past the end of the take ({duration_ms} ms)"));
    }
    if end_ms - start_ms < super::edit::MIN_TRIM_MS {
        return Err(format!("a trimmed take must be at least {} ms long", super::edit::MIN_TRIM_MS));
    }
    Ok(())
}

/// Poster frame for a video take as a `data:image/jpeg;base64,…` URL,
/// generated and cached as `<stem>.jpg` on first request. `None` for audio
/// takes or when ffmpeg isn't available.
pub async fn thumbnail(state: &RecorderState, id: &str) -> Result<Option<String>, String> {
    let row = load_row(state, id)?;
    if !row.has_video {
        return Ok(None);
    }
    let abs = state.audio_dir.join(&row.file_name);
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        let jpg = super::edit::thumb_path(&abs);
        if !jpg.exists() {
            super::edit::make_thumbnail(&abs).ok()?;
        }
        std::fs::read(&jpg).ok()
    })
    .await
    .map_err(|e| e.to_string())?;
    Ok(bytes.map(|b| {
        use base64::Engine;
        format!("data:image/jpeg;base64,{}", base64::engine::general_purpose::STANDARD.encode(b))
    }))
}

#[tauri::command]
pub async fn recorder_set_av_offset(
    state: State<'_, RecorderState>,
    id: String,
    offset_ms: i64,
) -> Result<Recording, String> {
    set_av_offset(&state, &id, offset_ms).await
}

#[tauri::command]
pub async fn recorder_trim(
    state: State<'_, RecorderState>,
    id: String,
    start_ms: i64,
    end_ms: i64,
) -> Result<Recording, String> {
    trim(&state, &id, start_ms, end_ms).await
}

/// JS: `invoke('recorder_crop', { id, rect: {x,y,w,h}, startMs?, endMs?, label? })`.
#[tauri::command]
pub async fn recorder_crop(
    state: State<'_, RecorderState>,
    id: String,
    rect: super::edit::CropRect,
    start_ms: Option<i64>,
    end_ms: Option<i64>,
    label: Option<String>,
) -> Result<Recording, String> {
    crop(&state, &id, rect, start_ms, end_ms, label).await
}

#[tauri::command]
pub async fn recorder_thumbnail(
    state: State<'_, RecorderState>,
    id: String,
) -> Result<Option<String>, String> {
    thumbnail(&state, &id).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_ext_keeps_known_and_falls_back() {
        assert_eq!(sanitize_ext("webm"), "webm");
        assert_eq!(sanitize_ext(".OGG"), "ogg");
        assert_eq!(sanitize_ext("m4a"), "m4a");
        assert_eq!(sanitize_ext("../evil"), "webm");
        assert_eq!(sanitize_ext(""), "webm");
        assert_eq!(sanitize_ext("waytoolongext"), "webm");
    }

    #[test]
    fn offset_is_clamped() {
        assert_eq!(clamp_offset(5000), 2000);
        assert_eq!(clamp_offset(-5000), -2000);
        assert_eq!(clamp_offset(-120), -120);
    }

    #[test]
    fn notes_append_with_a_space() {
        assert_eq!(append_note(None, "Trimmed 1.0 s of silence"), "Trimmed 1.0 s of silence");
        assert_eq!(append_note(Some("".into()), "x"), "x");
        assert_eq!(append_note(Some("FX lost. ".into()), "Trimmed"), "FX lost. Trimmed");
    }

    #[test]
    fn take_ids_are_rec_prefixed_and_distinct() {
        let (a, b) = (new_take_id(), new_take_id());
        assert!(a.starts_with("rec-") && a != b);
    }

    #[test]
    fn trim_window_validation() {
        assert!(validate_trim(500, 1500, 2000).is_ok());
        assert!(validate_trim(0, 2400, 2000).is_ok(), "duration slack");
        assert!(validate_trim(0, 2600, 2000).is_err());
        assert!(validate_trim(-1, 1000, 2000).is_err());
        assert!(validate_trim(1000, 1000, 2000).is_err());
        assert!(validate_trim(1000, 1100, 2000).is_err(), "too short");
        assert!(validate_trim(0, 5000, 0).is_ok(), "unknown duration");
    }
}
