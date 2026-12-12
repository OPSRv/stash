//! Floating camera preview — the `camera-float` window.
//!
//! A small borderless, always-on-top panel that mirrors the Recorder's
//! camera while you play, so the framing stays in sight on any monitor or
//! Space even when the Stash popup is hidden. Recording itself stays in the
//! popup; this window only opens the same camera (video only) for its own
//! `<video>` and relays REC / Stop / "Show Stash" clicks back.
//!
//! Window creation: built on demand with `WebviewWindowBuilder` (not a static
//! `tauri.conf.json` entry) so a user who never floats the preview never pays
//! for a third WKWebView. Once built it is only ever hidden, never closed:
//! `tauri-nspanel` swizzles the window class and keeps it in a label-keyed
//! store, and a close → rebuild cycle would leave a stale panel handle
//! behind. Hiding also keeps re-opening instant. The camera stream is
//! released on hide (the page gets a `null` config).
//!
//! Geometry (position + size) is persisted to `camera_float.json` and
//! clamped back onto a connected monitor on every open, so a preview parked
//! on a now-unplugged display comes back on screen.

use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};

pub const FLOAT_LABEL: &str = "camera-float";
const CONFIG_EVENT: &str = "camera-float:config";

/// Frame aspect (width / height). The Recorder has no capture-time crop
/// setting, so the preview always shows the camera's 16:9 frame.
const ASPECT: f64 = 16.0 / 9.0;
/// Bounds for either edge, in logical px.
const MIN_EDGE: f64 = 160.0;
const MAX_EDGE: f64 = 1280.0;
const DEFAULT_WIDTH: f64 = 320.0;
/// Gap from the monitor's top-right corner for the default spot (logical
/// px; the top one also clears the menu bar).
const DEFAULT_MARGIN_X: f64 = 24.0;
const DEFAULT_MARGIN_Y: f64 = 48.0;
const SAVE_THROTTLE: Duration = Duration::from_millis(300);

/// What the preview page shows. `None` (sent as `null`) = release the camera.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FloatConfig {
    /// Camera `deviceId` the Recorder uses; `None` = system default.
    pub device_id: Option<String>,
    /// That camera's label. Device ids are not guaranteed to match between
    /// the popup's webview and the preview's, so the preview falls back to
    /// finding the camera by name.
    #[serde(default)]
    pub label: Option<String>,
}

/// Persisted window geometry: position in physical px (desktop space, like
/// `WindowEvent::Moved`), size in logical px (survives a DPI change).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct FloatGeometry {
    pub x: Option<i32>,
    pub y: Option<i32>,
    pub width: f64,
}

impl Default for FloatGeometry {
    fn default() -> Self {
        Self { x: None, y: None, width: DEFAULT_WIDTH }
    }
}

pub struct CameraFloatState {
    path: PathBuf,
    geometry: Mutex<FloatGeometry>,
    config: Mutex<Option<FloatConfig>>,
    last_save: Mutex<Option<Instant>>,
}

impl CameraFloatState {
    pub fn load(path: PathBuf) -> Self {
        let geometry = std::fs::read_to_string(&path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();
        Self {
            path,
            geometry: Mutex::new(geometry),
            config: Mutex::new(None),
            last_save: Mutex::new(None),
        }
    }

    pub fn save(&self) {
        let snapshot = self.geometry.lock().unwrap().clone();
        if let Ok(s) = serde_json::to_string_pretty(&snapshot) {
            let _ = std::fs::write(&self.path, s);
        }
        *self.last_save.lock().unwrap() = Some(Instant::now());
    }

    /// Drag / resize fire dozens of events a second — write at most every
    /// `SAVE_THROTTLE`; `camera_float_close` and app exit flush the rest.
    fn save_throttled(&self) {
        let due = self.last_save.lock().unwrap().is_none_or(|t| t.elapsed() >= SAVE_THROTTLE);
        if due {
            self.save();
        }
    }
}

// -------------------- pure geometry --------------------

/// Window size (logical) for a requested width: the 16:9 aspect is locked
/// and both edges stay within `MIN_EDGE..=MAX_EDGE`.
pub fn fit_size(width: f64) -> (f64, f64) {
    let lo = MIN_EDGE.max(MIN_EDGE * ASPECT);
    let hi = MAX_EDGE.min(MAX_EDGE * ASPECT);
    let w = if width.is_finite() { width.clamp(lo, hi) } else { DEFAULT_WIDTH };
    (w.round(), (w / ASPECT).round())
}

/// A connected monitor in physical px.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MonitorRect {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
    pub scale: f64,
}

