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
use tauri::State;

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
    // Monotonic-ish, collision-free id keyed off the wall clock plus a nanos
    // tail — two takes in the same millisecond still land on distinct files.
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let id = format!("rec-{nonce}");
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

/// Close an open take, move it into place and index it.
#[tauri::command]
pub fn recorder_finish(
    state: State<'_, RecorderState>,
    take_id: String,
    duration_ms: i64,
    name: Option<String>,
    device: Option<String>,
    has_video: bool,
) -> Result<Recording, String> {
    let take = state
        .pending
        .lock()
        .map_err(|e| e.to_string())?
        .remove(&take_id)
        .ok_or_else(|| format!("take {take_id} is not open"))?;
    let part = part_path(&state.audio_dir, &take.file_name);
    if take.bytes == 0 {
        drop(take.file);
        let _ = std::fs::remove_file(&part);
        return Err("empty recording".into());
    }
    take.file
        .sync_all()
        .map_err(|e| format!("flush take: {e}"))?;
    drop(take.file);
    let abs = state.audio_dir.join(&take.file_name);
    std::fs::rename(&part, &abs).map_err(|e| format!("finalize take: {e}"))?;

    let name = name
        .map(|n| n.trim().to_string())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| "Take".to_string());

    let row = RecordingRow {
        id: take_id,
        name,
        file_name: take.file_name,
        ext: take.ext,
        duration_ms: duration_ms.max(0),
        size_bytes: take.bytes as i64,
        device: device.map(|d| d.trim().to_string()).filter(|d| !d.is_empty()),
        favorite: false,
        created_at: now_ms(),
        has_video,
    };
    {
        let mut repo = state.repo.lock().map_err(|e| e.to_string())?;
        if let Err(e) = repo.insert(&row) {
            // Don't leave an orphan file if the metadata write fails.
            let _ = std::fs::remove_file(&abs);
            return Err(e.to_string());
        }
    }
    Ok(to_recording(row, &state.audio_dir))
}

/// Drop an open take (capture failed / was cancelled) and its partial file.
/// Unknown ids are a no-op — the caller only wants the take gone.
#[tauri::command]
pub fn recorder_abort(state: State<'_, RecorderState>, take_id: String) -> Result<(), String> {
    let take = state
        .pending
        .lock()
        .map_err(|e| e.to_string())?
        .remove(&take_id);
    if let Some(take) = take {
        drop(take.file);
        let _ = std::fs::remove_file(part_path(&state.audio_dir, &take.file_name));
    }
    Ok(())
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
    }
    repo.delete(&id).map_err(|e| e.to_string())?;
    Ok(())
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
}
