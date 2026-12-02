//! Shared operations (used by Tauri commands and the agent surface) and
//! the Tauri command wrappers.

use std::sync::Arc;

use serde::Serialize;

use super::driver::{self, MANUAL_HOLD_SEC};
use super::screen::{clip, Screen, TEXT_MAX, TITLE_MAX};
use super::state::{DeviceInfo, OledState};

#[derive(Debug, Clone, Serialize)]
pub struct OledStatus {
    pub enabled: bool,
    pub host: String,
    pub connected: bool,
    pub last_error: Option<String>,
    pub last_ok_ms: Option<i64>,
    pub device: Option<DeviceInfo>,
    /// Last frame the device accepted.
    pub screen: Option<Screen>,
}

pub fn status(state: &OledState) -> OledStatus {
    let settings = state.settings.lock().unwrap().clone();
    let link = state.link.lock().unwrap().clone();
    OledStatus {
        enabled: settings.enabled,
        host: settings.host,
        connected: link.connected,
        last_error: link.last_error,
        last_ok_ms: link.last_ok_ms,
        device: link.device,
        screen: link.screen,
    }
}

fn persist(state: &OledState) -> Result<(), String> {
    let s = state.settings.lock().unwrap().clone();
    s.save(&state.settings_path)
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
    let st = status(state);
    tauri::Emitter::emit(app, "oled:status", &st).ok();
    Ok(st)
}

pub fn set_host(
    app: &tauri::AppHandle,
    state: &Arc<OledState>,
    host: &str,
) -> Result<OledStatus, String> {
    driver::base_url(host)?; // validate only
    let host = host.trim().trim_end_matches('/').to_string();
    {
        state.settings.lock().unwrap().host = host;
        let mut link = state.link.lock().unwrap();
        link.connected = false;
        link.last_error = None;
        link.device = None;
    }
    persist(state)?;
    let st = status(state);
    tauri::Emitter::emit(app, "oled:status", &st).ok();
    Ok(st)
}

/// Push a manual message with a hold, regardless of `enabled` (so the
/// Settings "Send test" button works before turning the loop on).
pub async fn send_text(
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
    let screen = Screen {
        title: clip(title.map(str::trim).unwrap_or("MESSAGE"), TITLE_MAX),
        text: clip(text, TEXT_MAX),
        progress: None,
    };
    let hold = hold_sec.unwrap_or(MANUAL_HOLD_SEC).clamp(1, 3600);
    let host = state.settings.lock().unwrap().host.clone();
    match driver::post_display(&state.client, &host, &screen, Some(hold)).await {
        Ok(()) => {
            driver::mark_ok(app, state, &host, screen);
            Ok(status(state))
        }
        Err(e) => {
            driver::mark_err(app, state, &host, e.clone());
            Err(format!("{host}: {e}"))
        }
    }
}

/// Fetch `/api/info` now (Settings refresh / agent status).
pub async fn refresh_info(state: &Arc<OledState>) -> Result<OledStatus, String> {
    let host = state.settings.lock().unwrap().host.clone();
    let info = driver::fetch_info(&state.client, &host)
        .await
        .map_err(|e| format!("{host}: {e}"))?;
    state.link.lock().unwrap().device = Some(info);
    Ok(status(state))
}

// ----- Tauri commands ------------------------------------------------------

type St<'a> = tauri::State<'a, Arc<OledState>>;

#[tauri::command]
pub fn oled_status(state: St<'_>) -> OledStatus {
    status(state.inner())
}

#[tauri::command]
pub fn oled_set_enabled(
    app: tauri::AppHandle,
    state: St<'_>,
    enabled: bool,
) -> Result<OledStatus, String> {
    set_enabled(&app, state.inner(), enabled)
}

#[tauri::command]
pub fn oled_set_host(
    app: tauri::AppHandle,
    state: St<'_>,
    host: String,
) -> Result<OledStatus, String> {
    set_host(&app, state.inner(), &host)
}

#[tauri::command]
pub async fn oled_send_text(
    app: tauri::AppHandle,
    state: St<'_>,
    text: String,
    title: Option<String>,
    hold_sec: Option<u32>,
) -> Result<OledStatus, String> {
    send_text(&app, state.inner(), title.as_deref(), &text, hold_sec).await
}

#[tauri::command]
pub async fn oled_refresh_info(state: St<'_>) -> Result<OledStatus, String> {
    refresh_info(state.inner()).await
}
