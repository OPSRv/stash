//! Light — screen fill light for the Studio camera.
//!
//! One borderless, click-through window per chosen display (`light-<id>`,
//! see `window.rs`) painted white tinted by colour temperature, brightness as
//! intensity, in one of four shapes (full screen, frame, left / right half).
//! Optional *boost* raises the display's own backlight to max while the
//! light is on and restores it afterwards (`boost.rs`). *Auto* follows the
//! Recorder: on at REC (or at count-in start), off after Stop — unless the
//! user had already turned it on by hand.
//!
//! Settings persist to `$APPDATA/light.json`; the on/off state does not (the
//! windows die with the process).
//!
//! Every operation that touches windows runs off the main thread (commands
//! are async, the hotkey / capture listener hand off to a worker) because
//! panel conversion and placement wait on `run_on_main_thread`.

pub mod agent;
pub mod boost;
pub mod commands;
mod window;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::mpsc::Sender;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

use crate::platform::displays::{self, ActiveDisplay};

/// Broadcast on every change (settings, on/off).
pub const STATE_EVENT: &str = "light:state";
/// The Recorder's app-wide capture lifecycle event (`recorder::float`
/// emits it); payload `{ active, phase }`.
const CAPTURE_EVENT: &str = "recorder:capture";

pub const KELVIN_MIN: u32 = 2700;
pub const KELVIN_MAX: u32 = 6500;
pub const THICKNESS_MIN: u32 = 8;
pub const THICKNESS_MAX: u32 = 600;

// -------------------- settings --------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LightShape {
    #[default]
    Full,
    Frame,
    Left,
    Right,
}

