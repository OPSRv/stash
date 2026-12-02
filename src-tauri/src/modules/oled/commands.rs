//! Shared operations (used by Tauri commands and the agent surface) and
//! the Tauri command wrappers.

use std::sync::Arc;
use std::time::Instant;

use serde::Serialize;

use super::driver::{self, MANUAL_HOLD_SEC};
use super::screen::{clip, Screen, TEXT_MAX, TITLE_MAX};
use super::state::{active_manual, OledState};

/// Active manual message as shown in status.
#[derive(Debug, Clone, Serialize)]
pub struct ManualView {
    pub title: String,
    pub text: String,
    pub remaining_sec: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct OledStatus {
    pub enabled: bool,
    pub port: u16,
    pub listening: bool,
    pub bind_error: Option<String>,
    /// This Mac's LAN IPv4 — what the device should poll.
    pub lan_ip: Option<String>,
    pub device_online: bool,
    pub device_ip: Option<String>,
    pub device_fw: Option<String>,
    /// Epoch ms of the last poll.
    pub last_poll_ms: Option<i64>,
    pub last_poll_ago_sec: Option<u64>,
    pub manual: Option<ManualView>,
    /// Last frame served to the device.
    pub screen: Option<Screen>,
}

pub fn status(state: &OledState) -> OledStatus {
    let settings = state.settings.lock().unwrap().clone();
    let server = state.server_status.lock().unwrap().clone();
    let device = state.device.lock().unwrap().clone();
    let now = Instant::now();
    let manual = active_manual(&state.manual.lock().unwrap(), now).map(|m| ManualView {
        title: m.screen.title.clone(),
        text: m.screen.text.clone(),
        remaining_sec: m.until.saturating_duration_since(now).as_secs(),
    });
    OledStatus {
        enabled: settings.enabled,
        port: settings.port,
        listening: server.listening,
        bind_error: server.bind_error,
        lan_ip: driver::lan_ip().map(|ip| ip.to_string()),
        device_online: server.listening && device.is_online(now),
        device_ip: device.ip,
        device_fw: device.fw,
        last_poll_ms: device.last_poll_ms,
        last_poll_ago_sec: device
            .last_poll
            .map(|t| now.saturating_duration_since(t).as_secs()),
        manual,
        screen: device.screen,
    }
}

fn persist(state: &OledState) -> Result<(), String> {
    let s = state.settings.lock().unwrap().clone();
    s.save(&state.settings_path)
}

fn emit(app: &tauri::AppHandle, state: &OledState) -> OledStatus {
    let st = status(state);
    tauri::Emitter::emit(app, "oled:status", &st).ok();
    st
}

pub fn set_enabled(
    app: &tauri::AppHandle,
    state: &Arc<OledState>,
    enabled: bool,
) -> Result<OledStatus, String> {
    state.settings.lock().unwrap().enabled = enabled;
    persist(state)?;
    if enabled {
        driver::start(app, state);
    } else {
        driver::stop(state);
    }
    Ok(emit(app, state))
}

pub fn set_port(
    app: &tauri::AppHandle,
    state: &Arc<OledState>,
    port: u16,
) -> Result<OledStatus, String> {
    if port == 0 {
        return Err("port must be 1..65535".into());
    }
    let (changed, enabled) = {
        let mut s = state.settings.lock().unwrap();
        let changed = s.port != port;
        s.port = port;
        (changed, s.enabled)
    };
    if changed {
        persist(state)?;
        if enabled {
            driver::start(app, state);
        }
    }
    Ok(emit(app, state))
}

/// Show a manual message for `hold_sec` (default 15 s). Stash owns the
/// hold: the next polls get this instead of the live status.
pub fn send_text(
    app: &tauri::AppHandle,
    state: &Arc<OledState>,
    title: Option<&str>,
    text: &str,
    hold_sec: Option<u32>,
) -> Result<OledStatus, String> {
    let text = text.trim();
    if text.is_empty() {
        return Err("text is empty".into());
    }
    if !state.settings.lock().unwrap().enabled {
        return Err("the OLED display is off — enable it first".into());
    }
    let title = title.map(str::trim).filter(|t| !t.is_empty()).unwrap_or("MESSAGE");
    let screen = Screen {
        title: clip(title, TITLE_MAX),
        text: clip(text, TEXT_MAX),
        progress: None,
    };
    let hold = hold_sec.unwrap_or(MANUAL_HOLD_SEC).clamp(1, 3600);
    driver::set_manual(state, screen, hold);
    Ok(emit(app, state))
}

// ----- Tauri commands ------------------------------------------------------

type St<'a> = tauri::State<'a, Arc<OledState>>;

#[tauri::command]
pub fn oled_status(state: St<'_>) -> OledStatus {
    status(state.inner())
}

// `async`: (re)starting the server joins its thread and may retry the
// bind for up to ~1 s — keep that off the main thread.
#[tauri::command(async)]
pub fn oled_set_enabled(
    app: tauri::AppHandle,
    state: St<'_>,
    enabled: bool,
) -> Result<OledStatus, String> {
    set_enabled(&app, state.inner(), enabled)
}

#[tauri::command(async)]
pub fn oled_set_port(
    app: tauri::AppHandle,
    state: St<'_>,
    port: u16,
) -> Result<OledStatus, String> {
    set_port(&app, state.inner(), port)
}

#[tauri::command]
pub fn oled_send_text(
    app: tauri::AppHandle,
    state: St<'_>,
    text: String,
    title: Option<String>,
    hold_sec: Option<u32>,
) -> Result<OledStatus, String> {
    send_text(&app, state.inner(), title.as_deref(), &text, hold_sec)
}