fn overlap(a0: i32, a1: i32, b0: i32, b1: i32) -> i64 {
    (a1.min(b1) as i64 - a0.max(b0) as i64).max(0)
}

/// Where to put the window (physical top-left). A saved spot is kept on the
/// monitor it overlaps most and clamped fully inside it; a spot on a monitor
/// that's gone (no overlap at all) — or no saved spot — falls back to the
/// top-right corner of `monitors[0]` (callers pass the primary first).
pub fn place(saved: Option<(i32, i32)>, size: (f64, f64), monitors: &[MonitorRect]) -> Option<(i32, i32)> {
    let phys = |m: &MonitorRect| ((size.0 * m.scale).round() as i32, (size.1 * m.scale).round() as i32);
    if let Some((x, y)) = saved {
        let best = monitors
            .iter()
            .map(|m| {
                let (w, h) = phys(m);
                (overlap(x, x + w, m.x, m.x + m.w) * overlap(y, y + h, m.y, m.y + m.h), m)
            })
            .filter(|(area, _)| *area > 0)
            .max_by_key(|(area, _)| *area)
            .map(|(_, m)| m);
        if let Some(m) = best {
            let (w, h) = phys(m);
            let cx = x.clamp(m.x, (m.x + m.w - w).max(m.x));
            let cy = y.clamp(m.y, (m.y + m.h - h).max(m.y));
            return Some((cx, cy));
        }
    }
    let m = monitors.first()?;
    let (w, _) = phys(m);
    Some((
        m.x + m.w - w - (DEFAULT_MARGIN_X * m.scale).round() as i32,
        m.y + (DEFAULT_MARGIN_Y * m.scale).round() as i32,
    ))
}

// -------------------- window plumbing --------------------

fn monitors(win: &tauri::WebviewWindow) -> Vec<MonitorRect> {
    let to_rect = |m: &tauri::Monitor| MonitorRect {
        x: m.position().x,
        y: m.position().y,
        w: m.size().width as i32,
        h: m.size().height as i32,
        scale: m.scale_factor(),
    };
    let mut list: Vec<MonitorRect> = win
        .available_monitors()
        .unwrap_or_default()
        .iter()
        .map(to_rect)
        .collect();
    if let Some(primary) = win.primary_monitor().ok().flatten().map(|m| to_rect(&m)) {
        list.retain(|m| *m != primary);
        list.insert(0, primary);
    }
    list
}

/// Size + position the window from the saved geometry.
fn apply_geometry(win: &tauri::WebviewWindow, state: &CameraFloatState) {
    let geo = state.geometry.lock().unwrap().clone();
    let size = fit_size(geo.width);
    let _ = win.set_size(tauri::LogicalSize::new(size.0, size.1));
    let saved = geo.x.zip(geo.y);
    if let Some((x, y)) = place(saved, size, &monitors(win)) {
        let _ = win.set_position(tauri::PhysicalPosition::new(x, y));
    }
}