impl LightShape {
    pub fn parse(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "full" | "fullscreen" => Some(Self::Full),
            "frame" | "border" | "ring" => Some(Self::Frame),
            "left" | "left_half" => Some(Self::Left),
            "right" | "right_half" => Some(Self::Right),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Full => "full",
            Self::Frame => "frame",
            Self::Left => "left",
            Self::Right => "right",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LightSettings {
    /// CoreGraphics display ids to light. Empty (or none connected) = the
    /// main display.
    pub displays: Vec<u32>,
    /// Intensity, 0–100 %.
    pub brightness: u8,
    /// Colour temperature, `KELVIN_MIN..=KELVIN_MAX`.
    pub kelvin: u32,
    pub shape: LightShape,
    /// Frame width in points (only used by `LightShape::Frame`).
    pub frame_thickness: u32,
    /// Raise the display's own brightness to max while the light is on.
    pub boost: bool,
    /// Turn on with REC, off after Stop.
    pub auto_with_rec: bool,
    /// With `auto_with_rec`: turn on already when the count-in starts.
    pub auto_at_count_in: bool,
}

impl Default for LightSettings {
    fn default() -> Self {
        Self {
            displays: Vec::new(),
            brightness: 80,
            kelvin: 5600,
            shape: LightShape::Full,
            frame_thickness: 120,
            boost: false,
            auto_with_rec: false,
            auto_at_count_in: false,
        }
    }
}

/// Partial update (`light_set`, agent). Absent fields stay unchanged.
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LightPatch {
    pub displays: Option<Vec<u32>>,
    pub brightness: Option<f64>,
    pub kelvin: Option<f64>,
    pub shape: Option<LightShape>,
    pub frame_thickness: Option<f64>,
    pub boost: Option<bool>,
    pub auto_with_rec: Option<bool>,
    pub auto_at_count_in: Option<bool>,
}

impl LightPatch {
    pub fn is_empty(&self) -> bool {
        *self == Self::default()
    }
}

fn clamp_round(v: f64, lo: u32, hi: u32) -> Option<u32> {
    v.is_finite().then(|| v.round().clamp(lo as f64, hi as f64) as u32)
}

impl LightSettings {
    /// Apply a patch, clamping every value into range (non-finite numbers
    /// are ignored).
    pub fn apply(&mut self, p: &LightPatch) {
        if let Some(d) = &p.displays {
            let mut ids = d.clone();
            ids.dedup();
            self.displays = ids;
        }
        if let Some(b) = p.brightness.and_then(|v| clamp_round(v, 0, 100)) {
            self.brightness = b as u8;
        }
        if let Some(k) = p.kelvin.and_then(|v| clamp_round(v, KELVIN_MIN, KELVIN_MAX)) {
            self.kelvin = k;
        }
        if let Some(s) = p.shape {
            self.shape = s;
        }
        if let Some(t) = p.frame_thickness.and_then(|v| clamp_round(v, THICKNESS_MIN, THICKNESS_MAX)) {
            self.frame_thickness = t;
        }
        if let Some(b) = p.boost {
            self.boost = b;
        }
        if let Some(b) = p.auto_with_rec {
            self.auto_with_rec = b;
        }
        if let Some(b) = p.auto_at_count_in {
            self.auto_at_count_in = b;
        }
    }

    /// Re-clamp values read from disk (hand-edited / older files).
    fn sanitized(mut self) -> Self {
        self.brightness = self.brightness.min(100);
        self.kelvin = self.kelvin.clamp(KELVIN_MIN, KELVIN_MAX);
        self.frame_thickness = self.frame_thickness.clamp(THICKNESS_MIN, THICKNESS_MAX);
        self
    }
}

// -------------------- pure helpers --------------------

/// Black-body colour temperature → sRGB (Tanner Helland's fit; good to a
/// few units over 1000–40000 K, which is all a fill light needs).
pub fn kelvin_to_rgb(kelvin: u32) -> [u8; 3] {
    let t = kelvin.clamp(1000, 40000) as f64 / 100.0;
    let r = if t <= 66.0 { 255.0 } else { 329.698_727_446 * (t - 60.0).powf(-0.133_204_759_2) };
    let g = if t <= 66.0 {
        99.470_802_586_1 * t.ln() - 161.119_568_166_1
    } else {
        288.122_169_528_3 * (t - 60.0).powf(-0.075_514_849_2)
    };
    let b = if t >= 66.0 {
        255.0
    } else if t <= 19.0 {
        0.0
    } else {
        138.517_731_223_1 * (t - 10.0).ln() - 305.044_792_730_7
    };
    let c = |v: f64| v.round().clamp(0.0, 255.0) as u8;
    [c(r), c(g), c(b)]
}

/// Paint colour: the kelvin tint scaled by brightness (opaque — a dimmer
/// light is a darker panel, not a see-through one).
pub fn light_color(brightness: u8, kelvin: u32) -> [u8; 3] {
    let f = brightness.min(100) as f64 / 100.0;
    kelvin_to_rgb(kelvin).map(|v| (v as f64 * f).round() as u8)
}

/// A lit rectangle in window-local points (CSS px in the light page).
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

/// The lit area of a `w × h` display for `shape`. A frame's edge is capped
/// at half the short side (it then simply fills the screen).
pub fn shape_rects(shape: LightShape, thickness: u32, w: f64, h: f64) -> Vec<Rect> {
    if w <= 0.0 || h <= 0.0 {
        return Vec::new();
    }
    match shape {
        LightShape::Full => vec![Rect { x: 0.0, y: 0.0, w, h }],
        LightShape::Left => vec![Rect { x: 0.0, y: 0.0, w: (w / 2.0).round(), h }],
        LightShape::Right => {
            let half = (w / 2.0).round();
            vec![Rect { x: half, y: 0.0, w: w - half, h }]
        }
        LightShape::Frame => {
            let t = (thickness as f64).min(w.min(h) / 2.0);
            vec![
                Rect { x: 0.0, y: 0.0, w, h: t },
                Rect { x: 0.0, y: h - t, w, h: t },
                Rect { x: 0.0, y: t, w: t, h: h - 2.0 * t },
                Rect { x: w - t, y: t, w: t, h: h - 2.0 * t },
            ]
        }
    }
}

/// Displays to light: the selected ones that are connected (in `displays`
/// order), or the main display when none of them is.
pub fn resolve_targets(selected: &[u32], displays: &[ActiveDisplay]) -> Vec<ActiveDisplay> {
    let picked: Vec<ActiveDisplay> =
        displays.iter().filter(|d| selected.contains(&d.id)).copied().collect();
    if !picked.is_empty() {
        return picked;
    }
    displays.iter().find(|d| d.is_main).or(displays.first()).copied().into_iter().collect()
}

/// What auto mode does on a Recorder phase change: `Some(true)` = turn on
/// (auto-owned), `Some(false)` = turn off, `None` = leave it. A light the
/// user turned on by hand (`on && !auto_owned`) is never touched.
pub fn auto_action(s: &LightSettings, on: bool, auto_owned: bool, phase: &str) -> Option<bool> {
    match phase {
        "countin" if s.auto_with_rec && s.auto_at_count_in && !on => Some(true),
        "recording" if s.auto_with_rec && !on => Some(true),
        "countin" | "recording" => None,
        // saving / idle / denied / error: the take is over (or never began).
        _ if on && auto_owned => Some(false),
        _ => None,
    }
}

// -------------------- state --------------------

/// What one light window renders. `seq` grows monotonically so a page that
/// pulled its config and also got an event keeps the newest.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct WindowConfig {
    pub seq: u64,
    pub color: [u8; 3],
    /// Empty = nothing lit (window about to hide).
    pub rects: Vec<Rect>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LightSnapshot {
    pub on: bool,
    /// Turned on by auto mode (will turn off after the take).
    pub auto: bool,
    pub settings: LightSettings,
}

/// A display as the Light panel lists it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LightDisplay {
    pub id: u32,
    pub name: String,
    pub main: bool,
    pub builtin: bool,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    /// DisplayServices can drive its backlight (boost available).
    pub supports_brightness: bool,
}

#[derive(Default)]
struct Runtime {
    on: bool,
    auto: bool,
    seq: u64,
    /// Last config per window label (pulled by a freshly loaded page).
    configs: HashMap<String, WindowConfig>,
}

enum Job {
    Capture(String),
    Toggle,
}

pub struct LightState {
    path: PathBuf,
    settings: Mutex<LightSettings>,
    runtime: Mutex<Runtime>,
    /// Serialises window / boost work (commands, hotkey, auto).
    op: Mutex<()>,
    boost: boost::BoostKeeper,
    /// `system_profiler` names, fetched once (refreshed on an unknown panel).
    names: Mutex<Option<Vec<(u32, u32, String)>>>,
    /// Ordered worker for hotkey / capture-lifecycle jobs.
    jobs: Mutex<Option<Sender<Job>>>,
}

impl LightState {
    /// Load settings; also restores any brightness a crashed run left
    /// boosted (see `boost.rs`).
    pub fn load(data_dir: &std::path::Path) -> Self {
        let path = data_dir.join("light.json");
        let settings = std::fs::read_to_string(&path)
            .ok()
            .and_then(|s| serde_json::from_str::<LightSettings>(&s).ok())
            .unwrap_or_default()
            .sanitized();
        Self {
            path,
            settings: Mutex::new(settings),
            runtime: Mutex::new(Runtime::default()),
            op: Mutex::new(()),
            boost: boost::BoostKeeper::new(data_dir.join("light_boost.json")),
            names: Mutex::new(None),
            jobs: Mutex::new(None),
        }
    }

