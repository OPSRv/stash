//! Tauri commands for the Light panel, the floating camera preview's light
//! button and the light windows themselves. Window work never runs on the
//! main thread (it waits on `run_on_main_thread`), hence `spawn_blocking`.

use tauri::AppHandle;

use super::{LightDisplay, LightPatch, LightSnapshot, LightState, WindowConfig};

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn light_displays(app: AppHandle) -> Result<Vec<LightDisplay>, String> {
    blocking(move || Ok(super::list_displays(&app))).await
}

#[tauri::command]
pub fn light_get(state: tauri::State<'_, LightState>) -> LightSnapshot {
    state.snapshot()
}

#[tauri::command]
pub async fn light_set(app: AppHandle, patch: LightPatch) -> Result<LightSnapshot, String> {
    blocking(move || super::update(&app, &patch)).await
}

#[tauri::command]
pub async fn light_on(app: AppHandle) -> Result<LightSnapshot, String> {
    blocking(move || super::set_on(&app, true, false)).await
}

#[tauri::command]
pub async fn light_off(app: AppHandle) -> Result<LightSnapshot, String> {
    blocking(move || super::set_on(&app, false, false)).await
}

#[tauri::command]
pub async fn light_toggle(app: AppHandle) -> Result<LightSnapshot, String> {
    blocking(move || super::toggle(&app)).await
}

/// What the calling light window should paint (a freshly loaded page pulls
/// this; later changes arrive as `light:config` events).
#[tauri::command]
pub fn light_window_config(window: tauri::WebviewWindow, state: tauri::State<'_, LightState>) -> Option<WindowConfig> {
    state.window_config(window.label())
}