fn build_window(app: &AppHandle) -> Result<tauri::WebviewWindow, String> {
    let (w, h) = fit_size(DEFAULT_WIDTH);
    let win = WebviewWindowBuilder::new(app, FLOAT_LABEL, WebviewUrl::App("camera.html".into()))
        .title("Stash Camera")
        .inner_size(w, h)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .resizable(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .visible_on_all_workspaces(true)
        .visible(false)
        .focused(false)
        // Clicks land on the first try even though the panel never takes key.
        .accept_first_mouse(true)
        .build()
        .map_err(|e| format!("camera-float window: {e}"))?;

    let app2 = app.clone();
    win.on_window_event(move |event| {
        let Some(state) = app2.try_state::<CameraFloatState>() else { return };
        match event {
            WindowEvent::Moved(pos) => {
                {
                    let mut g = state.geometry.lock().unwrap();
                    g.x = Some(pos.x);
                    g.y = Some(pos.y);
                }
                state.save_throttled();
            }
            WindowEvent::Resized(size) => {
                let scale = app2
                    .get_webview_window(FLOAT_LABEL)
                    .and_then(|w| w.scale_factor().ok())
                    .unwrap_or(1.0);
                if size.width > 0 {
                    state.geometry.lock().unwrap().width = size.width as f64 / scale;
                    state.save_throttled();
                }
            }
            _ => {}
        }
    });
    Ok(win)
}

/// Convert to a non-activating NSPanel (mirrors `convert_voice_popup`): it
/// floats above normal windows, joins every Space, shows over fullscreen
/// apps, and — unlike the popup — never becomes key, so clicking it doesn't
/// blur (and auto-hide) the popup or steal focus from the user's app.
#[cfg(target_os = "macos")]
fn convert_to_panel(win: &tauri::WebviewWindow) -> Result<(), String> {
    use tauri_nspanel::{
        objc2_app_kit::{NSWindowCollectionBehavior, NSWindowStyleMask},
        tauri_panel, WebviewWindowExt,
    };

    tauri_panel! {
        panel!(CameraFloatPanel {
            config: {
                can_become_key_window: false,
                can_become_main_window: false,
                is_floating_panel: true
            }
        })
    }

    let panel = win
        .to_panel::<CameraFloatPanel>()
        .map_err(|e| format!("to_panel: {e:?}"))?;
    panel.set_style_mask(
        NSWindowStyleMask::Borderless
            .union(NSWindowStyleMask::FullSizeContentView)
            .union(NSWindowStyleMask::NonactivatingPanel),
    );
    panel.set_collection_behavior(
        NSWindowCollectionBehavior::CanJoinAllSpaces
            .union(NSWindowCollectionBehavior::FullScreenAuxiliary)
            .union(NSWindowCollectionBehavior::Stationary),
    );
    panel.set_floating_panel(true);
    // Above the screen fill light (`light-*` windows at NSStatusWindowLevel)
    // so the framing stays visible on a lit display.
    panel.set_level(crate::platform::window_level::ABOVE_LIGHT);
    panel.set_hides_on_deactivate(false);
    Ok(())
}

/// Order the panel in without making it key.
fn show_window(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    {
        let app2 = app.clone();
        let _ = app.run_on_main_thread(move || {
            use tauri_nspanel::ManagerExt;
            if let Ok(panel) = app2.get_webview_panel(FLOAT_LABEL) {
                panel.show();
            } else if let Some(w) = app2.get_webview_window(FLOAT_LABEL) {
                let _ = w.show();
            }
        });
    }
    #[cfg(not(target_os = "macos"))]
    if let Some(w) = app.get_webview_window(FLOAT_LABEL) {
        let _ = w.show();
    }
}

// -------------------- commands --------------------

/// Open (or re-target) the floating preview on `config.device_id`.
#[tauri::command]
pub async fn camera_float_open(app: AppHandle, config: FloatConfig) -> Result<(), String> {
    let state = app.state::<CameraFloatState>();
    *state.config.lock().unwrap() = Some(config.clone());
    let win = match app.get_webview_window(FLOAT_LABEL) {
        Some(w) => {
            // Already built: the page is listening — hand it the camera.
            let _ = app.emit_to(FLOAT_LABEL, CONFIG_EVENT, Some(&config));
            w
        }
        // A fresh page pulls the config itself (`camera_float_config`).
        None => {
            let w = build_window(&app)?;
            #[cfg(target_os = "macos")]
            {
                let (tx, rx) = std::sync::mpsc::channel();
                let w2 = w.clone();
                app.run_on_main_thread(move || {
                    let _ = tx.send(convert_to_panel(&w2));
                })
                .map_err(|e| e.to_string())?;
                if let Ok(Err(e)) = rx.recv_timeout(Duration::from_secs(2)) {
                    tracing::warn!(error = %e, "nspanel: camera-float conversion failed");
                }
            }
            w
        }
    };
    apply_geometry(&win, &state);
    show_window(&app);
    Ok(())
}

/// Hide the preview and release its camera. The window stays built.
#[tauri::command]
pub fn camera_float_close(app: AppHandle) -> Result<(), String> {
    let state = app.state::<CameraFloatState>();
    let was_open = state.config.lock().unwrap().take().is_some();
    if let Some(w) = app.get_webview_window(FLOAT_LABEL) {
        let _ = w.hide();
        let _ = app.emit_to(FLOAT_LABEL, CONFIG_EVENT, Option::<FloatConfig>::None);
    }
    if was_open {
        state.save();
    }
    Ok(())
}

/// What the preview page should show right now (`null` = nothing).
#[tauri::command]
pub fn camera_float_config(state: tauri::State<'_, CameraFloatState>) -> Option<FloatConfig> {
    state.config.lock().unwrap().clone()
}

/// Resize to `width` logical px (aspect locked, clamped). The top-left
/// corner stays put; the size is re-clamped onto the monitor.
#[tauri::command]
pub fn camera_float_resize(app: AppHandle, width: f64) -> Result<(f64, f64), String> {
    let state = app.state::<CameraFloatState>();
    let size = fit_size(width);
    state.geometry.lock().unwrap().width = size.0;
    if let Some(w) = app.get_webview_window(FLOAT_LABEL) {
        w.set_size(tauri::LogicalSize::new(size.0, size.1)).map_err(|e| e.to_string())?;
    }
    state.save_throttled();
    Ok(size)
}

/// REC / Stop / Show Stash from the floating preview.
///
/// Start goes through Rust (not a direct page → popup event) because a
/// popup that's been ordered out must first be raised as an invisible ghost
/// so the take records in a page WebKit doesn't throttle — see
/// `popup_ghost`.
#[tauri::command]
pub fn camera_float_command(app: AppHandle, action: String) -> Result<(), String> {
    match action.as_str() {
        "start" | "stop" | "toggle" => {
            let start = match action.as_str() {
                "toggle" => !crate::popup_ghost::capture_active(&app),
                a => a == "start",
            };
            if start {
                crate::popup_ghost::ghost_for_remote_start(&app);
            }
            let payload = super::agent::RecorderRemote {
                action: Some(if start { "start" } else { "stop" }.into()),
                ..Default::default()
            };
            app.emit("recorder:remote", payload).map_err(|e| e.to_string())
        }
        "show_stash" => {
            crate::tray::show_popup(&app);
            let _ = app.emit("nav:activate", "studio");
            Ok(())
        }
        other => Err(format!("unknown action `{other}`")),
    }
}

/// App-wide capture lifecycle event, emitted on every Recorder phase change.
/// Other modules (the screen fill light's auto mode) subscribe with
/// `app.listen` instead of importing the Recorder.
pub const CAPTURE_EVENT: &str = "recorder:capture";

/// Payload of [`CAPTURE_EVENT`].
#[derive(Debug, Clone, Serialize)]
pub struct CaptureLifecycle {
    pub active: bool,
    /// `countin` | `recording` | `saving` | `idle` (anything else = idle).
    pub phase: String,
}

/// The Recorder reports capture start / end (count-in, recording and the
/// save drain all count) plus the exact phase. While active the popup is
/// never ordered out — hiding turns it into an invisible ghost instead; see
/// `popup_ghost`. Every report is re-broadcast as [`CAPTURE_EVENT`].
#[tauri::command]
pub fn recorder_set_capture_active(app: AppHandle, active: bool, phase: Option<String>) {
    crate::popup_ghost::set_capture_active(&app, active);
    let phase = phase.unwrap_or_else(|| if active { "recording" } else { "idle" }.into());
    let _ = app.emit(CAPTURE_EVENT, CaptureLifecycle { active, phase });
}

#[cfg(test)]
mod tests {
    use super::*;

    const MAIN: MonitorRect = MonitorRect { x: 0, y: 0, w: 3024, h: 1964, scale: 2.0 };
    const SIDE: MonitorRect = MonitorRect { x: 3024, y: 0, w: 1920, h: 1080, scale: 1.0 };

    #[test]
    fn fit_size_locks_aspect_and_clamps() {
        assert_eq!(fit_size(320.0), (320.0, 180.0));
        assert_eq!(fit_size(640.0), (640.0, 360.0));
        // Height can't drop below MIN_EDGE → width floor is 160 * 16/9.
        assert_eq!(fit_size(10.0), (284.0, 160.0));
        assert_eq!(fit_size(10_000.0), (1280.0, 720.0));
        assert_eq!(fit_size(f64::NAN), fit_size(DEFAULT_WIDTH));
    }

    #[test]
    fn place_keeps_a_visible_spot() {
        assert_eq!(place(Some((100, 200)), (320.0, 180.0), &[MAIN, SIDE]), Some((100, 200)));
        assert_eq!(place(Some((3100, 50)), (320.0, 180.0), &[MAIN, SIDE]), Some((3100, 50)));
    }

    #[test]
    fn place_clamps_a_partly_offscreen_spot() {
        // Hanging off the right edge of the side monitor (320 px wide at 1x).
        assert_eq!(place(Some((4800, 1000)), (320.0, 180.0), &[MAIN, SIDE]), Some((4624, 900)));
        // Straddling both: stays on the one it overlaps most, fully inside.
        assert_eq!(place(Some((2900, 10)), (320.0, 180.0), &[MAIN, SIDE]), Some((2384, 10)));
    }

    #[test]
    fn place_falls_back_when_the_monitor_is_gone() {
        // Saved on the side display, which is unplugged now.
        let p = place(Some((3100, 50)), (320.0, 180.0), &[MAIN]);
        assert_eq!(p, Some((3024 - 640 - 48, 96)));
        assert_eq!(place(None, (320.0, 180.0), &[MAIN]), p);
        assert_eq!(place(None, (320.0, 180.0), &[]), None);
    }
}
