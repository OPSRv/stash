//! Tauri commands backing the embedded Recorder widget (hosted inside the
//! Studio tab, but a standalone module — own SQLite store, own audio dir,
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
    /// Running timeline renders by source take id (see `render.rs`).
    pub renders: Mutex<HashMap<String, std::sync::Arc<super::render::RenderJob>>>,
}

impl RecorderState {
    pub fn new(repo: RecorderRepo, audio_dir: PathBuf) -> Self {
        Self {
            repo: Mutex::new(repo),
            audio_dir,
            pending: Mutex::new(HashMap::new()),
            renders: Mutex::new(HashMap::new()),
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
    /// A reference from a second microphone was captured with this take —
    /// the camera's own / the Mac's mic (video: auto-sync works) or, for an
    /// audio take, the Mac's mic beside the interface (first-click compare).
    pub has_reference: bool,
    /// One-off message about how the take was saved (e.g. FX mux fallback).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    /// Backing tracks recorded under this take (separate lanes, never baked
    /// into the file — see `recorder_export_mix`).
    pub tracks: Vec<super::backing::BackingTrack>,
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
        has_reference: row.ref_file_name.is_some(),
        note: None,
        tracks: Vec::new(),
    }
}

/// [`to_recording`] plus the take's backing tracks (caller holds the repo).
pub(super) fn to_recording_in(repo: &RecorderRepo, row: RecordingRow, audio_dir: &Path) -> Recording {
    let mut tracks: Vec<_> = repo
        .list_tracks(Some(&row.id))
        .unwrap_or_default()
        .into_iter()
        .map(|t| super::backing::to_track(t, audio_dir))
        .collect();
    // Once the take has a timeline it is the truth for the lanes' mix.
    super::timeline_store::overlay_lanes(repo, &row.id, &mut tracks);
    Recording { tracks, ..to_recording(row, audio_dir) }
}

/// [`to_recording_in`] taking the repo lock itself.
pub(super) fn recording_of(state: &RecorderState, row: RecordingRow) -> Recording {
    match state.repo.lock() {
        Ok(repo) => to_recording_in(&repo, row, &state.audio_dir),
        Err(_) => to_recording(row, &state.audio_dir),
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
pub(super) fn new_take_id() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    // The macOS clock ticks in microseconds, so two back-to-back calls can
    // read the same instant; never hand out a value twice.
    static LAST: AtomicU64 = AtomicU64::new(0);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    let prev = LAST
        .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |last| Some(now.max(last + 1)))
        .unwrap_or(0);
    let nonce = now.max(prev + 1);
    format!("rec-{nonce}")
}

pub(super) fn now_ms() -> i64 {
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
        .map(|r| to_recording_in(&repo, r, &state.audio_dir))
        .collect())
}

/// Open a new streamed take. Returns the take id the frontend tags every
/// `recorder_chunk` with. The bytes land in `<id>.<ext>.part` and are only
/// renamed + indexed by `recorder_finish`, so a crash mid-take never leaves a
/// half-written file masquerading as a finished one in the list.
///
/// With `ref_of` (an open take's id) this opens that take's reference-mic
/// sidecar instead (`<take>.ref.<ext>`); its chunks go through
/// `recorder_chunk` with the returned id and `recorder_finish` of the main
/// take indexes it.
#[tauri::command]
pub fn recorder_begin(
    state: State<'_, RecorderState>,
    ext: String,
    ref_of: Option<String>,
) -> Result<String, String> {
    std::fs::create_dir_all(&state.audio_dir)
        .map_err(|e| format!("create recorder dir: {e}"))?;
    let ext = sanitize_ext(&ext);
    let mut pending = state.pending.lock().map_err(|e| e.to_string())?;
    let (id, file_name) = match ref_of.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        // Only an open take may get a reference — never trust a free-form
        // string into a file name.
        Some(main) if pending.contains_key(main) => (ref_take_id(main), format!("{main}.ref.{ext}")),
        Some(main) => return Err(format!("take {main} is not open")),
        None => {
            let id = new_take_id();
            let file_name = format!("{id}.{ext}");
            (id, file_name)
        }
    };
    let part = part_path(&state.audio_dir, &file_name);
    let file = std::fs::File::create(&part).map_err(|e| format!("open take: {e}"))?;
    pending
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

