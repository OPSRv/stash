//! Backing tracks ("minus" lanes): audio files that play under a take while
//! it is recorded and sit next to it as separate lanes in the player. They
//! are never baked into the take — "Export mix" renders a NEW take with them
//! mixed in, the original stays untouched.
//!
//! Storage: rows in `recording_tracks` (see `repo.rs`). Rows with no
//! `recording_id` are the pending session (what plays under the next REC);
//! `recorder_finish` snapshots them onto the new take. Files live under
//! `<audio dir>/backing/` and are shared between rows — an imported file is
//! copied in once, every take recorded over it points at the same copy, and
//! it is deleted only once the last row referencing it is gone
//! ([`gc_backing_file`]).
//!
//! Plain fns are shared by the Tauri commands and the agent tool
//! (`recorder/agent.rs`); every mutation emits `recorder:tracks` so an open
//! Recorder refreshes its session list / player lanes.

use std::path::{Path, PathBuf};

use serde::Serialize;
use tauri::{Emitter, State};

use super::commands::{self as rc, Recording, RecorderState};
use super::repo::{RecorderRepo, RecordingRow, TrackPatch, TrackRow};

/// Sub-folder of the recorder audio dir holding backing files.
pub const BACKING_DIR: &str = "backing";

/// Audio formats accepted by "+ Track → Audio file…".
pub const IMPORT_EXTS: &[&str] = &["wav", "mp3", "flac", "m4a", "aiff", "aif", "ogg"];

/// Largest file we copy in (a 10-minute 96 kHz / 32-bit stereo WAV is ~460 MB).
const MAX_IMPORT_BYTES: u64 = 1 << 30;

/// Drums grooves are rendered in the WebView and arrive as WAV bytes.
const MAX_WAV_BYTES: usize = 512 << 20;

/// Track kinds.
pub const KIND_FILE: &str = "file";
pub const KIND_DRUMS: &str = "drums";

/// What the frontend / agent sees. `file_path` is absolute (for
/// `media_stream_url`).
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct BackingTrack {
    pub id: String,
    /// `None` = pending session track.
    pub recording_id: Option<String>,
    pub kind: String,
    pub name: String,
    pub file_path: String,
    pub offset_ms: i64,
    pub gain: f64,
    pub muted: bool,
    pub position: i64,
    pub duration_ms: i64,
}

pub fn to_track(t: TrackRow, audio_dir: &Path) -> BackingTrack {
    BackingTrack {
        file_path: audio_dir.join(&t.file_name).display().to_string(),
        id: t.id,
        recording_id: t.recording_id,
        kind: t.kind,
        name: t.name,
        offset_ms: t.offset_ms,
        gain: t.gain,
        muted: t.muted,
        position: t.position,
        duration_ms: t.duration_ms,
    }
}

/// Collision-free track id (`bk-<nanos>-<seq>`).
pub fn new_track_id() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("bk-{nanos}-{}", SEQ.fetch_add(1, Ordering::Relaxed))
}

/// Lower-cased extension of an importable audio file, or an error naming
/// what is accepted.
pub fn import_ext(path: &Path) -> Result<String, String> {
    let ext = path
        .extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    if IMPORT_EXTS.contains(&ext.as_str()) {
        Ok(ext)
    } else {
        Err(format!("unsupported audio file — use {}", IMPORT_EXTS.join(", ")))
    }
}

/// Track label from a user-given name or the file stem: trimmed, one line,
/// at most 80 chars.
pub fn track_name(given: Option<&str>, path: &Path) -> String {
    let raw = given
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| path.file_stem().map(|s| s.to_string_lossy().into_owned()))
        .unwrap_or_else(|| "Backing".into());
    let one_line: String = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let name: String = one_line.chars().take(80).collect();
    if name.is_empty() { "Backing".into() } else { name }
}

/// Minimal RIFF/WAVE sanity check for rendered grooves.
pub fn is_wav(bytes: &[u8]) -> bool {
    bytes.len() > 44 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WAVE"
}

