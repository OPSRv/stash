//! Practice journal — automatic practice tracking for the Studio tab.
//!
//! Capture is passive and lives entirely on the Rust side, so it keeps
//! working while the popup is hidden:
//! - `metronome:status` (the Metronome shell's transport broadcast, also
//!   read by the OLED display) drives [`tracker::Tracker`] → metronome
//!   sessions with BPM start / end / max and the active preset as the
//!   exercise.
//! - `recorder:saved` (emitted by `recorder_finish`) logs one take.
//!
//! Every write emits `practice:changed` so an open journal refreshes.

pub mod agent;
pub mod commands;
pub mod digest;
pub mod repo;
pub mod stats;
pub mod tracker;

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Deserialize;
use tauri::{AppHandle, Emitter, Listener, Manager};

use repo::{PracticeRepo, Session};
use tracker::{Persist, Tracker};

pub const CHANGED_EVENT: &str = "practice:changed";
const CHECKPOINT_EVERY: Duration = Duration::from_secs(60);

pub struct PracticeState {
    pub repo: Mutex<PracticeRepo>,
    pub tracker: Mutex<Tracker>,
    /// `metronome.json` — read on play to find the active preset.
    metronome_file: PathBuf,
}

impl PracticeState {
    pub fn new(repo: PracticeRepo, metronome_file: PathBuf) -> Self {
        Self { repo: Mutex::new(repo), tracker: Mutex::new(Tracker::default()), metronome_file }
    }
}

pub fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Current local UTC offset in seconds.
pub fn local_offset() -> i64 {
    crate::modules::telegram::inbox::local_offset_seconds_public()
}

pub fn notify_changed(app: &AppHandle) {
    let _ = app.emit(CHANGED_EVENT, ());
}

/// Payload of `metronome:status` (extra fields ignored).
#[derive(Deserialize)]
struct MetronomeStatus {
    playing: bool,
    bpm: u32,
}

/// Payload of `recorder:saved`.
#[derive(Deserialize)]
struct RecorderSaved {
    duration_ms: i64,
}

fn apply(state: &PracticeState, tracker: &mut Tracker, p: Persist, offset: i64) {
    let Ok(mut repo) = state.repo.lock() else { return };
    match p {
        Persist::Insert { run, duration_sec } => {
            let row = Session {
                id: 0,
                kind: "metronome".into(),
                started_at: run.started_at,
                duration_sec,
                tz_offset_sec: offset,
                exercise: run.exercise,
                bpm_start: Some(run.bpm_start),
                bpm_end: Some(run.bpm_end),
                bpm_max: Some(run.bpm_max),
                meter: Some(run.meter),
                takes: 0,
                note: None,
            };
            match repo.insert(&row) {
                Ok(id) => tracker.set_session_id(id),
                Err(e) => tracing::warn!("practice: insert failed: {e}"),
            }
        }
        Persist::Update { id, duration_sec, bpm_end, bpm_max } => {
            if let Err(e) = repo.update_run(id, duration_sec, bpm_end, bpm_max) {
                tracing::warn!("practice: update failed: {e}");
            }
        }
    }
}

fn read_metronome_state(path: &PathBuf) -> serde_json::Value {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or(serde_json::Value::Null)
}

fn on_metronome_status(app: &AppHandle, state: &PracticeState, status: MetronomeStatus) {
    let now = now_secs();
    let Ok(mut tracker) = state.tracker.lock() else { return };
    if status.playing {
        let hint = tracker.live_exercise(now).map(str::to_string);
        let (exercise, meter) = if tracker.is_playing() {
            // Mid-run re-broadcast: only the tempo moves.
            (hint.clone().unwrap_or_default(), String::new())
        } else {
            tracker::resolve_exercise(&read_metronome_state(&state.metronome_file), hint.as_deref())
        };
        tracker.on_play(now, status.bpm, exercise, meter);
    } else if let Some(p) = tracker.on_stop(now) {
        apply(state, &mut tracker, p, local_offset());
        drop(tracker);
        notify_changed(app);
    }
}

fn on_recorder_saved(app: &AppHandle, state: &PracticeState, saved: RecorderSaved) {
    let now = now_secs();
    let dur = (saved.duration_ms.max(0) + 500) / 1000;
    let exercise = state
        .tracker
        .lock()
        .ok()
        .and_then(|t| t.live_exercise(now).map(str::to_string))
        .unwrap_or_default();
    let row = Session {
        id: 0,
        kind: "recorder".into(),
        started_at: now - dur,
        duration_sec: dur,
        tz_offset_sec: local_offset(),
        exercise,
        bpm_start: None,
        bpm_end: None,
        bpm_max: None,
        meter: None,
        takes: 1,
        note: None,
    };
    let ok = state.repo.lock().map(|mut r| r.insert(&row).is_ok()).unwrap_or(false);
    if ok {
        notify_changed(app);
    }
}

/// Setup hook: subscribe to the transport / take broadcasts and start the
/// checkpoint ticker.
pub fn init(app: &AppHandle, state: &Arc<PracticeState>) {
    let (st, handle) = (Arc::clone(state), app.clone());
    app.listen("metronome:status", move |e| {
        if let Ok(s) = serde_json::from_str::<MetronomeStatus>(e.payload()) {
            on_metronome_status(&handle, &st, s);
        }
    });
    let (st, handle) = (Arc::clone(state), app.clone());
    app.listen("recorder:saved", move |e| {
        if let Ok(s) = serde_json::from_str::<RecorderSaved>(e.payload()) {
            on_recorder_saved(&handle, &st, s);
        }
    });
    let (st, handle) = (Arc::clone(state), app.clone());
    std::thread::Builder::new()
        .name("practice-checkpoint".into())
        .spawn(move || loop {
            std::thread::sleep(CHECKPOINT_EVERY);
            let Ok(mut tracker) = st.tracker.lock() else { continue };
            if let Some(p) = tracker.checkpoint(now_secs()) {
                apply(&st, &mut tracker, p, local_offset());
                drop(tracker);
                notify_changed(&handle);
            }
        })
        .ok();
}

/// Convenience for callers that only hold an `AppHandle`.
pub fn state(app: &AppHandle) -> Option<Arc<PracticeState>> {
    app.try_state::<Arc<PracticeState>>().map(|s| Arc::clone(s.inner()))
}