    fn save(&self, s: &LightSettings) {
        if let Ok(json) = serde_json::to_string_pretty(s) {
            let _ = std::fs::write(&self.path, json);
        }
    }

    pub fn snapshot(&self) -> LightSnapshot {
        let rt = self.runtime.lock().unwrap();
        LightSnapshot { on: rt.on, auto: rt.auto, settings: self.settings.lock().unwrap().clone() }
    }

    pub fn window_config(&self, label: &str) -> Option<WindowConfig> {
        self.runtime.lock().unwrap().configs.get(label).cloned()
    }

    /// Profiler names for `list`, fetched once and refreshed when an
    /// external panel isn't in the cache (plugged in since).
    fn names_for(&self, list: &[ActiveDisplay]) -> Vec<(u32, u32, String)> {
        let mut cache = self.names.lock().unwrap();
        let known = |names: &[(u32, u32, String)], d: &ActiveDisplay| {
            names.iter().any(|(v, m, _)| *v == d.vendor_id && *m == d.model_id)
        };
        let stale = match cache.as_deref() {
            None => true,
            Some(names) => list.iter().any(|d| !d.is_builtin && !known(names, d)),
        };
        if stale {
            *cache = Some(displays::profiler_names());
        }
        cache.clone().unwrap_or_default()
    }
}

fn display_name(names: &[(u32, u32, String)], d: &ActiveDisplay, index: usize) -> String {
    names
        .iter()
        .find(|(v, m, _)| *v == d.vendor_id && *m == d.model_id)
        .map(|(_, _, n)| n.clone())
        .unwrap_or_else(|| {
            if d.is_builtin {
                "Built-in Display".into()
            } else {
                format!("Display {}", index + 1)
            }
        })
}

fn state(app: &AppHandle) -> Option<tauri::State<'_, LightState>> {
    app.try_state::<LightState>()
}

// -------------------- operations --------------------