/// Pending-map id of take `main`'s reference sidecar.
fn ref_take_id(main: &str) -> String {
    format!("{main}.ref")
}

/// Close a pending reference sidecar: keep it (renamed into place) when
/// `keep`, otherwise drop its partial file. Returns the kept file name.
fn finalize_reference(dir: &Path, take: PendingTake, keep: bool) -> Option<String> {
    let part = part_path(dir, &take.file_name);
    let _ = take.file.sync_all();
    drop(take.file);
    if keep && take.bytes > 0 && std::fs::rename(&part, dir.join(&take.file_name)).is_ok() {
        return Some(take.file_name);
    }
    let _ = std::fs::remove_file(&part);
    None
}

/// Capture info for the reference mic recorded beside a take.
#[derive(Debug, Clone, serde::Deserialize)]
pub struct RefFinish {
    /// `performance.now()` of the reference recorder's start minus the main
    /// recorder's — where the reference's t = 0 sits on the take's clock.
    pub skew_ms: f64,
}

/// Session backing tracks played under the take (see `backing.rs`).
#[derive(Debug, Clone, serde::Deserialize)]
pub struct BackingFinish {
    /// Where the backing's t = 0 (the downbeat it started on, as heard and
    /// played along to) sits on the take file's clock, ms — before any A/V
    /// shift / trim applied while saving.
    pub anchor_ms: f64,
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
    reference: Option<RefFinish>,
    backing: Option<BackingFinish>,
) -> Result<Recording, String> {
    let (take, ref_take) = {
        let mut pending = state.pending.lock().map_err(|e| e.to_string())?;
        let take = pending
            .remove(&take_id)
            .ok_or_else(|| format!("take {take_id} is not open"))?;
        (take, pending.remove(&ref_take_id(&take_id)))
    };
    // Kept only when the frontend measured where it starts (its skew).
    let ref_file = ref_take.and_then(|t| finalize_reference(&state.audio_dir, t, reference.is_some()));
    let mut ref_offset_ms = reference.as_ref().map_or(0, |r| r.skew_ms.round() as i64);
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
    // How far saving moved the take's audio on its timeline (A/V shift, FX
    // alignment) — backing lanes ride along with the audio.
    let mut backing_shift: i64 = 0;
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
        // The mux lays FX audio on the web recorder's clock (where the
        // backing anchor was measured), delayed by the sync nudge + A/V
        // offset. Without web capture the file is the FX host's own clock.
        if done.note.is_none() && fx.web_start_ms > 0.0 && fx_take.start_unix_ms > 0.0 {
            backing_shift = (sync + if has_video { av_offset as f64 } else { 0.0 }).round() as i64;
        }
        (done.files, done.note)
    } else {
        if take.bytes == 0 {
            let _ = std::fs::remove_file(&part);
            if let Some(f) = &ref_file {
                let _ = std::fs::remove_file(state.audio_dir.join(f));
            }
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
                Ok(()) => {
                    applied_offset = av_offset;
                    // A fresh take's streams both start at 0: a positive
                    // offset delays the audio, a negative one the picture.
                    backing_shift = av_offset.max(0);
                }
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
            let track_ref = ref_file.is_some();
            match tauri::async_runtime::spawn_blocking(move || {
                // Where the picture starts, before the cut moves it (an
                // audio file has none — the cut moves the anchor fully).
                let vs = track_ref.then(|| super::tracks::probe_video(&path)).flatten();
                super::edit::auto_trim_in_place(&path, video).map(|t| t.map(|t| (t, vs)))
            })
            .await
            {
                Ok(Ok(Some((t, vs)))) => {
                    ref_offset_ms += ref_shift_for_trim(t.start_ms, vs);
                    backing_shift -= t.start_ms;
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

    let ref_owner = reference_owner(&files);
    let mut ref_file = ref_file;
    if ref_owner.is_none() {
        if let Some(f) = ref_file.take() {
            let _ = std::fs::remove_file(state.audio_dir.join(f));
        }
    }

    let mut first: Option<Recording> = None;
    let mut repo = state.repo.lock().map_err(|e| e.to_string())?;
    for (i, f) in files.into_iter().enumerate() {
        let owns_ref = ref_owner == Some(i);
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
            ref_file_name: if owns_ref { ref_file.clone() } else { None },
            ref_offset_ms: if owns_ref { ref_offset_ms } else { 0 },
        };
        if let Err(e) = repo.insert(&row) {
            // Don't leave an orphan file if the metadata write fails.
            let _ = std::fs::remove_file(&abs);
            if let Some(r) = row.ref_file_name.as_ref() {
                let _ = std::fs::remove_file(state.audio_dir.join(r));
            }
            return Err(e.to_string());
        }
        if first.is_none() {
            let mut rec = to_recording(row, &state.audio_dir);
            rec.note = note.clone();
            first = Some(rec);
        }
    }
    // Snapshot the session's backing tracks onto the take (files are shared).
    let mut first = first.ok_or_else(|| "empty recording".to_string())?;
    if let Some(b) = backing.filter(|b| b.anchor_ms.is_finite()) {
        let delta = b.anchor_ms.round() as i64 + backing_shift;
        if let Err(e) = repo.copy_tracks(None, &take_id, delta, super::backing::new_track_id) {
            tracing::warn!("recorder: backing snapshot failed: {e}");
        }
        first = Recording { note: first.note.take(), ..to_recording_in(&repo, repo.get(&take_id).ok().flatten().ok_or("take vanished")?, &state.audio_dir) };
    }
    // Take-saved broadcast (the practice journal counts takes).
    let _ = tauri::Emitter::emit(&app, "recorder:saved", serde_json::json!({ "id": first.id, "duration_ms": first.duration_ms }));
    Ok(first)
}

/// Drop an open take (capture failed / was cancelled) and its partial file.
/// Unknown ids are a no-op — the caller only wants the take gone.
#[tauri::command]
pub async fn recorder_abort(
    app: tauri::AppHandle,
    state: State<'_, RecorderState>,
    take_id: String,
) -> Result<(), String> {
    let taken = {
        let mut pending = state.pending.lock().map_err(|e| e.to_string())?;
        [pending.remove(&take_id), pending.remove(&ref_take_id(&take_id))]
    };
    for take in taken.into_iter().flatten() {
        drop(take.file);
        let _ = std::fs::remove_file(part_path(&state.audio_dir, &take.file_name));
    }
    if let Ok(Some(fx)) = super::fx::commands::stop_recording(&app, &take_id).await {
        let _ = std::fs::remove_file(fx.path);
    }
    Ok(())
}

/// How far a cut at `start_ms` moves the reference anchor (relative to the
/// first video frame): only the part of the cut past where the picture
/// starts (`video_start_ms`) removes frames. Audio takes (`None`): all of it.
fn ref_shift_for_trim(start_ms: i64, video: Option<super::tracks::VideoInfo>) -> i64 {
    let vs = video.map_or(0, |v| v.start_ms.round() as i64);
    -(start_ms - vs).max(0)
}

/// Which saved file keeps the reference: the (first) video file, else a
/// lone audio file. A split FX fallback without video drops it — its halves
/// have no common clock to anchor the reference to.
fn reference_owner(files: &[super::fx::mux::OutFile]) -> Option<usize> {
    files.iter().position(|f| f.has_video).or((files.len() == 1).then_some(0))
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
    Ok(to_recording_in(&repo, row, &state.audio_dir))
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
    Ok(to_recording_in(&repo, row, &state.audio_dir))
}

/// Deletes the row *and* the underlying file. A missing file is not an error —
/// the user's intent is "make this take gone", and a half-deleted record left
/// in the list would be more surprising than a silently-already-gone file.
#[tauri::command]
pub fn recorder_delete(app: tauri::AppHandle, state: State<'_, RecorderState>, id: String) -> Result<(), String> {
    // Its render / freezes / plugin host would otherwise outlive it (and a
    // finishing freeze recreate the cache dir purged below).
    super::cleanup::on_take_deleted(&app, &id);
    let mut repo = state.repo.lock().map_err(|e| e.to_string())?;
    if let Some(row) = repo.get(&id).map_err(|e| e.to_string())? {
        let abs = state.audio_dir.join(&row.file_name);
        let _ = std::fs::remove_file(&abs);
        let _ = std::fs::remove_file(super::edit::thumb_path(&abs));
        if let Some(r) = &row.ref_file_name {
            let _ = std::fs::remove_file(state.audio_dir.join(r));
        }
        super::tracks::purge_cache(&state.audio_dir, &id);
    }
    super::track_fx::purge_take(&state.audio_dir, &id);
    // Imported media belongs to the take alone.
    for f in repo.delete_media_of(&id).map_err(|e| e.to_string())? {
        super::timeline_media::remove_file(&state.audio_dir, &f);
    }
    let files = repo.delete(&id).map_err(|e| e.to_string())?;
    for f in files {
        super::backing::gc_backing_file(&repo, &state.audio_dir, &f);
    }
    Ok(())
}

// -------------------- post-capture edits --------------------
//
// Plain fns shared by the Tauri commands and the agent tool
// (`recorder/agent.rs`). The repo lock is never held across an await.

pub(super) fn load_row(state: &RecorderState, id: &str) -> Result<RecordingRow, String> {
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
        .map(|r| recording_of(state, r))
        .ok_or_else(|| if video_only { "there are no video takes yet" } else { "there are no takes yet" }.to_string())
}

fn store_media(state: &RecorderState, row: &RecordingRow, duration_ms: i64, av_offset_ms: i64) -> Result<Recording, String> {
    let abs = state.audio_dir.join(&row.file_name);
    let size = std::fs::metadata(&abs).map(|m| m.len() as i64).unwrap_or(row.size_bytes);
    let mut repo = state.repo.lock().map_err(|e| e.to_string())?;
    repo.update_media(&row.id, duration_ms, size, av_offset_ms).map_err(|e| e.to_string())?;
    let row = repo.get(&row.id).map_err(|e| e.to_string())?.ok_or("recording vanished")?;
    Ok(to_recording_in(&repo, row, &state.audio_dir))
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
        return Ok(recording_of(state, row));
    }
    let abs = state.audio_dir.join(&row.file_name);
    let track_ref = row.ref_file_name.is_some();
    // Backing lanes follow the audio: measure how far the shift moved it.
    // The reference shares the picture's clock: it moves with the first
    // video frame (the shift may delay the picture).
    let (audio_moved, video_moved) = tauri::async_runtime::spawn_blocking(move || {
        let before = super::tracks::probe_audio_start_ms(&abs);
        let v_before = track_ref.then(|| super::tracks::probe_video(&abs)).flatten();
        super::edit::shift_in_place(&abs, delta)?;
        let after = super::tracks::probe_audio_start_ms(&abs);
        let v_after = track_ref.then(|| super::tracks::probe_video(&abs)).flatten();
        let moved = match (before, after) {
            (Some(b), Some(a)) => (a - b).round() as i64,
            _ => delta.max(0),
        };
        let video_moved = match (v_before, v_after) {
            (Some(b), Some(a)) => (a.start_ms - b.start_ms).round() as i64,
            _ => 0,
        };
        Ok::<_, String>((moved, video_moved))
    })
    .await
    .map_err(|e| e.to_string())??;
    super::tracks::purge_cache(&state.audio_dir, id);
    if let Ok(mut repo) = state.repo.lock() {
        let _ = repo.shift_tracks(id, audio_moved);
        // Same move for the take's timeline document (when it has one).
        let lanes: Vec<String> = repo.list_tracks(Some(id)).unwrap_or_default().into_iter().map(|t| t.id).collect();
        if let Err(e) = super::timeline_store::rebase_stored(&mut repo, &row, |doc| {
            use super::timeline::{rebase_source, SourceRef};
            for lane in &lanes {
                rebase_source(doc, &SourceRef::backing(lane), audio_moved);
            }
            rebase_source(doc, &SourceRef::reference(), video_moved);
        }) {
            tracing::warn!("recorder: rebasing the timeline after an A/V shift failed: {e}");
        }
    }
    store_media(state, &row, row.duration_ms, target)
}

/// Cut a take (audio or video) down to `[start_ms, end_ms)`, re-encoding.
pub async fn trim(state: &RecorderState, id: &str, start_ms: i64, end_ms: i64) -> Result<Recording, String> {
    let row = load_row(state, id)?;
    validate_trim(start_ms, end_ms, row.duration_ms)?;
    // The region is in edit time — the file's own time only while the take's
    // clips keep their default layout.
    let blocked = super::timeline_store::trim_blocker(&*state.repo.lock().map_err(|e| e.to_string())?, &row);
    if let Some(why) = blocked {
        return Err(why);
    }
    let abs = state.audio_dir.join(&row.file_name);
    let has_video = row.has_video;
    let track_ref = row.ref_file_name.is_some();
    let (duration, video, video_after) = tauri::async_runtime::spawn_blocking(move || {
        // Where the picture starts, before the cut moves it.
        let video = track_ref.then(|| super::tracks::probe_video(&abs)).flatten();
        super::edit::trim_in_place(&abs, start_ms, end_ms, has_video)?;
        if has_video {
            let _ = super::edit::make_thumbnail(&abs);
        }
        let video_after = track_ref.then(|| super::tracks::probe_video(&abs)).flatten();
        Ok::<_, String>((super::edit::probe_duration_ms(&abs).unwrap_or(end_ms - start_ms), video, video_after))
    })
    .await
    .map_err(|e| e.to_string())??;
    super::tracks::purge_cache(&state.audio_dir, id);
    let ref_shift = if track_ref { ref_shift_for_trim(start_ms, video) } else { 0 };
    {
        let mut repo = state.repo.lock().map_err(|e| e.to_string())?;
        // The cut moves the audio (and the backing lanes with it) earlier.
        let _ = repo.shift_tracks(id, -start_ms);
        if ref_shift != 0 {
            repo.shift_ref_offset(id, ref_shift).map_err(|e| e.to_string())?;
        }
        // The take's timeline document follows: the take's own clips are cut
        // with the file, the lanes move like their rows, the reference to
        // where its new anchor lands (first video frame + offset).
        let ref_moved = match (video, video_after) {
            (Some(b), Some(a)) => (a.start_ms - b.start_ms).round() as i64 + ref_shift,
            _ => ref_shift,
        };
        let lanes: Vec<String> = repo.list_tracks(Some(id)).unwrap_or_default().into_iter().map(|t| t.id).collect();
        let old_len = row.duration_ms;
        if let Err(e) = super::timeline_store::rebase_stored(&mut repo, &row, |doc| {
            use super::timeline::{rebase_source, retrim_source, SourceRef};
            retrim_source(doc, &SourceRef::take(), start_ms, old_len, duration);
            for lane in &lanes {
                rebase_source(doc, &SourceRef::backing(lane), -start_ms);
            }
            rebase_source(doc, &SourceRef::reference(), ref_moved);
        }) {
            tracing::warn!("recorder: rebasing the timeline after a trim failed: {e}");
        }
    }
    store_media(state, &row, duration, row.av_offset_ms)
}

/// The take `id`, or the newest (video) take when `None` — the agent's
/// "latest take" default.
pub fn take_or_latest(state: &RecorderState, id: Option<&str>, video_only: bool) -> Result<Recording, String> {
    match id.map(str::trim).filter(|s| !s.is_empty()) {
        Some(id) => Ok(recording_of(state, load_row(state, id)?)),
        None => latest_take(state, video_only),
    }
}

/// The take `id`, or the newest take that carries a reference mic when
/// `None` — the agent's auto-sync default.
pub fn take_or_latest_with_reference(state: &RecorderState, id: Option<&str>) -> Result<Recording, String> {
    if let Some(id) = id.map(str::trim).filter(|s| !s.is_empty()) {
        return Ok(recording_of(state, load_row(state, id)?));
    }
    let rows = state.repo.lock().map_err(|e| e.to_string())?.list().map_err(|e| e.to_string())?;
    rows.into_iter()
        .find(|r| r.ref_file_name.is_some())
        .map(|r| recording_of(state, r))
        .ok_or_else(|| "no take has a reference mic recording yet — record a new take".to_string())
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
        // The copy is re-encoded from its own window; it gets no reference.
        ref_file_name: None,
        ref_offset_ms: 0,
    };
    let inserted = state.repo.lock().map_err(|e| e.to_string()).and_then(|mut r| {
        r.insert(&row).map_err(|e| e.to_string())?;
        // The copy keeps the source's backing lanes, moved to its window.
        let shift = -window.map_or(0, |(s, _)| s);
        if let Err(e) = r.copy_tracks(Some(&src.id), &row.id, shift, super::backing::new_track_id) {
            tracing::warn!("recorder: copying backing tracks to the crop failed: {e}");
        }
        Ok(())
    });
    if let Err(e) = inserted {
        let _ = std::fs::remove_file(&out);
        let _ = std::fs::remove_file(edit::thumb_path(&out));
        return Err(e);
    }
    Ok(recording_of(state, row))
}

