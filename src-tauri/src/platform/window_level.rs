//! Window-level ordering between the popup, the floating camera preview and
//! the screen fill-light windows.
//!
//! ```text
//!   ABOVE_LIGHT (26)  camera-float (always) · popup while the light is on
//!   LIGHT       (25)  light-<display> windows (= NSStatusWindowLevel, above
//!                     the menu bar at 24) · pinned popup otherwise
//!   FLOATING     (3)  popup (unpinned)
//! ```
//!
//! The light covers the menu bar and every app (fullscreen ones included),
//! but the preview you frame yourself with — and the Stash popup you control
//! the light from — must stay visible above it.

use std::sync::atomic::{AtomicBool, Ordering};

use tauri::AppHandle;

/// `NSFloatingWindowLevel`.
pub const FLOATING: i64 = 3;
/// `NSStatusWindowLevel` — one above the menu bar (`NSMainMenuWindowLevel`).
pub const STATUS: i64 = 25;
/// Fill-light windows.
pub const LIGHT: i64 = STATUS;
/// Windows that must stay visible over the light.
pub const ABOVE_LIGHT: i64 = LIGHT + 1;

const POPUP_LABEL: &str = "popup";

static POPUP_PINNED: AtomicBool = AtomicBool::new(false);
static LIGHT_ACTIVE: AtomicBool = AtomicBool::new(false);

/// Level the popup should sit at.
pub fn popup_level(pinned: bool, light_active: bool) -> i64 {
    if light_active {
        ABOVE_LIGHT
    } else if pinned {
        STATUS
    } else {
        FLOATING
    }
}

/// The popup's pin toggled (`set_popup_pinned`).
pub fn set_popup_pinned(app: &AppHandle, pinned: bool) {
    POPUP_PINNED.store(pinned, Ordering::SeqCst);
    apply_popup_level(app);
}

/// Light windows shown / hidden.
pub fn set_light_active(app: &AppHandle, active: bool) {
    if LIGHT_ACTIVE.swap(active, Ordering::SeqCst) != active {
        apply_popup_level(app);
    }
}

#[cfg(target_os = "macos")]
fn apply_popup_level(app: &AppHandle) {
    let level = popup_level(POPUP_PINNED.load(Ordering::SeqCst), LIGHT_ACTIVE.load(Ordering::SeqCst));
    let app2 = app.clone();
    // AppKit calls belong on the main thread; `run_on_main_thread` runs
    // inline-queued when we're already there.
    let _ = app.run_on_main_thread(move || {
        use tauri_nspanel::ManagerExt;
        if let Ok(panel) = app2.get_webview_panel(POPUP_LABEL) {
            panel.set_level(level);
            // AppKit can reset this when the level changes; a pinned popup
            // must survive the user switching apps.
            panel.set_hides_on_deactivate(false);
        }
    });
}

#[cfg(not(target_os = "macos"))]
fn apply_popup_level(_app: &AppHandle) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn popup_sits_above_the_light_while_it_is_on() {
        assert_eq!(popup_level(false, false), FLOATING);
        assert_eq!(popup_level(true, false), STATUS);
        assert_eq!(popup_level(false, true), ABOVE_LIGHT);
        assert_eq!(popup_level(true, true), ABOVE_LIGHT);
        const { assert!(LIGHT > 24, "the light must cover the menu bar") };
        const { assert!(ABOVE_LIGHT > LIGHT) };
    }
}