/// Connected displays, main first then left → right. Slow on the first call
/// (`system_profiler` for names) — run off the UI thread.
pub fn list_displays(app: &AppHandle) -> Vec<LightDisplay> {
    let Some(st) = state(app) else { return Vec::new() };
    let mut list = displays::active_displays();
    list.sort_by(|a, b| b.is_main.cmp(&a.is_main).then(a.x.total_cmp(&b.x)).then(a.y.total_cmp(&b.y)));
    let names = st.names_for(&list);
    list.iter()
        .enumerate()
        .map(|(i, d)| LightDisplay {
            id: d.id,
            name: display_name(&names, d, i),
            main: d.is_main,
            builtin: d.is_builtin,
            x: d.x,
            y: d.y,
            width: d.width,
            height: d.height,
            supports_brightness: displays::can_change_brightness(d.id),
        })
        .collect()
}

fn emit_state(app: &AppHandle, st: &LightState) -> LightSnapshot {
    let snap = st.snapshot();
    let _ = app.emit(STATE_EVENT, &snap);
    snap
}

/// Push the current settings to the windows: show / re-target / re-paint
/// them while on, hide everything while off. Caller holds `st.op`.
fn apply(app: &AppHandle, st: &LightState) {
    let settings = st.settings.lock().unwrap().clone();
    let on = st.runtime.lock().unwrap().on;
    let targets = if on {
        resolve_targets(&settings.displays, &displays::active_displays())
    } else {
        Vec::new()
    };
    let color = light_color(settings.brightness, settings.kelvin);

    // Hide windows that shouldn't show (off, or display deselected): clear
    // their page first so a later show never flashes stale content.
    for label in window::built_labels(app) {
        if targets.iter().any(|d| window::label(d.id) == label) {
            continue;
        }
        let cfg = next_config(st, &label, color, Vec::new());
        let _ = app.emit_to(label.as_str(), window::CONFIG_EVENT, &cfg);
        window::hide(app, &label);
    }

    for d in &targets {
        let label = window::label(d.id);
        let rects = shape_rects(settings.shape, settings.frame_thickness, d.width, d.height);
        // Config first (stored for a fresh page to pull, emitted for a
        // loaded one), then place + show — so the panel never shows stale
        // paint.
        let cfg = next_config(st, &label, color, rects);
        if let Err(e) = window::ensure(app, d.id) {
            tracing::warn!(error = %e, display = d.id, "light: window build failed");
            continue;
        }
        let _ = app.emit_to(label.as_str(), window::CONFIG_EVENT, &cfg);
        window::place_and_show(app, &label, d);
    }

    // Boost: only lit displays that support it; everything else restored.
    let wanted: Vec<u32> = if on && settings.boost {
        targets.iter().map(|d| d.id).filter(|id| displays::can_change_brightness(*id)).collect()
    } else {
        Vec::new()
    };
    st.boost.sync(&wanted);

    crate::platform::window_level::set_light_active(app, on && !targets.is_empty());
}

fn next_config(st: &LightState, label: &str, color: [u8; 3], rects: Vec<Rect>) -> WindowConfig {
    let mut rt = st.runtime.lock().unwrap();
    rt.seq += 1;
    let cfg = WindowConfig { seq: rt.seq, color, rects };
    rt.configs.insert(label.to_string(), cfg.clone());
    cfg
}

/// Turn the light on / off. `auto` marks an auto-mode switch (auto-owned
/// lights are the only ones auto mode turns off again).
pub fn set_on(app: &AppHandle, on: bool, auto: bool) -> Result<LightSnapshot, String> {
    let st = state(app).ok_or("light state not initialised")?;
    let _op = st.op.lock().unwrap();
    {
        let mut rt = st.runtime.lock().unwrap();
        rt.auto = on && auto;
        rt.on = on;
    }
    apply(app, &st);
    Ok(emit_state(app, &st))
}

pub fn toggle(app: &AppHandle) -> Result<LightSnapshot, String> {
    let on = state(app).ok_or("light state not initialised")?.snapshot().on;
    set_on(app, !on, false)
}

/// Apply a settings patch (persisted); live while the light is on.
pub fn update(app: &AppHandle, patch: &LightPatch) -> Result<LightSnapshot, String> {
    let st = state(app).ok_or("light state not initialised")?;
    let _op = st.op.lock().unwrap();
    let settings = {
        let mut s = st.settings.lock().unwrap();
        s.apply(patch);
        s.clone()
    };
    st.save(&settings);
    if st.runtime.lock().unwrap().on {
        apply(app, &st);
    }
    Ok(emit_state(app, &st))
}

