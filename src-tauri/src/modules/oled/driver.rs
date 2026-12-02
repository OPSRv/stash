//! Push loop + HTTP client for the OLED device.
//!
//! While enabled, a tokio task ticks every second, composes a frame and
//! POSTs it when it changed or when `HEARTBEAT` elapsed (the device
//! falls back to its own "Stash offline" screen after 10 s of silence).
//! Failures back off to one attempt per `HEARTBEAT` and are logged only
//! on state transitions, so an unplugged device never spams the log.

use std::sync::Arc;
use std::time::{Duration, Instant};

use tauri::{Emitter, Listener, Manager};

use super::screen::{self, Screen};
use super::sources::{self, SysSampler};
use super::state::{DeviceInfo, DrumsLive, MetronomeLive, OledState};

pub const TICK: Duration = Duration::from_secs(1);
pub const HEARTBEAT: Duration = Duration::from_secs(3);
/// Hold for user-sent text (`/oled <text>`, Settings → Send test).
pub const MANUAL_HOLD_SEC: u32 = 15;

/// `host` → `http://host` base URL. Accepts a bare host/IP (optionally
/// with `:port`) or a full `http(s)://` URL; trailing slashes dropped.
pub fn base_url(host: &str) -> Result<String, String> {
    let h = host.trim().trim_end_matches('/');
    if h.is_empty() {
        return Err("host is empty".into());
    }
    if h.chars().any(char::is_whitespace) {
        return Err(format!("invalid host: `{h}`"));
    }
    if h.starts_with("http://") || h.starts_with("https://") {
        Ok(h.to_string())
    } else {
        Ok(format!("http://{h}"))
    }
}

/// Form fields for `POST /api/display`.
pub fn display_form(s: &Screen, hold_sec: Option<u32>) -> Vec<(&'static str, String)> {
    let mut form = vec![("title", s.title.clone()), ("text", s.text.clone())];
    if let Some(p) = s.progress {
        form.push(("progress", format!("{:.3}", p.clamp(0.0, 1.0))));
    }
    if let Some(h) = hold_sec {
        form.push(("hold", h.to_string()));
    }
    form
}

fn short_error(e: &reqwest::Error) -> String {
    if e.is_timeout() {
        "timed out".into()
    } else if e.is_connect() {
        "unreachable".into()
    } else if let Some(s) = e.status() {
        format!("HTTP {}", s.as_u16())
    } else {
        "request failed".into()
    }
}

pub async fn post_display(
    client: &reqwest::Client,
    host: &str,
    screen: &Screen,
    hold_sec: Option<u32>,
) -> Result<(), String> {
    let url = format!("{}/api/display", base_url(host)?);
    client
        .post(url)
        .form(&display_form(screen, hold_sec))
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map(|_| ())
        .map_err(|e| short_error(&e))
}

pub async fn fetch_info(client: &reqwest::Client, host: &str) -> Result<DeviceInfo, String> {
    let url = format!("{}/api/info", base_url(host)?);
    let resp = client
        .get(url)
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|e| short_error(&e))?;
    // reqwest is built without the `json` feature.
    let body = resp.bytes().await.map_err(|e| short_error(&e))?;
    serde_json::from_slice::<DeviceInfo>(&body).map_err(|_| "bad /api/info response".to_string())
}

fn emit_status(app: &tauri::AppHandle, state: &OledState) {
    let _ = app.emit("oled:status", super::commands::status(state));
}

/// Record a successful push. On the offline→online transition, logs once
/// and refreshes `/api/info` in the background.
pub fn mark_ok(app: &tauri::AppHandle, state: &Arc<OledState>, host: &str, screen: Screen) {
    let became_online = {
        let mut link = state.link.lock().unwrap();
        let was = link.connected;
        link.connected = true;
        link.last_error = None;
        link.last_ok_ms = Some(crate::modules::telegram::agent_util::now_ms());
        link.screen = Some(screen);
        !was
    };
    if became_online {
        tracing::info!(host, "oled: connected");
        emit_status(app, state);
        let app = app.clone();
        let state = Arc::clone(state);
        let host = host.to_string();
        tauri::async_runtime::spawn(async move {
            if let Ok(info) = fetch_info(&state.client, &host).await {
                state.link.lock().unwrap().device = Some(info);
                emit_status(&app, &state);
            }
        });
    }
}