pub(super) fn validate_trim(start_ms: i64, end_ms: i64, duration_ms: i64) -> Result<(), String> {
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
    app: tauri::AppHandle,
    state: State<'_, RecorderState>,
    id: String,
    offset_ms: i64,
) -> Result<Recording, String> {
    let rec = set_av_offset(&state, &id, offset_ms).await?;
    super::timeline_store::notify(Some(&app), &state, &id);
    Ok(rec)
}

#[tauri::command]
pub async fn recorder_trim(
    app: tauri::AppHandle,
    state: State<'_, RecorderState>,
    id: String,
    start_ms: i64,
    end_ms: i64,
) -> Result<Recording, String> {
    let rec = trim(&state, &id, start_ms, end_ms).await?;
    super::timeline_store::notify(Some(&app), &state, &id);
    Ok(rec)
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

// -------------------- timeline tracks + auto-sync --------------------

/// Which track's peaks `recorder_waveform` returns.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TrackKind {
    /// The take's own (interface) audio.
    Audio,
    /// The camera-mic reference of a video take.
    Reference,
}

/// Waveform peaks of a take's audio or of its reference, on the take's
/// timeline. Computed once per file version (cached in `.thumbs`).
pub async fn waveform(state: &RecorderState, id: &str, track: TrackKind) -> Result<super::tracks::Waveform, String> {
    let row = load_row(state, id)?;
    let dir = state.audio_dir.clone();
    let take = dir.join(&row.file_name);
    let id = row.id.clone();
    let reference = row.ref_file_name.clone();
    let ref_offset = row.ref_offset_ms;
    tauri::async_runtime::spawn_blocking(move || match track {
        TrackKind::Audio => Ok(super::tracks::waveform(&dir, &id, "audio", &take, true)?.at(0)),
        TrackKind::Reference => {
            let file = reference.ok_or("this take has no reference audio")?;
            let peaks = super::tracks::waveform(&dir, &id, "ref", &dir.join(file), false)?;
            // `ref_offset_ms` counts from the first video frame; an audio
            // take has none, so its file's t = 0 is the anchor.
            let video_start = super::tracks::probe_video(&take).unwrap_or_default().start_ms;
            Ok(peaks.at((video_start + ref_offset as f64).round() as i64))
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// First clicks of the take's audio and of its reference on the take's
/// timeline, and their distance — the audio-take counterpart of auto-sync
/// (there is no picture to move the audio against).
pub async fn click_gap(state: &RecorderState, id: &str) -> Result<super::tracks::ClickGap, String> {
    let main = waveform(state, id, TrackKind::Audio).await?;
    let reference = waveform(state, id, TrackKind::Reference).await?;
    Ok(super::tracks::click_gap(&main, &reference))
}

/// Filmstrip frames (JPEG `data:` URLs, evenly spaced, oldest first) plus the
/// picture's frame rate when known.
#[derive(Debug, Clone, Serialize)]
pub struct Filmstrip {
    pub frames: Vec<String>,
    pub fps: Option<f64>,
    /// Width / height of the frames as displayed (rotation applied).
    pub aspect: Option<f64>,
}

pub async fn filmstrip(state: &RecorderState, id: &str, count: usize) -> Result<Filmstrip, String> {
    let row = load_row(state, id)?;
    if !row.has_video {
        return Err("only video takes have a filmstrip".into());
    }
    let dir = state.audio_dir.clone();
    let take = dir.join(&row.file_name);
    let id = row.id.clone();
    tauri::async_runtime::spawn_blocking(move || filmstrip_of(&dir, &id, &take, count))
        .await
        .map_err(|e| e.to_string())?
}

/// Filmstrip of any video file (`key` names its cache entries). Blocking.
pub(super) fn filmstrip_of(dir: &Path, key: &str, media: &Path, count: usize) -> Result<Filmstrip, String> {
    use base64::Engine;
    let paths = super::tracks::filmstrip(dir, key, media, count)?;
    let fps = super::tracks::probe_video(media).and_then(|v| v.fps);
    let read: Vec<Option<String>> = paths
        .iter()
        .map(|p| {
            std::fs::read(p)
                .ok()
                .map(|b| format!("data:image/jpeg;base64,{}", base64::engine::general_purpose::STANDARD.encode(b)))
        })
        .collect();
    // A frame that couldn't be extracted borrows its nearest neighbour.
    let first = read.iter().flatten().next().cloned().ok_or("couldn't extract any frames")?;
    let aspect = paths
        .iter()
        .find_map(|p| std::fs::read(p).ok().as_deref().and_then(super::tracks::jpeg_dims))
        .filter(|(w, h)| *w > 0 && *h > 0)
        .map(|(w, h)| f64::from(w) / f64::from(h));
    let mut last = first;
    let frames = read
        .into_iter()
        .map(|f| {
            if let Some(f) = f {
                last = f;
            }
            last.clone()
        })
        .collect();
    Ok(Filmstrip { frames, fps, aspect })
}

/// Line the take's audio up against its camera-mic reference. Returns the
/// absolute target offset (for [`set_av_offset`]) and how sure it is; never
/// changes the file.
pub async fn autosync(state: &RecorderState, id: &str) -> Result<super::tracks::SyncResult, String> {
    let row = load_row(state, id)?;
    if !row.has_video {
        return Err(if row.ref_file_name.is_some() {
            "auto-sync moves the audio against the picture; an audio take has none — compare the first clicks instead (the take player marks them)"
        } else {
            "auto-sync only applies to video takes"
        }
        .into());
    }
    let reference = row
        .ref_file_name
        .clone()
        .ok_or("this take has no reference mic audio — record a new video take to use auto-sync")?;
    let dir = state.audio_dir.clone();
    let (take, reference) = (dir.join(&row.file_name), dir.join(reference));
    let (ref_offset, applied) = (row.ref_offset_ms, row.av_offset_ms);
    tauri::async_runtime::spawn_blocking(move || super::tracks::autosync_files(&take, &reference, ref_offset, applied))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn recorder_waveform(
    state: State<'_, RecorderState>,
    id: String,
    track: TrackKind,
) -> Result<super::tracks::Waveform, String> {
    waveform(&state, &id, track).await
}

#[tauri::command]
pub async fn recorder_filmstrip(
    state: State<'_, RecorderState>,
    id: String,
    count: usize,
) -> Result<Filmstrip, String> {
    filmstrip(&state, &id, count).await
}

#[tauri::command]
pub async fn recorder_autosync(
    state: State<'_, RecorderState>,
    id: String,
) -> Result<super::tracks::SyncResult, String> {
    autosync(&state, &id).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trim_moves_the_reference_only_past_the_picture_start() {
        use super::super::tracks::VideoInfo;
        let at = |ms: f64| Some(VideoInfo { start_ms: ms, fps: None });
        assert_eq!(ref_shift_for_trim(1500, None), -1500);
        assert_eq!(ref_shift_for_trim(1500, at(200.0)), -1300);
        assert_eq!(ref_shift_for_trim(100, at(200.0)), 0);
        assert_eq!(ref_shift_for_trim(0, at(0.0)), 0);
    }

    #[test]
    fn the_reference_rides_with_video_or_a_lone_audio_file() {
        use super::super::fx::mux::OutFile;
        let f = |has_video| OutFile { file_name: "x".into(), ext: "m4a".into(), has_video, name_suffix: None };
        assert_eq!(reference_owner(&[f(false)]), Some(0), "audio take");
        assert_eq!(reference_owner(&[f(true)]), Some(0));
        assert_eq!(reference_owner(&[f(false), f(true)]), Some(1), "split FX video take");
        assert_eq!(reference_owner(&[f(false), f(false)]), None, "split FX audio take");
        assert_eq!(reference_owner(&[]), None);
    }

    #[test]
    fn reference_ids_hang_off_the_take() {
        assert_eq!(ref_take_id("rec-1"), "rec-1.ref");
    }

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