fn on_capture(app: &AppHandle, phase: &str) {
    let Some(st) = state(app) else { return };
    let snap = st.snapshot();
    let auto = st.runtime.lock().unwrap().auto;
    if let Some(on) = auto_action(&snap.settings, snap.on, auto, phase) {
        if let Err(e) = set_on(app, on, true) {
            tracing::warn!(error = %e, "light: auto switch failed");
        }
    }
}

fn enqueue(app: &AppHandle, job: Job) {
    let Some(st) = state(app) else { return };
    let mut jobs = st.jobs.lock().unwrap();
    if jobs.is_none() {
        let (tx, rx) = std::sync::mpsc::channel::<Job>();
        let app2 = app.clone();
        let spawned = std::thread::Builder::new().name("light-jobs".into()).spawn(move || {
            for job in rx {
                match job {
                    Job::Capture(phase) => on_capture(&app2, &phase),
                    Job::Toggle => {
                        if let Err(e) = toggle(&app2) {
                            tracing::warn!(error = %e, "light: toggle failed");
                        }
                    }
                }
            }
        });
        if spawned.is_err() {
            return;
        }
        *jobs = Some(tx);
    }
    if let Some(tx) = jobs.as_ref() {
        let _ = tx.send(job);
    }
}

/// Toggle from a context that may be the main thread (global hotkey).
pub fn toggle_async(app: &AppHandle) {
    enqueue(app, Job::Toggle);
}

/// Wire auto mode to the Recorder's capture lifecycle and install the
/// boost-restore panic hook. Call once from setup, after `manage`.
pub fn init(app: &AppHandle) {
    use tauri::Listener;

    #[derive(Deserialize)]
    struct Capture {
        phase: String,
    }
    let app2 = app.clone();
    app.listen(CAPTURE_EVENT, move |ev| {
        // Emitted from a sync command (main thread): hand off, never block.
        if let Ok(c) = serde_json::from_str::<Capture>(ev.payload()) {
            enqueue(&app2, Job::Capture(c.phase));
        }
    });

    // Best effort for crashes: restore boosted displays before the process
    // dies (release builds abort on panic, but the hook still runs). A hard
    // kill is covered by the restore-on-next-launch file.
    if let Some(st) = state(app) {
        let path = st.boost.path().to_path_buf();
        let prev = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            boost::restore_from_file(&path);
            prev(info);
        }));
    }
}

