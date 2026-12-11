//! The `light-<display id>` windows.
//!
//! Each is a borderless, transparent, click-through non-activating NSPanel
//! sized to its display's full frame (menu bar included), at
//! `window_level::LIGHT` (NSStatusWindowLevel — above the menu bar, below
//! the floating camera preview and the popup), joining every Space and
//! showing over fullscreen apps. Built on first use with
//! `WebviewWindowBuilder`, then only hidden / shown: `tauri-nspanel` keeps a
//! label-keyed panel store, and a close → rebuild cycle would leave a stale
//! handle behind (same rule as `camera-float`).
//!
//! The page (`light.html`) is a few lines of plain TS that paints the rects
//! it is sent over [`CONFIG_EVENT`] (or pulls with `light_window_config`).

use std::time::Duration;

use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

use crate::platform::displays::ActiveDisplay;

pub const LABEL_PREFIX: &str = "light-";
pub const CONFIG_EVENT: &str = "light:config";

pub fn label(display_id: u32) -> String {
    format!("{LABEL_PREFIX}{display_id}")
}

/// Labels of every light window built so far.
pub fn built_labels(app: &AppHandle) -> Vec<String> {
    app.webview_windows().into_keys().filter(|l| l.starts_with(LABEL_PREFIX)).collect()
}

/// Run `f` on the main thread and wait for it (bounded). Never call from
/// the main thread — light operations always run on a worker.
fn on_main<T: Send + 'static>(app: &AppHandle, f: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    let (tx, rx) = std::sync::mpsc::channel();
    app.run_on_main_thread(move || {
        let _ = tx.send(f());
    })
    .ok()?;
    rx.recv_timeout(Duration::from_secs(2)).ok()
}

/// Build (once) the window for `display_id`.
pub fn ensure(app: &AppHandle, display_id: u32) -> Result<(), String> {
    let label = label(display_id);
    if app.get_webview_window(&label).is_some() {
        return Ok(());
    }
    let win = WebviewWindowBuilder::new(app, &label, WebviewUrl::App("light.html".into()))
        .title("Stash Light")
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .resizable(false)
        .skip_taskbar(true)
        .visible_on_all_workspaces(true)
        .visible(false)
        .focused(false)
        .build()
        .map_err(|e| format!("light window: {e}"))?;

    #[cfg(target_os = "macos")]
    {
        match on_main(app, move || convert_to_panel(&win)) {
            Some(Err(e)) => tracing::warn!(error = %e, "nspanel: light conversion failed"),
            None => tracing::warn!("nspanel: light conversion timed out"),
            Some(Ok(())) => {}
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = win;
    Ok(())
}

#[cfg(target_os = "macos")]
fn convert_to_panel(win: &tauri::WebviewWindow) -> Result<(), String> {
    use tauri_nspanel::{
        objc2_app_kit::{NSWindowCollectionBehavior, NSWindowStyleMask},
        tauri_panel, WebviewWindowExt,
    };

    tauri_panel! {
        panel!(LightPanel {
            config: {
                can_become_key_window: false,
                can_become_main_window: false,
                is_floating_panel: true
            }
        })
    }

    let panel = win.to_panel::<LightPanel>().map_err(|e| format!("to_panel: {e:?}"))?;
    panel.set_style_mask(
        NSWindowStyleMask::Borderless
            .union(NSWindowStyleMask::FullSizeContentView)
            .union(NSWindowStyleMask::NonactivatingPanel),
    );
    panel.set_collection_behavior(
        NSWindowCollectionBehavior::CanJoinAllSpaces
            .union(NSWindowCollectionBehavior::FullScreenAuxiliary)
            .union(NSWindowCollectionBehavior::Stationary)
            .union(NSWindowCollectionBehavior::IgnoresCycle),
    );
    panel.set_floating_panel(true);
    // After `set_floating_panel`, which resets the level to floating.
    panel.set_level(crate::platform::window_level::LIGHT);
    panel.set_hides_on_deactivate(false);
    panel.set_has_shadow(false);
    panel.set_opaque(false);
    // Click-through: the light never intercepts the mouse.
    panel.set_ignores_mouse_events(true);
    Ok(())
}

/// Cover `d`'s whole frame and order the window in without taking key.
pub fn place_and_show(app: &AppHandle, label: &str, d: &ActiveDisplay) {
    #[cfg(target_os = "macos")]
    {
        let app2 = app.clone();
        let label = label.to_string();
        let (x, y, w, h) = (d.x, d.y, d.width, d.height);
        let main_h = crate::platform::displays::main_display_height();
        on_main(app, move || {
            use tauri_nspanel::{objc2::msg_send, ManagerExt, NSPoint, NSRect, NSSize};
            let Ok(panel) = app2.get_webview_panel(&label) else { return };
            // CoreGraphics space is top-left / y-down; AppKit's is
            // bottom-left / y-up, both anchored on the main display.
            let frame = NSRect::new(NSPoint::new(x, main_h - (y + h)), NSSize::new(w, h));
            let ns = panel.as_panel();
            unsafe {
                let _: () = msg_send![ns, setFrame: frame, display: true];
            }
            panel.show();
        });
    }
    #[cfg(not(target_os = "macos"))]
    if let Some(win) = app.get_webview_window(label) {
        let _ = win.set_position(tauri::LogicalPosition::new(d.x, d.y));
        let _ = win.set_size(tauri::LogicalSize::new(d.width, d.height));
        let _ = win.show();
    }
}

pub fn hide(app: &AppHandle, label: &str) {
    #[cfg(target_os = "macos")]
    {
        let app2 = app.clone();
        let label = label.to_string();
        on_main(app, move || {
            use tauri_nspanel::ManagerExt;
            if let Ok(panel) = app2.get_webview_panel(&label) {
                panel.hide();
            } else if let Some(w) = app2.get_webview_window(&label) {
                let _ = w.hide();
            }
        });
    }
    #[cfg(not(target_os = "macos"))]
    if let Some(w) = app.get_webview_window(label) {
        let _ = w.hide();
    }
}