/// Record a failed push. Logs/emits only when the error changes.
pub fn mark_err(app: &tauri::AppHandle, state: &OledState, host: &str, err: String) {
    // The device may have a new DHCP lease — re-resolve on the next try.
    state.resolver.clear();
    let changed = {
        let mut link = state.link.lock().unwrap();
        let changed = link.connected || link.last_error.as_deref() != Some(err.as_str());
        link.connected = false;
        link.last_error = Some(err.clone());
        changed
    };
    if changed {
        tracing::warn!(host, error = %err, "oled: device not reachable");
        emit_status(app, state);
    }
}

/// Start the push loop if it isn't running. Idempotent.
pub fn start(app: &tauri::AppHandle, state: &Arc<OledState>) {
    let mut task = state.task.lock().unwrap();
    if task.is_some() {
        return;
    }
    let app = app.clone();
    let st = Arc::clone(state);
    *task = Some(tauri::async_runtime::spawn(run(app, st)));
}

/// Stop the push loop and reset the link status. Idempotent.
pub fn stop(state: &OledState) {
    if let Some(h) = state.task.lock().unwrap().take() {
        h.abort();
    }
    let mut link = state.link.lock().unwrap();
    link.connected = false;
    link.last_error = None;
    link.screen = None;
}

async fn run(app: tauri::AppHandle, state: Arc<OledState>) {
    let mut tick = tokio::time::interval(TICK);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut sys = SysSampler::new();
    let mut last_sent: Option<(Screen, Instant)> = None;
    let mut retry_at: Option<Instant> = None;
    let mut last_host = String::new();
    loop {
        tick.tick().await;
        let host = state.settings.lock().unwrap().host.clone();
        if host != last_host {
            last_host = host.clone();
            last_sent = None;
            retry_at = None;
        }
        let sys_view = sys.sample().await;
        let frame = screen::compose(&sources::gather(&app, &state, sys_view));
        if retry_at.is_some_and(|t| Instant::now() < t) {
            continue;
        }
        let due = match &last_sent {
            Some((prev, at)) => *prev != frame || at.elapsed() >= HEARTBEAT,
            None => true,
        };
        if !due {
            continue;
        }
        match post_display(&state.client, &host, &frame, None).await {
            Ok(()) => {
                retry_at = None;
                last_sent = Some((frame.clone(), Instant::now()));
                mark_ok(&app, &state, &host, frame);
            }
            Err(e) => {
                retry_at = Some(Instant::now() + HEARTBEAT);
                last_sent = None;
                mark_err(&app, &state, &host, e);
            }
        }
    }
}

/// Setup hook: cache metronome/drums transport broadcasts and resume the
/// loop when the display was left enabled.
pub fn init(app: &tauri::AppHandle, state: &Arc<OledState>) {
    let st = Arc::clone(state);
    app.listen("metronome:status", move |e| {
        let live = serde_json::from_str::<MetronomeLive>(e.payload()).ok();
        *st.metronome.lock().unwrap() = live.filter(|m| m.playing);
    });
    let st = Arc::clone(state);
    app.listen("drums:status", move |e| {
        let live = serde_json::from_str::<DrumsLive>(e.payload()).ok();
        *st.drums.lock().unwrap() = live.filter(|d| d.playing);
    });
    if state.settings.lock().unwrap().enabled {
        start(app, state);
    }
}

/// Convenience for callers that only hold an `AppHandle`.
pub fn state(app: &tauri::AppHandle) -> Option<Arc<OledState>> {
    app.try_state::<Arc<OledState>>()
        .map(|s| Arc::clone(s.inner()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base_url_normalises_hosts() {
        assert_eq!(
            base_url("stash-oled.local").unwrap(),
            "http://stash-oled.local"
        );
        assert_eq!(
            base_url(" 192.168.1.9:8080/ ").unwrap(),
            "http://192.168.1.9:8080"
        );
        assert_eq!(base_url("http://x.local/").unwrap(), "http://x.local");
        assert!(base_url("  ").is_err());
        assert!(base_url("a b").is_err());
    }

    #[test]
    fn display_form_includes_optional_fields_only_when_set() {
        let s = Screen {
            title: "T".into(),
            text: "X".into(),
            progress: None,
        };
        assert_eq!(display_form(&s, None).len(), 2);
        let s = Screen {
            progress: Some(0.25),
            ..s
        };
        let f = display_form(&s, Some(15));
        assert!(f.contains(&("progress", "0.250".into())));
        assert!(f.contains(&("hold", "15".into())));
    }
}