/// Delete `file_name` (a `backing/…` path) once no row references it, plus
/// its cached waveform. Caller holds the repo lock.
pub fn gc_backing_file(repo: &RecorderRepo, audio_dir: &Path, file_name: &str) {
    // Never follow anything outside the backing folder.
    if !file_name.starts_with(&format!("{BACKING_DIR}/")) || file_name.contains("..") {
        return;
    }
    if repo.track_file_in_use(file_name).unwrap_or(true) {
        return;
    }
    let abs = audio_dir.join(file_name);
    let _ = std::fs::remove_file(&abs);
    if let Some(stem) = abs.file_stem() {
        super::tracks::purge_cache(audio_dir, &stem.to_string_lossy());
    }
}

/// Tell an open Recorder that tracks of `recording_id` (or the session)
/// changed.
fn emit_changed(app: Option<&tauri::AppHandle>, recording_id: Option<&str>) {
    if let Some(app) = app {
        let _ = app.emit("recorder:tracks", serde_json::json!({ "recording_id": recording_id }));
    }
}

fn lock(state: &RecorderState) -> Result<std::sync::MutexGuard<'_, RecorderRepo>, String> {
    state.repo.lock().map_err(|e| e.to_string())
}

pub fn list(state: &RecorderState, recording_id: Option<&str>) -> Result<Vec<BackingTrack>, String> {
    let rows = lock(state)?.list_tracks(recording_id).map_err(|e| e.to_string())?;
    Ok(rows.into_iter().map(|t| to_track(t, &state.audio_dir)).collect())
}

fn get(state: &RecorderState, id: &str) -> Result<TrackRow, String> {
    lock(state)?
        .get_track(id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("backing track {id} not found"))
}

/// Insert a freshly written backing file as a new lane of `recording_id`
/// (or the session). Removes the file again when the row can't be written.
fn insert_new(
    state: &RecorderState,
    recording_id: Option<String>,
    kind: &str,
    name: String,
    file_name: String,
    duration_ms: i64,
) -> Result<BackingTrack, String> {
    let mut repo = lock(state)?;
    let row = TrackRow {
        id: new_track_id(),
        position: repo.next_track_position(recording_id.as_deref()).map_err(|e| e.to_string())?,
        recording_id,
        kind: kind.into(),
        name,
        file_name,
        offset_ms: 0,
        gain: 1.0,
        muted: false,
        duration_ms: duration_ms.max(0),
    };
    if let Err(e) = repo.insert_track(&row) {
        let _ = std::fs::remove_file(state.audio_dir.join(&row.file_name));
        return Err(e.to_string());
    }
    Ok(to_track(row, &state.audio_dir))
}

/// Copy the audio file at `src` into the backing folder and add it as a lane
/// of take `recording_id`, or of the pending session when `None`.
pub async fn import_file(
    app: Option<&tauri::AppHandle>,
    state: &RecorderState,
    src: &Path,
    name: Option<&str>,
    recording_id: Option<String>,
) -> Result<BackingTrack, String> {
    let ext = import_ext(src)?;
    let meta = std::fs::metadata(src).map_err(|e| format!("can't read {}: {e}", src.display()))?;
    if !meta.is_file() {
        return Err(format!("{} is not a file", src.display()));
    }
    if meta.len() > MAX_IMPORT_BYTES {
        return Err("that file is too large for a backing track (max 1 GB)".into());
    }
    if let Some(id) = recording_id.as_deref() {
        rc::load_row(state, id)?;
    }
    let file_name = format!("{BACKING_DIR}/{}.{ext}", new_track_id());
    let dest = state.audio_dir.join(&file_name);
    let (from, to) = (src.to_path_buf(), dest.clone());
    let duration = tauri::async_runtime::spawn_blocking(move || {
        std::fs::create_dir_all(to.parent().unwrap_or(Path::new("."))).map_err(|e| format!("create backing dir: {e}"))?;
        std::fs::copy(&from, &to).map_err(|e| format!("copy backing file: {e}"))?;
        Ok::<_, String>(super::edit::probe_duration_ms(&to).unwrap_or(0))
    })
    .await
    .map_err(|e| e.to_string())??;
    let track = insert_new(state, recording_id, KIND_FILE, track_name(name, src), file_name, duration)?;
    emit_changed(app, track.recording_id.as_deref());
    Ok(track)
}