/// App exit: put boosted displays back. Windows die with the process.
pub fn shutdown(app: &AppHandle) {
    if let Some(st) = state(app) {
        st.boost.sync(&[]);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn disp(id: u32, main: bool, x: f64) -> ActiveDisplay {
        ActiveDisplay {
            id,
            x,
            y: 0.0,
            width: 1512.0,
            height: 982.0,
            is_main: main,
            is_builtin: main,
            vendor_id: 0,
            model_id: 0,
        }
    }

    #[test]
    fn kelvin_endpoints_match_the_reference_fit() {
        assert_eq!(kelvin_to_rgb(6500), [255, 254, 250]);
        assert_eq!(kelvin_to_rgb(2700), [255, 167, 87]);
        // Warmer = less blue, monotonically across the slider range.
        let blues: Vec<u8> = (KELVIN_MIN..=KELVIN_MAX).step_by(100).map(|k| kelvin_to_rgb(k)[2]).collect();
        assert!(blues.windows(2).all(|w| w[0] <= w[1]), "{blues:?}");
        assert_eq!(kelvin_to_rgb(10_000)[2], 255);
    }

    #[test]
    fn brightness_scales_the_tint() {
        assert_eq!(light_color(100, 6500), kelvin_to_rgb(6500));
        assert_eq!(light_color(0, 6500), [0, 0, 0]);
        assert_eq!(light_color(50, 2700), [128, 84, 44]);
        assert_eq!(light_color(200, 2700), light_color(100, 2700));
    }

    #[test]
    fn shapes_cover_the_right_area() {
        let r = |x, y, w, h| Rect { x, y, w, h };
        assert_eq!(shape_rects(LightShape::Full, 0, 100.0, 50.0), vec![r(0.0, 0.0, 100.0, 50.0)]);
        assert_eq!(shape_rects(LightShape::Left, 0, 101.0, 50.0), vec![r(0.0, 0.0, 51.0, 50.0)]);
        assert_eq!(shape_rects(LightShape::Right, 0, 101.0, 50.0), vec![r(51.0, 0.0, 50.0, 50.0)]);
        assert_eq!(
            shape_rects(LightShape::Frame, 10, 100.0, 50.0),
            vec![r(0.0, 0.0, 100.0, 10.0), r(0.0, 40.0, 100.0, 10.0), r(0.0, 10.0, 10.0, 30.0), r(90.0, 10.0, 10.0, 30.0)]
        );
        // Thicker than half the short side: the frame fills the screen.
        let thick = shape_rects(LightShape::Frame, 500, 100.0, 50.0);
        assert_eq!(thick[0], r(0.0, 0.0, 100.0, 25.0));
        assert_eq!(thick[2].h, 0.0);
        assert!(shape_rects(LightShape::Full, 0, 0.0, 50.0).is_empty());
    }

    #[test]
    fn patch_clamps_and_keeps_absent_fields() {
        let mut s = LightSettings::default();
        s.apply(&LightPatch {
            brightness: Some(140.0),
            kelvin: Some(1000.0),
            frame_thickness: Some(f64::NAN),
            shape: Some(LightShape::Frame),
            displays: Some(vec![3, 3, 5]),
            ..Default::default()
        });
        assert_eq!(s.brightness, 100);
        assert_eq!(s.kelvin, KELVIN_MIN);
        assert_eq!(s.frame_thickness, LightSettings::default().frame_thickness);
        assert_eq!(s.shape, LightShape::Frame);
        assert_eq!(s.displays, vec![3, 5]);
        assert!(!s.boost);
        assert!(LightPatch::default().is_empty());
    }

    #[test]
    fn settings_json_is_camel_case_and_tolerant() {
        let s: LightSettings = serde_json::from_str(r#"{"kelvin":9000,"autoWithRec":true,"shape":"left"}"#).unwrap();
        let s = s.sanitized();
        assert_eq!(s.kelvin, KELVIN_MAX);
        assert!(s.auto_with_rec);
        assert_eq!(s.shape, LightShape::Left);
        assert_eq!(s.brightness, 80);
        let p: LightPatch = serde_json::from_str(r#"{"frameThickness":40,"autoAtCountIn":true}"#).unwrap();
        assert_eq!(p.frame_thickness, Some(40.0));
        assert_eq!(p.auto_at_count_in, Some(true));
    }

    #[test]
    fn targets_fall_back_to_main() {
        let all = [disp(2, false, 1512.0), disp(1, true, 0.0)];
        assert_eq!(resolve_targets(&[2], &all).iter().map(|d| d.id).collect::<Vec<_>>(), vec![2]);
        assert_eq!(resolve_targets(&[1, 2], &all).len(), 2);
        // Unplugged selection / nothing selected → main.
        assert_eq!(resolve_targets(&[9], &all)[0].id, 1);
        assert_eq!(resolve_targets(&[], &all)[0].id, 1);
        assert!(resolve_targets(&[], &[]).is_empty());
    }

    #[test]
    fn auto_follows_the_take_but_respects_manual_light() {
        let mut s = LightSettings { auto_with_rec: true, ..Default::default() };
        // REC on → light on; count-in alone doesn't unless asked.
        assert_eq!(auto_action(&s, false, false, "countin"), None);
        assert_eq!(auto_action(&s, false, false, "recording"), Some(true));
        s.auto_at_count_in = true;
        assert_eq!(auto_action(&s, false, false, "countin"), Some(true));
        // Already on (auto from count-in) → REC keeps it.
        assert_eq!(auto_action(&s, true, true, "recording"), None);
        // Stop → auto-owned light goes off; a manual one stays.
        assert_eq!(auto_action(&s, true, true, "saving"), Some(false));
        assert_eq!(auto_action(&s, true, true, "idle"), Some(false));
        assert_eq!(auto_action(&s, true, false, "saving"), None);
        assert_eq!(auto_action(&s, false, false, "idle"), None);
        // Auto disabled → never switches on.
        s.auto_with_rec = false;
        assert_eq!(auto_action(&s, false, false, "recording"), None);
    }

    #[test]
    fn shape_parse_round_trips() {
        for s in [LightShape::Full, LightShape::Frame, LightShape::Left, LightShape::Right] {
            assert_eq!(LightShape::parse(s.as_str()), Some(s));
        }
        assert_eq!(LightShape::parse("nope"), None);
    }
}
