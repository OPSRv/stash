//! Server lifecycle + the app-side poll handler.
//!
//! While enabled, an [`HttpServer`] listens on `0.0.0.0:<port>` and the
//! device pulls frames from it (see `server.rs` for why we don't push).
//! Each `/oled/screen` composes a fresh frame — or serves the active
//! manual message — so there is no background loop. Device online/offline
//! is derived from poll recency and emitted on `oled:status` only on
//! transitions; the server's idle tick catches the device going silent.

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::{Duration, Instant};

use tauri::{Emitter, Listener, Manager};

use super::screen::{self, Screen};
use super::server::{Handler, HttpServer, Poll};
use super::sources;
use super::state::{active_manual, DrumsLive, ManualMessage, MetronomeLive, OledState};

/// Hold for user-sent text (`/oled <text>`, Settings → Send test).
pub const MANUAL_HOLD_SEC: u32 = 15;

fn emit_status(app: &tauri::AppHandle, state: &OledState) {
    let _ = app.emit("oled:status", super::commands::status(state));
}

struct AppHandler {
    app: tauri::AppHandle,
    state: Arc<OledState>,
}

impl Handler for AppHandler {
    fn on_poll(&self, poll: Poll) {
        let ip = poll.remote.map(|ip| ip.to_string());
        let changed = {
            let mut d = self.state.device.lock().unwrap();
            let changed = !d.online || d.ip != ip || (poll.fw.is_some() && d.fw != poll.fw);
            d.last_poll = Some(Instant::now());
            d.last_poll_ms = Some(crate::modules::telegram::agent_util::now_ms());
            d.online = true;
            d.ip = ip;
            if poll.fw.is_some() {
                d.fw = poll.fw;
            }
            changed
        };
        if changed {
            let d = self.state.device.lock().unwrap().clone();
            tracing::info!(ip = ?d.ip, fw = ?d.fw, "oled: device polling");
            emit_status(&self.app, &self.state);
        }
    }

    fn screen(&self) -> Screen {
        let frame = current_frame(&self.app, &self.state);
        self.state.device.lock().unwrap().screen = Some(frame.clone());
        frame
    }

    fn tick(&self) {
        let went_offline = {
            let mut d = self.state.device.lock().unwrap();
            let gone = d.online && !d.is_online(Instant::now());
            if gone {
                d.online = false;
            }
            gone
        };
        if went_offline {
            tracing::info!("oled: device stopped polling");
            emit_status(&self.app, &self.state);
        }
    }
}

/// Active manual message, else the composed live status.
fn current_frame(app: &tauri::AppHandle, state: &OledState) -> Screen {
    {
        let mut manual = state.manual.lock().unwrap();
        if let Some(m) = active_manual(&manual, Instant::now()) {
            return m.screen.clone();
        }
        *manual = None;
    }
    let sys = state.sys.lock().unwrap().sample();
    screen::compose(&sources::gather(app, state, sys))
}

/// Store a manual message Stash serves for `hold_sec` seconds.
pub fn set_manual(state: &OledState, screen: Screen, hold_sec: u32) {
    *state.manual.lock().unwrap() = Some(ManualMessage {
        screen,
        until: Instant::now() + Duration::from_secs(hold_sec as u64),
    });
}

/// (Re)start the server on the configured port. Bind errors land in
/// `server_status.bind_error`, not in the return value.
pub fn start(app: &tauri::AppHandle, state: &Arc<OledState>) {
    stop(state);
    let port = state.settings.lock().unwrap().port;
    let addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), port);
    let handler = Arc::new(AppHandler {
        app: app.clone(),
        state: Arc::clone(state),
    });
    let result = HttpServer::start(addr, handler);
    let mut status = state.server_status.lock().unwrap();
    match result {
        Ok(srv) => {
            tracing::info!(port = srv.port(), "oled: listening");
            *state.server.lock().unwrap() = Some(srv);
            status.listening = true;
            status.bind_error = None;
        }
        Err(e) => {
            tracing::warn!(port, error = %e, "oled: bind failed");
            status.listening = false;
            status.bind_error = Some(e);
        }
    }
}

/// Stop the server and reset live status. Idempotent.
pub fn stop(state: &OledState) {
    // Drop outside the lock: joining the accept thread may take ~250 ms
    // and its handler locks other fields, never `server`.
    let srv = state.server.lock().unwrap().take();
    drop(srv);
    *state.server_status.lock().unwrap() = Default::default();
    let mut d = state.device.lock().unwrap();
    d.online = false;
    d.screen = None;
}

/// Setup hook: cache metronome/drums transport broadcasts and start the
/// server when the display was left enabled.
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

/// This Mac's primary LAN IPv4. A UDP `connect` only picks a route and
/// local address — no packet is sent.
pub fn lan_ip() -> Option<Ipv4Addr> {
    let sock = std::net::UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    sock.connect((Ipv4Addr::new(1, 1, 1, 1), 80)).ok()?;
    match sock.local_addr().ok()?.ip() {
        IpAddr::V4(ip) if !ip.is_unspecified() && !ip.is_loopback() => Some(ip),
        _ => None,
    }
}