/// Store a WAV rendered in the WebView (Drums groove) as a session lane.
pub fn add_wav(
    app: Option<&tauri::AppHandle>,
    state: &RecorderState,
    bytes: &[u8],
    kind: &str,
    name: Option<&str>,
    duration_ms: i64,
) -> Result<BackingTrack, String> {
    if !is_wav(bytes) {
        return Err("expected WAV audio".into());
    }
    if bytes.len() > MAX_WAV_BYTES {
        return Err("rendered audio is too large".into());
    }
    let kind = if kind == KIND_DRUMS { KIND_DRUMS } else { KIND_FILE };
    let file_name = format!("{BACKING_DIR}/{}.wav", new_track_id());
    let dest = state.audio_dir.join(&file_name);
    std::fs::create_dir_all(state.audio_dir.join(BACKING_DIR)).map_err(|e| format!("create backing dir: {e}"))?;
    std::fs::write(&dest, bytes).map_err(|e| format!("write backing file: {e}"))?;
    let label = track_name(name, Path::new(if kind == KIND_DRUMS { "Drums" } else { "Backing" }));
    let track = insert_new(state, None, kind, label, file_name, duration_ms)?;
    emit_changed(app, None);
    Ok(track)
}

/// Change a lane's gain / mute / offset / name (session or take).
pub fn update(
    app: Option<&tauri::AppHandle>,
    state: &RecorderState,
    id: &str,
    patch: &TrackPatch,
) -> Result<BackingTrack, String> {
    let row = {
        let mut repo = lock(state)?;
        repo.update_track(id, patch).map_err(|e| e.to_string())?;
        repo.get_track(id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| format!("backing track {id} not found"))?
    };
    emit_changed(app, row.recording_id.as_deref());
    Ok(to_track(row, &state.audio_dir))
}

/// Remove a lane; its file goes once nothing else references it.
pub fn remove(app: Option<&tauri::AppHandle>, state: &RecorderState, id: &str) -> Result<BackingTrack, String> {
    let row = get(state, id)?;
    {
        let mut repo = lock(state)?;
        if let Some(file) = repo.delete_track(id).map_err(|e| e.to_string())? {
            gc_backing_file(&repo, &state.audio_dir, &file);
        }
    }
    emit_changed(app, row.recording_id.as_deref());
    Ok(to_track(row, &state.audio_dir))
}

