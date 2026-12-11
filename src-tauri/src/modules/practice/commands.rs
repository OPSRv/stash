//! Tauri commands + the service functions the agent surface and the digest
//! share with them (one code path per action).

use std::sync::Arc;

use serde::Deserialize;
use tauri::{AppHandle, State};

use super::repo::Session;
use super::stats::{self, Dashboard, PeriodSummary, Range, DAY_SECS};
use super::{local_offset, notify_changed, now_secs, PracticeState};

const RECENT_LIMIT: u32 = 10;
pub const MANUAL_MAX_MIN: f64 = 12.0 * 60.0;

fn all_sessions(state: &PracticeState) -> Result<Vec<Session>, String> {
    state.repo.lock().map_err(|e| e.to_string())?.list_all().map_err(|e| e.to_string())
}

pub fn today() -> i64 {
    stats::local_day(now_secs(), local_offset())
}

pub fn dashboard(state: &PracticeState, range: Range) -> Result<Dashboard, String> {
    let all = all_sessions(state)?;
    let recent = state
        .repo
        .lock()
        .map_err(|e| e.to_string())?
        .recent(RECENT_LIMIT, None, None)
        .map_err(|e| e.to_string())?;
    Ok(stats::build_dashboard(&all, recent, now_secs(), local_offset(), range))
}

pub fn summary(state: &PracticeState, from: i64, to: i64) -> Result<PeriodSummary, String> {
    Ok(stats::period_summary(&all_sessions(state)?, from.min(to), from.max(to)))
}

/// Sessions newest first; `from` / `to` are inclusive local days.
pub fn list(state: &PracticeState, limit: u32, from: Option<i64>, to: Option<i64>) -> Result<Vec<Session>, String> {
    let offset = local_offset();
    let from_ts = from.map(|d| d * DAY_SECS - offset);
    let to_ts = to.map(|d| (d + 1) * DAY_SECS - offset);
    state
        .repo
        .lock()
        .map_err(|e| e.to_string())?
        .recent(limit.clamp(1, 500), from_ts, to_ts)
        .map_err(|e| e.to_string())
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct ManualEntry {
    pub minutes: f64,
    pub exercise: Option<String>,
    pub bpm: Option<u32>,
    /// Local day `YYYY-MM-DD`; today when absent.
    pub date: Option<String>,
    pub note: Option<String>,
}

/// Log practice done away from the metronome ("20 minutes of scales at
/// 120"). A past date is placed at local noon; today ends now.
pub fn log_manual(app: Option<&AppHandle>, state: &PracticeState, e: ManualEntry) -> Result<Session, String> {
    if !e.minutes.is_finite() || e.minutes <= 0.0 || e.minutes > MANUAL_MAX_MIN {
        return Err(format!("minutes must be between 1 and {MANUAL_MAX_MIN}"));
    }
    let offset = local_offset();
    let now = now_secs();
    let today = stats::local_day(now, offset);
    let day = match e.date.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(s) => stats::parse_date(s).ok_or_else(|| format!("invalid date '{s}', expected YYYY-MM-DD"))?,
        None => today,
    };
    if day > today {
        return Err("can't log practice in the future".into());
    }
    let dur = (e.minutes * 60.0).round() as i64;
    let started_at = if day == today {
        (now - dur).max(day * DAY_SECS - offset)
    } else {
        day * DAY_SECS - offset + 12 * 3600
    };
    let bpm = e.bpm.filter(|b| (20..=400).contains(b));
    let mut row = Session {
        id: 0,
        kind: "manual".into(),
        started_at,
        duration_sec: dur,
        tz_offset_sec: offset,
        exercise: e.exercise.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).unwrap_or_else(|| "Practice".into()),
        bpm_start: bpm,
        bpm_end: bpm,
        bpm_max: bpm,
        meter: None,
        takes: 0,
        note: e.note.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
    };
    row.id = state.repo.lock().map_err(|e| e.to_string())?.insert(&row).map_err(|e| e.to_string())?;
    if let Some(app) = app {
        notify_changed(app);
    }
    Ok(row)
}

pub fn delete(app: Option<&AppHandle>, state: &PracticeState, id: i64) -> Result<bool, String> {
    let ok = state.repo.lock().map_err(|e| e.to_string())?.delete(id).map_err(|e| e.to_string())?;
    if ok {
        if let Some(app) = app {
            notify_changed(app);
        }
    }
    Ok(ok)
}

pub fn clear(app: Option<&AppHandle>, state: &PracticeState) -> Result<usize, String> {
    let n = state.repo.lock().map_err(|e| e.to_string())?.clear().map_err(|e| e.to_string())?;
    if let Some(app) = app {
        notify_changed(app);
    }
    Ok(n)
}

// -------------------- Tauri commands --------------------

#[tauri::command]
pub fn practice_dashboard(state: State<'_, Arc<PracticeState>>, range: Option<String>) -> Result<Dashboard, String> {
    dashboard(&state, Range::parse(range.as_deref().unwrap_or("7d")))
}

#[tauri::command]
pub fn practice_log(app: AppHandle, state: State<'_, Arc<PracticeState>>, entry: ManualEntry) -> Result<Session, String> {
    log_manual(Some(&app), &state, entry)
}

#[tauri::command]
pub fn practice_delete_session(app: AppHandle, state: State<'_, Arc<PracticeState>>, id: i64) -> Result<bool, String> {
    delete(Some(&app), &state, id)
}

#[tauri::command]
pub fn practice_clear(app: AppHandle, state: State<'_, Arc<PracticeState>>) -> Result<usize, String> {
    clear(Some(&app), &state)
}
