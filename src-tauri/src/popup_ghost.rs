//! Keep the popup *alive but invisible* while a recording is in flight.
//!
//! Why: the Recorder captures inside the popup's WKWebView (MediaRecorder,
//! WebAudio graph, rAF clock, chunk writes over IPC). When AppKit orders a
//! window out (`orderOut:` — what `win.hide()` does), WebKit treats the page
//! as hidden and is free to throttle timers / rAF and suspend media work. A
//! take recorded while the user hid the popup (blur auto-hide, ⌘⇧V, the
//! floating camera preview's own clicks) could then end up with gaps.
//!
//! The safe default: while capture is active, every "hide the popup" request
//! turns the panel into a ghost instead — alpha 0, ignores mouse events, not
//! key — so it stays ordered in (the page stays "visible" to WebKit) but the
//! user can neither see nor accidentally click it. Showing the popup again
//! (toggle hotkey, tray, "Show Stash") brings it back to alpha 1. When capture
//! ends (`set_capture_active(false)` from the Recorder after the take is
//! saved) a ghosted popup is hidden for real, so the end state matches what
//! the user asked for.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use tauri::{AppHandle, Manager};

const POPUP_LABEL: &str = "popup";

/// How long a ghost raised for a float-initiated start waits for the
/// Recorder to report capture before giving up (permission prompt, error).
const START_WATCHDOG: Duration = Duration::from_secs(10);

#[derive(Default)]
pub struct PopupGhost {
    /// The Recorder is counting in / recording / saving a take.
    capture_active: AtomicBool,
    /// The popup is currently ordered in at alpha 0 (logically hidden).
    ghosted: AtomicBool,
    /// Bumped on every ghost so a stale watchdog can tell it lost the race.
    generation: AtomicU64,
}

fn state(app: &AppHandle) -> Option<tauri::State<'_, PopupGhost>> {
    app.try_state::<PopupGhost>()
}

/// True while the popup is logically hidden but kept alive at alpha 0.
pub fn is_ghosted(app: &AppHandle) -> bool {
    state(app).is_some_and(|s| s.ghosted.load(Ordering::SeqCst))
}

/// Capture in flight (as last reported by the Recorder).
pub fn capture_active(app: &AppHandle) -> bool {
    state(app).is_some_and(|s| s.capture_active.load(Ordering::SeqCst))
}

/// Hide the popup — or ghost it while a recording is in flight. Every
/// "dismiss the popup" path (blur, ⌘⇧V, tray click, Esc) goes through here.
pub fn hide(app: &AppHandle, win: &tauri::Window) {
    if capture_active(app) {
        ghost(app, false);
    } else {
        let _ = win.hide();
    }
}

/// Is the popup visibly on screen (ordered in and not a ghost)?
pub fn is_shown(app: &AppHandle, win: &tauri::Window) -> bool {
    win.is_visible().unwrap_or(false) && !is_ghosted(app)
}

/// Undo a ghost so a following `show()` + `set_focus()` makes the popup
/// usable again. No-op when the popup isn't ghosted. Called from
/// `position_popup`, which every show path runs first.
pub fn reveal(app: &AppHandle) {
    let Some(s) = state(app) else { return };
    if !s.ghosted.swap(false, Ordering::SeqCst) {
        return;
    }
    set_ghost_appearance(app, false);
}

/// The Recorder reports capture start / end (count-in, recording and the
/// save drain all count as active). Ending capture finishes a deferred hide.
pub fn set_capture_active(app: &AppHandle, active: bool) {
    let Some(s) = state(app) else { return };
    s.capture_active.store(active, Ordering::SeqCst);
    if !active && s.ghosted.swap(false, Ordering::SeqCst) {
        finish_hide(app);
    }
}

/// A take is being started from outside the popup (floating camera preview)
/// while the popup is ordered out: raise it as a ghost first so the capture
/// starts in a page WebKit considers visible. If the Recorder never reports
/// capture (error, denied permission) the ghost is dropped after a timeout.
pub fn ghost_for_remote_start(app: &AppHandle) {
    let Some(win) = crate::resolve_popup(app) else { return };
    if win.is_visible().unwrap_or(false) {
        return; // visible or already a ghost — capture runs in a live page
    }
    ghost(app, true);
    let Some(s) = state(app) else { return };
    let gen = s.generation.load(Ordering::SeqCst);
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(START_WATCHDOG);
        let Some(s) = state(&app) else { return };
        if s.generation.load(Ordering::SeqCst) == gen
            && !s.capture_active.load(Ordering::SeqCst)
            && s.ghosted.swap(false, Ordering::SeqCst)
        {
            finish_hide(&app);
        }
    });
}

/// Turn the popup into a ghost. `order_in` also orders it front (for a
/// popup that was hidden); otherwise it stays where it is.
fn ghost(app: &AppHandle, order_in: bool) {
    let Some(s) = state(app) else { return };
    s.generation.fetch_add(1, Ordering::SeqCst);
    let was = s.ghosted.swap(true, Ordering::SeqCst);
    if was && !order_in {
        return; // idempotent: blur after our own resignKey lands here
    }
    set_ghost_appearance(app, true);
    if order_in {
        #[cfg(target_os = "macos")]
        {
            let app2 = app.clone();
            let _ = app.run_on_main_thread(move || {
                use tauri_nspanel::ManagerExt;
                if let Ok(panel) = app2.get_webview_panel(POPUP_LABEL) {
                    // Front without key: the user's app keeps focus.
                    panel.order_front_regardless();
                }
            });
        }
    }
}

/// Order the popup out for real, then restore its normal appearance (in
/// that order so it never flashes back at alpha 1).
fn finish_hide(app: &AppHandle) {
    if let Some(win) = crate::resolve_popup(app) {
        let _ = win.hide();
    }
    set_ghost_appearance(app, false);
}

#[cfg(target_os = "macos")]
fn set_ghost_appearance(app: &AppHandle, ghost: bool) {
    let app2 = app.clone();
    // AppKit calls must run on the main thread; blur / shortcut handlers
    // already are, timers and commands may not be.
    let _ = app.run_on_main_thread(move || {
        use tauri_nspanel::ManagerExt;
        let Ok(panel) = app2.get_webview_panel(POPUP_LABEL) else { return };
        panel.set_ignores_mouse_events(ghost);
        panel.set_alpha_value(if ghost { 0.0 } else { 1.0 });
        if ghost {
            // Drop key status so keystrokes don't land in an invisible page.
            panel.resign_key_window();
        }
    });
}

#[cfg(not(target_os = "macos"))]
fn set_ghost_appearance(app: &AppHandle, ghost: bool) {
    // No ghost support off macOS: fall back to a plain hide.
    if ghost {
        if let Some(win) = crate::resolve_popup(app) {
            let _ = win.hide();
        }
    }
}
