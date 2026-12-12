//! Storage glue + Tauri commands for the take timeline. The model and every
//! rule live in the pure `timeline.rs`; this file reads the media pool,
//! persists documents (with a revision for optimistic concurrency), mirrors
//! backing-lane fields into `recording_tracks` and broadcasts
//! `recorder:timeline` so an open editor follows edits made elsewhere (the
//! assistant, the old lane surfaces).

use std::path::Path;

use serde::Serialize;
use tauri::{Emitter, State};

use super::backing::BackingTrack;
use super::commands::{self as rc, RecorderState};
use super::repo::{RecorderRepo, RecordingRow, TrackPatch};
use super::timeline::{self as tl, Op, TakeSpec, Timeline};
use super::timeline_clips::Bounds;

/// Broadcast whenever a take's document changes; payload: [`TimelineView`].
pub const EVENT: &str = "recorder:timeline";

/// Prefix of the error a write based on an outdated revision gets — the UI
/// refetches and retries on it.
pub const STALE: &str = "stale timeline";

/// One entry of the take's media pool, resolved for playback.
#[derive(Debug, Clone, Serialize)]
pub struct MediaItem {
    pub kind: tl::SourceKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub name: String,
    /// Absolute path (feed to `media_stream_url`).
    pub file_path: String,
    pub duration_ms: Option<i64>,
    pub has_video: bool,
    pub has_audio: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct TimelineView {
    pub recording_id: String,
    pub doc: Timeline,
    /// 0 = no stored document yet (the default is shown).
    pub rev: i64,
    pub stored: bool,
    pub media: Vec<MediaItem>,
}

/// Facts about the take's files only ffprobe knows.
#[derive(Debug, Clone, Copy, Default)]
pub struct Probed {
    /// Where the first video frame sits on the container clock (the
    /// reference's `ref_offset_ms` counts from it).
    pub video_start_ms: f64,
    pub ref_len_ms: Option<i64>,
}

/// Blocking: probe what the default placement of the reference needs.
pub fn probe(audio_dir: &Path, row: &RecordingRow) -> Probed {
    let Some(reference) = &row.ref_file_name else {
        return Probed::default();
    };
    let take = audio_dir.join(&row.file_name);
    Probed {
        video_start_ms: super::tracks::probe_video(&take).unwrap_or_default().start_ms,
        ref_len_ms: super::edit::probe_duration_ms(&audio_dir.join(reference)),
    }
}

/// Where the reference's t = 0 sits on the take's timeline — the same rule
/// the reference waveform lane uses.
pub fn ref_at_ms(video_start_ms: f64, ref_offset_ms: i64) -> i64 {
    (video_start_ms + ref_offset_ms as f64).round() as i64
}

/// The take's media pool as the pure model sees it. Without `probed` the
/// reference sits at its bare offset (only used to re-add a reference track
/// a stored document lost — never the case in Phase 1).
pub fn spec_from(repo: &RecorderRepo, row: &RecordingRow, probed: Option<&Probed>) -> TakeSpec {
    let reference = row.ref_file_name.as_ref().map(|_| tl::RefSpec {
        at_ms: ref_at_ms(probed.map_or(0.0, |p| p.video_start_ms), row.ref_offset_ms),
        len_ms: probed.and_then(|p| p.ref_len_ms),
        camera: row.has_video,
    });
    let backing = repo
        .list_tracks(Some(&row.id))
        .unwrap_or_default()
        .into_iter()
        .map(|t| tl::BackingSpec {
            id: t.id,
            name: t.name,
            offset_ms: t.offset_ms,
            gain: t.gain,
            muted: t.muted,
            duration_ms: t.duration_ms,
        })
        .collect();
    let media = repo
        .list_media(&row.id)
        .unwrap_or_default()
        .into_iter()
        .map(|m| tl::MediaSpec { id: m.id, duration_ms: m.duration_ms, has_video: m.has_video, has_audio: m.has_audio })
        .collect();
    TakeSpec { has_video: row.has_video, duration_ms: row.duration_ms, reference, backing, media }
}

/// The stored document (normalized + reconciled with the pool) and its rev,
/// or `None` when the take has none.
fn stored(repo: &RecorderRepo, id: &str, spec: &TakeSpec) -> Option<(Timeline, i64)> {
    let (rev, json) = repo.get_timeline(id).ok()??;
    let doc = match serde_json::from_str::<Timeline>(&json) {
        Ok(doc) => {
            let mut doc = tl::normalize(doc);
            tl::reconcile(&mut doc, spec);
            tl::normalize(doc)
        }
        Err(e) => {
            // Keep the rev so the next write replaces the broken row.
            tracing::warn!("recorder: unreadable timeline of {id}: {e}");
            tl::default_for(spec)
        }
    };
    Some((doc, rev))
}

/// Current document: stored, else the default.
fn read(repo: &RecorderRepo, row: &RecordingRow, probed: Option<&Probed>) -> (Timeline, i64, bool) {
    let spec = spec_from(repo, row, probed);
    match stored(repo, &row.id, &spec) {
        Some((doc, rev)) => (doc, rev, true),
        None => (tl::default_for(&spec), 0, false),
    }
}

/// Persist `doc` as revision `rev` and mirror its lane fields into the
/// take's `recording_tracks` rows (gain clamped to their 0..1).
fn write(repo: &mut RecorderRepo, id: &str, doc: &Timeline, rev: i64) -> Result<(), String> {
    let json = serde_json::to_string(doc).map_err(|e| e.to_string())?;
    repo.put_timeline(id, rev, &json, rc::now_ms()).map_err(|e| e.to_string())?;
    let lanes = repo.list_tracks(Some(id)).map_err(|e| e.to_string())?;
    for m in tl::mirror_into_rows(doc) {
        let Some(row) = lanes.iter().find(|l| l.id == m.lane_id) else { continue };
        let patch = TrackPatch {
            name: (row.name != m.name).then(|| m.name.clone()),
            offset_ms: (row.offset_ms != m.offset_ms).then_some(m.offset_ms),
            gain: ((row.gain - m.gain).abs() > 1e-9).then_some(m.gain),
            muted: (row.muted != m.muted).then_some(m.muted),
        };
        if patch != TrackPatch::default() {
            repo.update_track(&m.lane_id, &patch).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

fn media_of(repo: &RecorderRepo, row: &RecordingRow, audio_dir: &Path, probed: Option<&Probed>) -> Vec<MediaItem> {
    let mut out = vec![MediaItem {
        kind: tl::SourceKind::Take,
        id: None,
        name: row.name.clone(),
        file_path: audio_dir.join(&row.file_name).display().to_string(),
        duration_ms: (row.duration_ms > 0).then_some(row.duration_ms),
        has_video: row.has_video,
        has_audio: true,
    }];
    if let Some(r) = &row.ref_file_name {
        out.push(MediaItem {
            kind: tl::SourceKind::Reference,
            id: None,
            name: if row.has_video { "Camera mic" } else { "Reference mic" }.into(),
            file_path: audio_dir.join(r).display().to_string(),
            duration_ms: probed.and_then(|p| p.ref_len_ms),
            has_video: false,
            has_audio: true,
        });
    }
    for t in repo.list_tracks(Some(&row.id)).unwrap_or_default() {
        out.push(MediaItem {
            kind: tl::SourceKind::Backing,
            id: Some(t.id),
            name: t.name,
            file_path: audio_dir.join(&t.file_name).display().to_string(),
            duration_ms: (t.duration_ms > 0).then_some(t.duration_ms),
            has_video: false,
            has_audio: true,
        });
    }
    for m in repo.list_media(&row.id).unwrap_or_default() {
        out.push(MediaItem {
            kind: tl::SourceKind::Media,
            id: Some(m.id),
            name: m.name,
            file_path: audio_dir.join(&m.file_name).display().to_string(),
            duration_ms: (m.duration_ms > 0).then_some(m.duration_ms),
            has_video: m.has_video,
            has_audio: m.has_audio,
        });
    }
    out
}

fn view(repo: &RecorderRepo, row: &RecordingRow, audio_dir: &Path, probed: Option<&Probed>) -> TimelineView {
    let (doc, rev, stored) = read(repo, row, probed);
    TimelineView { recording_id: row.id.clone(), doc, rev, stored, media: media_of(repo, row, audio_dir, probed) }
}

fn emit(app: Option<&tauri::AppHandle>, v: &TimelineView) {
    if let Some(app) = app {
        let _ = app.emit(EVENT, v);
        super::track_fx::on_timeline_changed(app, &v.recording_id);
    }
}

/// The take's STORED document (normalized + reconciled with the pool, no
/// probing), or `None` while it has none — only a stored document can hold
/// insert chains. The caller holds the repo.
pub fn stored_doc(repo: &RecorderRepo, row: &RecordingRow) -> Option<Timeline> {
    stored(repo, &row.id, &spec_from(repo, row, None)).map(|(doc, _)| doc)
}

fn lock(state: &RecorderState) -> Result<std::sync::MutexGuard<'_, RecorderRepo>, String> {
    state.repo.lock().map_err(|e| e.to_string())
}

/// Load the take row and probe its files (off the async runtime).
async fn probed_row(state: &RecorderState, id: &str) -> Result<(RecordingRow, Probed), String> {
    let row = rc::load_row(state, id)?;
    let (dir, r) = (state.audio_dir.clone(), row.clone());
    let probed = tauri::async_runtime::spawn_blocking(move || probe(&dir, &r))
        .await
        .map_err(|e| e.to_string())?;
    Ok((row, probed))
}

pub async fn get(state: &RecorderState, id: &str) -> Result<TimelineView, String> {
    let (row, probed) = probed_row(state, id).await?;
    let repo = lock(state)?;
    Ok(view(&repo, &row, &state.audio_dir, Some(&probed)))
}

fn check_rev(rev: i64, base_rev: Option<i64>) -> Result<(), String> {
    match base_rev {
        Some(b) if b != rev => Err(format!("{STALE}: it is at revision {rev}, this edit was based on {b} — reload")),
        _ => Ok(()),
    }
}

/// Read → transform → write as the next revision, all under one lock.
pub(super) async fn mutate(
    app: Option<&tauri::AppHandle>,
    state: &RecorderState,
    id: &str,
    base_rev: Option<i64>,
    f: impl FnOnce(&Timeline, &TakeSpec) -> Result<Timeline, String>,
) -> Result<TimelineView, String> {
    let (row, probed) = probed_row(state, id).await?;
    let v = {
        let mut repo = lock(state)?;
        let (doc, rev, _) = read(&repo, &row, Some(&probed));
        check_rev(rev, base_rev)?;
        let spec = spec_from(&repo, &row, Some(&probed));
        let next = tl::normalize(f(&doc, &spec)?);
        write(&mut repo, id, &next, rev + 1)?;
        view(&repo, &row, &state.audio_dir, Some(&probed))
    };
    emit(app, &v);
    Ok(v)
}

/// Apply ops (UI / assistant). `base_rev` = the revision the edit was made
/// on; `None` (assistant) applies to whatever is current.
pub async fn apply(
    app: Option<&tauri::AppHandle>,
    state: &RecorderState,
    id: &str,
    ops: &[Op],
    base_rev: Option<i64>,
) -> Result<TimelineView, String> {
    mutate(app, state, id, base_rev, |doc, spec| tl::apply_in(doc, ops, &Bounds::from_spec(spec))).await
}

/// Replace the whole document (undo / redo).
pub async fn put(
    app: Option<&tauri::AppHandle>,
    state: &RecorderState,
    id: &str,
    doc: Timeline,
    base_rev: Option<i64>,
) -> Result<TimelineView, String> {
    let (row, probed) = probed_row(state, id).await?;
    let v = {
        let mut repo = lock(state)?;
        let (_, rev, _) = read(&repo, &row, Some(&probed));
        check_rev(rev, base_rev)?;
        let mut next = tl::normalize(doc);
        tl::reconcile(&mut next, &spec_from(&repo, &row, Some(&probed)));
        write(&mut repo, id, &tl::normalize(next), rev + 1)?;
        view(&repo, &row, &state.audio_dir, Some(&probed))
    };
    emit(app, &v);
    Ok(v)
}

/// Drop the stored document: the take opens with the default again. Backing
/// lanes keep the level / mute / position last mirrored into their rows.
pub async fn reset(app: Option<&tauri::AppHandle>, state: &RecorderState, id: &str) -> Result<TimelineView, String> {
    let (row, probed) = probed_row(state, id).await?;
    let v = {
        let mut repo = lock(state)?;
        repo.delete_timeline(id).map_err(|e| e.to_string())?;
        view(&repo, &row, &state.audio_dir, Some(&probed))
    };
    emit(app, &v);
    Ok(v)
}

/// Route a backing-lane edit into the take's document when it has one (the
/// caller holds the repo). Returns `false` when there is no document — the
/// lane row alone is the truth then.
pub fn apply_to_stored(repo: &mut RecorderRepo, row: &RecordingRow, ops: &[Op]) -> Result<bool, String> {
    let spec = spec_from(repo, row, None);
    let Some((doc, rev)) = stored(repo, &row.id, &spec) else {
        return Ok(false);
    };
    let next = tl::apply_in(&doc, ops, &Bounds::from_spec(&spec))?;
    write(repo, &row.id, &next, rev + 1)?;
    Ok(true)
}

/// Rebase the stored document after a destructive file edit (no-op without
/// one). The caller holds the repo; `f` adjusts the document in place.
pub fn rebase_stored(repo: &mut RecorderRepo, row: &RecordingRow, f: impl FnOnce(&mut Timeline)) -> Result<(), String> {
    let spec = spec_from(repo, row, None);
    let Some((mut doc, rev)) = stored(repo, &row.id, &spec) else {
        return Ok(());
    };
    f(&mut doc);
    write(repo, &row.id, &tl::normalize(doc), rev + 1)
}

/// Why the destructive file Trim can't run on take `row` right now: its
/// stored timeline no longer matches the file's clock
/// ([`tl::layout_edited`]). `None` = trim away. The caller holds the repo.
pub fn trim_blocker(repo: &RecorderRepo, row: &RecordingRow) -> Option<String> {
    let spec = spec_from(repo, row, None);
    let (doc, _) = stored(repo, &row.id, &spec)?;
    tl::layout_edited(&doc, &spec).then(|| {
        "the take's timeline was edited (its clips split, moved or deleted, or tracks / media added) — \
         Trim cuts the file in the take's own time; render the edit as a new take instead, or reset \
         the timeline first"
            .to_string()
    })
}

/// Tell an open editor that take `id`'s document may have changed (after a
/// file edit or a lane edit). Reads without probing: an open editor keeps
/// its own media durations.
pub fn notify(app: Option<&tauri::AppHandle>, state: &RecorderState, id: &str) {
    let Some(app) = app else { return };
    let Ok(row) = rc::load_row(state, id) else { return };
    let Ok(repo) = state.repo.lock() else { return };
    let probed = Probed { video_start_ms: 0.0, ref_len_ms: None };
    // Without a stored document the default needs a probe for the reference
    // position — the editor refetches on this payload instead.
    let (doc, rev, stored) = read(&repo, &row, Some(&probed));
    let v = TimelineView {
        recording_id: row.id.clone(),
        doc,
        rev,
        stored,
        media: media_of(&repo, &row, &state.audio_dir, None),
    };
    drop(repo);
    let _ = app.emit(EVENT, &v);
    super::track_fx::on_timeline_changed(app, id);
}

/// Overlay what the take's document says onto its lanes (exact gain above
/// 0 dB, mute, name, position). No document → untouched.
pub fn overlay_lanes(repo: &RecorderRepo, take_id: &str, lanes: &mut [BackingTrack]) {
    let Ok(Some((_, json))) = repo.get_timeline(take_id) else { return };
    let Ok(doc) = serde_json::from_str::<Timeline>(&json) else { return };
    for lane in lanes {
        if let Some(v) = tl::overlay_backing(&doc, &lane.id) {
            lane.gain = v.gain;
            lane.muted = v.muted;
            lane.name = v.name;
            lane.offset_ms = v.offset_ms;
        }
    }
}

// -------------------- Tauri commands --------------------

#[tauri::command]
pub async fn recorder_timeline_get(state: State<'_, RecorderState>, id: String) -> Result<TimelineView, String> {
    get(&state, &id).await
}

#[tauri::command]
pub async fn recorder_timeline_apply(
    app: tauri::AppHandle,
    state: State<'_, RecorderState>,
    id: String,
    ops: Vec<Op>,
    base_rev: Option<i64>,
) -> Result<TimelineView, String> {
    apply(Some(&app), &state, &id, &ops, base_rev).await
}

#[tauri::command]
pub async fn recorder_timeline_put(
    app: tauri::AppHandle,
    state: State<'_, RecorderState>,
    id: String,
    doc: Timeline,
    base_rev: Option<i64>,
) -> Result<TimelineView, String> {
    put(Some(&app), &state, &id, doc, base_rev).await
}

#[tauri::command]
pub async fn recorder_timeline_reset(
    app: tauri::AppHandle,
    state: State<'_, RecorderState>,
    id: String,
) -> Result<TimelineView, String> {
    reset(Some(&app), &state, &id).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    fn row() -> RecordingRow {
        RecordingRow {
            id: "rec-1".into(),
            name: "Take".into(),
            file_name: "rec-1.mp4".into(),
            ext: "mp4".into(),
            duration_ms: 10_000,
            size_bytes: 1,
            device: None,
            favorite: false,
            created_at: 1,
            has_video: true,
            camera: None,
            av_offset_ms: 0,
            ref_file_name: Some("rec-1.ref.m4a".into()),
            ref_offset_ms: 40,
        }
    }

    fn lane(id: &str, offset_ms: i64, gain: f64) -> super::super::repo::TrackRow {
        super::super::repo::TrackRow {
            id: id.into(),
            recording_id: Some("rec-1".into()),
            kind: "file".into(),
            name: format!("Lane {id}"),
            file_name: format!("backing/{id}.wav"),
            offset_ms,
            gain,
            muted: false,
            position: 0,
            duration_ms: 4_000,
        }
    }

    fn repo() -> RecorderRepo {
        let mut r = RecorderRepo::new(Connection::open_in_memory().unwrap()).unwrap();
        r.insert(&row()).unwrap();
        r.insert_track(&lane("bk1", 1_000, 0.5)).unwrap();
        r
    }

    #[test]
    fn default_until_first_write_then_stored_with_mirror() {
        let mut r = repo();
        let probed = Probed { video_start_ms: 20.0, ref_len_ms: Some(9_000) };
        let (doc, rev, stored) = read(&r, &row(), Some(&probed));
        assert_eq!((rev, stored), (0, false));
        let reference = &doc.tracks[2];
        assert_eq!(reference.clips[0].at_ms, 60, "first video frame + ref offset");
        assert!(r.get_timeline("rec-1").unwrap().is_none(), "reading never writes");

        assert!(!apply_to_stored(&mut r, &row(), &[]).unwrap(), "no document yet → lane row is the truth");

        let ops = vec![
            Op::SetTrack { track: "b:bk1".into(), gain_db: Some(6.0), pan: None, muted: Some(true), solo: None, name: None },
            Op::PlaceTrack { track: "b:bk1".into(), offset_ms: -200 },
        ];
        let next = tl::apply(&doc, &ops).unwrap();
        write(&mut r, "rec-1", &next, 1).unwrap();
        let lane = r.get_track("bk1").unwrap().unwrap();
        assert_eq!((lane.gain, lane.muted, lane.offset_ms), (1.0, true, -200), "mirrored, gain clamped");

        // Reads overlay the exact (> 0 dB) value.
        let mut lanes = vec![super::super::backing::to_track(lane, Path::new("/a"))];
        overlay_lanes(&r, "rec-1", &mut lanes);
        assert!((lanes[0].gain - 1.995262).abs() < 1e-5);

        // A lane edit from the old surfaces goes into the document.
        let lane_ops = tl::ops_for_lane_patch("bk1", Some(0.25), Some(false), None, None);
        assert!(apply_to_stored(&mut r, &row(), &lane_ops).unwrap());
        let (doc, rev, stored) = read(&r, &row(), Some(&probed));
        assert_eq!((rev, stored), (2, true));
        let v = tl::overlay_backing(&doc, "bk1").unwrap();
        assert!((v.gain - 0.25).abs() < 1e-9 && !v.muted);
        assert_eq!(r.get_track("bk1").unwrap().unwrap().gain, 0.25);
    }

    #[test]
    fn rebase_and_reconcile_on_read() {
        let mut r = repo();
        let (doc, _, _) = read(&r, &row(), None);
        write(&mut r, "rec-1", &doc, 1).unwrap();
        // A trim cut 300 ms: the rows shift (like `commands::trim` does) and
        // the stored document rebases the same way.
        r.shift_tracks("rec-1", -300).unwrap();
        rebase_stored(&mut r, &row(), |d| {
            tl::retrim_source(d, &tl::SourceRef::take(), 300, 10_000, 9_700);
            tl::rebase_source(d, &tl::SourceRef::backing("bk1"), -300);
        })
        .unwrap();
        let (doc, rev, _) = read(&r, &row(), None);
        assert_eq!(rev, 2);
        assert_eq!(tl::overlay_backing(&doc, "bk1").unwrap().offset_ms, 700);
        assert_eq!(r.get_track("bk1").unwrap().unwrap().offset_ms, 700, "rows and document agree");
        assert_eq!(doc.tracks[1].clips[0].src_out_ms, 9_700);
        // A lane added after the document was written shows up on read.
        r.insert_track(&lane("bk2", 0, 1.0)).unwrap();
        let (doc, _, _) = read(&r, &row(), None);
        assert!(doc.tracks.iter().any(|t| t.id == "b:bk2"));
        // Stale revisions are refused.
        assert!(check_rev(2, Some(1)).unwrap_err().starts_with(STALE));
        assert!(check_rev(2, Some(2)).is_ok() && check_rev(2, None).is_ok());
    }

    #[test]
    fn ref_position_matches_the_waveform_lane() {
        assert_eq!(ref_at_ms(0.0, -25), -25);
        assert_eq!(ref_at_ms(33.4, 100), 133);
    }
}