/// Peaks of a backing file (cached per file, shared by every lane using it).
/// `start_ms` is 0 — the lane places it by its own offset.
pub async fn waveform(state: &RecorderState, id: &str) -> Result<super::tracks::Waveform, String> {
    let row = get(state, id)?;
    let dir = state.audio_dir.clone();
    let media = dir.join(&row.file_name);
    let key = media
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .ok_or("bad backing file name")?;
    tauri::async_runtime::spawn_blocking(move || {
        let (peaks, duration_ms) = super::tracks::waveform(&dir, &key, "backing", &media, false)?;
        Ok(super::tracks::Waveform { peaks, start_ms: 0, duration_ms })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Render take `id` with its unmuted backing lanes mixed in as a NEW take
/// (`<name> (mix)`); the original and its lanes stay as they are.
pub async fn export_mix(state: &RecorderState, id: &str) -> Result<Recording, String> {
    use super::edit::{self, MixInput};
    let src = rc::load_row(state, id)?;
    let tracks: Vec<TrackRow> = lock(state)?
        .list_tracks(Some(id))
        .map_err(|e| e.to_string())?
        .into_iter()
        .filter(|t| !t.muted && t.gain > 0.0)
        .collect();
    if tracks.is_empty() {
        return Err("this take has no audible backing tracks to mix in".into());
    }
    let backing: Vec<(PathBuf, MixInput)> = tracks
        .iter()
        .map(|t| (state.audio_dir.join(&t.file_name), MixInput { offset_ms: t.offset_ms, gain: t.gain }))
        .collect();
    if let Some((p, _)) = backing.iter().find(|(p, _)| !p.exists()) {
        return Err(format!("backing file {} is missing", p.display()));
    }
    let new_id = rc::new_take_id();
    let file_name = format!("{new_id}.{}", src.ext);
    let input = state.audio_dir.join(&src.file_name);
    let out = state.audio_dir.join(&file_name);
    let (out2, has_video) = (out.clone(), src.has_video);
    let duration = tauri::async_runtime::spawn_blocking(move || {
        edit::mix_to_new(&input, &backing, &out2, has_video)?;
        if has_video {
            let _ = edit::make_thumbnail(&out2);
        }
        Ok::<_, String>(edit::probe_duration_ms(&out2))
    })
    .await
    .map_err(|e| e.to_string())??;
    let row = RecordingRow {
        id: new_id,
        name: format!("{} (mix)", src.name),
        file_name,
        ext: src.ext.clone(),
        duration_ms: duration.unwrap_or(src.duration_ms).max(0),
        size_bytes: std::fs::metadata(&out).map(|m| m.len() as i64).unwrap_or(0),
        device: src.device.clone(),
        favorite: false,
        created_at: rc::now_ms(),
        has_video: src.has_video,
        camera: src.camera.clone(),
        // The picture is stream-copied; its sync is unchanged.
        av_offset_ms: src.av_offset_ms,
        ref_file_name: None,
        ref_offset_ms: 0,
    };
    let inserted = lock(state).and_then(|mut r| r.insert(&row).map_err(|e| e.to_string()));
    if let Err(e) = inserted {
        let _ = std::fs::remove_file(&out);
        let _ = std::fs::remove_file(edit::thumb_path(&out));
        return Err(e);
    }
    Ok(rc::recording_of(state, row))
}

// -------------------- Tauri commands --------------------

/// JS: `invoke('recorder_tracks', { recordingId })` — `null` = session.
#[tauri::command]
pub fn recorder_tracks(
    state: State<'_, RecorderState>,
    recording_id: Option<String>,
) -> Result<Vec<BackingTrack>, String> {
    list(&state, recording_id.as_deref())
}

#[tauri::command]
pub async fn recorder_track_import(
    app: tauri::AppHandle,
    state: State<'_, RecorderState>,
    path: String,
    name: Option<String>,
    recording_id: Option<String>,
) -> Result<BackingTrack, String> {
    import_file(Some(&app), &state, Path::new(path.trim()), name.as_deref(), recording_id).await
}

/// Raw WAV body; `x-track-kind`, `x-track-duration-ms` and, for a Drums
/// groove, `x-track-bars` / `x-track-bpm` (the lane is named from them) ride
/// in headers — all ASCII, so nothing needs decoding.
#[tauri::command]
pub fn recorder_track_add_wav(
    app: tauri::AppHandle,
    state: State<'_, RecorderState>,
    request: tauri::ipc::Request<'_>,
) -> Result<BackingTrack, String> {
    let header = |k: &str| request.headers().get(k).and_then(|v| v.to_str().ok()).map(str::to_string);
    let num = |k: &str| header(k).and_then(|v| v.trim().parse::<f64>().ok()).filter(|v| v.is_finite());
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("expected a raw byte body".into());
    };
    let kind = header("x-track-kind").unwrap_or_else(|| KIND_FILE.into());
    let name = (kind == KIND_DRUMS).then(|| drums_track_name(num("x-track-bars"), num("x-track-bpm")));
    let duration = num("x-track-duration-ms").map_or(0, |d| d.round() as i64);
    add_wav(Some(&app), &state, bytes, &kind, name.as_deref(), duration)
}

/// "Drums · 8 bars · 120 BPM" (parts omitted when unknown).
pub fn drums_track_name(bars: Option<f64>, bpm: Option<f64>) -> String {
    let mut name = String::from("Drums");
    if let Some(b) = bars.filter(|b| *b >= 1.0) {
        let b = b.round() as i64;
        name.push_str(&format!(" · {b} bar{}", if b == 1 { "" } else { "s" }));
    }
    if let Some(t) = bpm.filter(|t| *t > 0.0) {
        name.push_str(&format!(" · {} BPM", t.round() as i64));
    }
    name
}

/// Patch fields of a backing lane.
#[derive(Debug, Clone, Default, serde::Deserialize)]
pub struct TrackPatchArgs {
    pub name: Option<String>,
    pub offset_ms: Option<i64>,
    pub gain: Option<f64>,
    pub muted: Option<bool>,
}

#[tauri::command]
pub fn recorder_track_update(
    app: tauri::AppHandle,
    state: State<'_, RecorderState>,
    id: String,
    patch: TrackPatchArgs,
) -> Result<BackingTrack, String> {
    let name = patch.name.map(|n| track_name(Some(&n), Path::new("Backing")));
    let patch = TrackPatch { name, offset_ms: patch.offset_ms, gain: patch.gain, muted: patch.muted };
    update(Some(&app), &state, &id, &patch)
}

#[tauri::command]
pub fn recorder_track_remove(
    app: tauri::AppHandle,
    state: State<'_, RecorderState>,
    id: String,
) -> Result<(), String> {
    remove(Some(&app), &state, &id).map(|_| ())
}

#[tauri::command]
pub async fn recorder_track_waveform(
    state: State<'_, RecorderState>,
    id: String,
) -> Result<super::tracks::Waveform, String> {
    waveform(&state, &id).await
}

#[tauri::command]
pub async fn recorder_export_mix(state: State<'_, RecorderState>, id: String) -> Result<Recording, String> {
    export_mix(&state, &id).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    #[test]
    fn import_ext_accepts_audio_only() {
        assert_eq!(import_ext(Path::new("/a/Song.MP3")).unwrap(), "mp3");
        assert_eq!(import_ext(Path::new("/a/b.aiff")).unwrap(), "aiff");
        assert!(import_ext(Path::new("/a/b.mp4")).is_err());
        assert!(import_ext(Path::new("/a/noext")).is_err());
    }

    #[test]
    fn track_names_are_single_line_and_bounded() {
        assert_eq!(track_name(None, Path::new("/x/My Backing.wav")), "My Backing");
        assert_eq!(track_name(Some("  Verse\n  loop "), Path::new("/x/a.wav")), "Verse loop");
        assert_eq!(track_name(Some("   "), Path::new("/x/a.wav")), "a");
        assert_eq!(track_name(Some(&"y".repeat(200)), Path::new("/x/a.wav")).chars().count(), 80);
    }

    #[test]
    fn wav_sniffing() {
        let mut ok = b"RIFF\0\0\0\0WAVE".to_vec();
        ok.resize(64, 0);
        assert!(is_wav(&ok));
        assert!(!is_wav(b"RIFF\0\0\0\0WAVE"));
        let mut bad = ok.clone();
        bad[8] = b'X';
        assert!(!is_wav(&bad));
    }

    #[test]
    fn drums_lanes_are_named_from_bars_and_tempo() {
        assert_eq!(drums_track_name(Some(8.0), Some(119.6)), "Drums · 8 bars · 120 BPM");
        assert_eq!(drums_track_name(Some(1.0), None), "Drums · 1 bar");
        assert_eq!(drums_track_name(None, Some(f64::NAN).filter(|v| v.is_finite())), "Drums");
    }

    #[test]
    fn track_ids_are_distinct() {
        assert_ne!(new_track_id(), new_track_id());
    }

    #[test]
    fn gc_keeps_referenced_files_and_ignores_foreign_paths() {
        let dir = std::env::temp_dir().join(format!("stash-backing-gc-{}", new_track_id()));
        std::fs::create_dir_all(dir.join(BACKING_DIR)).unwrap();
        let mut repo = RecorderRepo::new(Connection::open_in_memory().unwrap()).unwrap();
        let used = format!("{BACKING_DIR}/a.wav");
        let free = format!("{BACKING_DIR}/b.wav");
        std::fs::write(dir.join(&used), b"x").unwrap();
        std::fs::write(dir.join(&free), b"x").unwrap();
        std::fs::write(dir.join("take.m4a"), b"x").unwrap();
        repo.insert_track(&TrackRow {
            id: "t".into(),
            recording_id: None,
            kind: KIND_FILE.into(),
            name: "A".into(),
            file_name: used.clone(),
            offset_ms: 0,
            gain: 1.0,
            muted: false,
            position: 0,
            duration_ms: 0,
        })
        .unwrap();
        gc_backing_file(&repo, &dir, &used);
        gc_backing_file(&repo, &dir, &free);
        gc_backing_file(&repo, &dir, "take.m4a");
        gc_backing_file(&repo, &dir, "backing/../take.m4a");
        assert!(dir.join(&used).exists());
        assert!(!dir.join(&free).exists());
        assert!(dir.join("take.m4a").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
