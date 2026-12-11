//! CoreGraphics + DisplayServices display FFI shared by the `system`
//! (display management) and `light` (screen fill light) modules.
//!
//! `DisplayServices.framework` is private but present on every macOS 10.15+;
//! BetterDisplay / MonitorControl rely on it. It is linked (not `dlopen`ed)
//! because the app has always linked it for the System tab's brightness
//! slider — `build.rs` adds the PrivateFrameworks search path. Per-display
//! support is still probed at runtime (`can_change_brightness`), and callers
//! treat `false` as "no brightness control here" (external monitors without
//! DDC, some USB-C hubs).

use std::process::Command;

#[cfg(target_os = "macos")]
pub mod ffi {
    pub type CGDirectDisplayID = u32;

    pub type CGDisplayConfigRef = *mut core::ffi::c_void;

    #[repr(C)]
    #[derive(Debug, Clone, Copy, Default)]
    pub struct CGPoint {
        pub x: f64,
        pub y: f64,
    }

    #[repr(C)]
    #[derive(Debug, Clone, Copy, Default)]
    pub struct CGSize {
        pub width: f64,
        pub height: f64,
    }

    #[repr(C)]
    #[derive(Debug, Clone, Copy, Default)]
    pub struct CGRect {
        pub origin: CGPoint,
        pub size: CGSize,
    }

    /// Fed to `CGCompleteDisplayConfiguration`. `Permanently` keeps the
    /// change across reboot; `ForSession` keeps it until logout — we use
    /// SessionOnly so a user who mistakenly hides a display can reboot and
    /// get it back.
    pub const K_CG_CONFIGURE_FOR_SESSION: i32 = 1;
    pub const K_CG_NULL_DIRECT_DISPLAY: CGDirectDisplayID = 0;

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        /// Unlike `CGGetActiveDisplayList`, this also reports displays that
        /// are currently mirror-slaves — which is exactly the state we put
        /// a display in when the user "disables" it. Without this, a
        /// disabled display would vanish from our UI and there'd be no way
        /// to re-enable it. Matches what System Settings > Displays does.
        pub fn CGGetOnlineDisplayList(
            max_displays: u32,
            online_displays: *mut CGDirectDisplayID,
            display_count: *mut u32,
        ) -> i32;
        /// Displays that are drawable right now (asleep / mirrored-away
        /// panels excluded).
        pub fn CGGetActiveDisplayList(
            max_displays: u32,
            active_displays: *mut CGDirectDisplayID,
            display_count: *mut u32,
        ) -> i32;
        pub fn CGMainDisplayID() -> CGDirectDisplayID;
        pub fn CGDisplayIsMain(display: CGDirectDisplayID) -> u32;
        pub fn CGDisplayIsBuiltin(display: CGDirectDisplayID) -> u32;
        pub fn CGDisplayPixelsHigh(display: CGDirectDisplayID) -> usize;
        pub fn CGDisplayPixelsWide(display: CGDirectDisplayID) -> usize;
        /// Global desktop frame in points, origin at the main display's
        /// top-left corner, y growing downwards.
        pub fn CGDisplayBounds(display: CGDirectDisplayID) -> CGRect;
        pub fn CGDisplayVendorNumber(display: CGDirectDisplayID) -> u32;
        pub fn CGDisplayModelNumber(display: CGDirectDisplayID) -> u32;
        pub fn CGDisplayMirrorsDisplay(display: CGDirectDisplayID) -> CGDirectDisplayID;
        pub fn CGBeginDisplayConfiguration(config: *mut CGDisplayConfigRef) -> i32;
        pub fn CGConfigureDisplayMirrorOfDisplay(
            config: CGDisplayConfigRef,
            display: CGDirectDisplayID,
            master: CGDirectDisplayID,
        ) -> i32;
        pub fn CGConfigureDisplayOrigin(
            config: CGDisplayConfigRef,
            display: CGDirectDisplayID,
            x: i32,
            y: i32,
        ) -> i32;
        pub fn CGCompleteDisplayConfiguration(config: CGDisplayConfigRef, option: i32) -> i32;
        pub fn CGCancelDisplayConfiguration(config: CGDisplayConfigRef) -> i32;
    }

    #[link(name = "DisplayServices", kind = "framework")]
    extern "C" {
        pub fn DisplayServicesGetBrightness(
            display: CGDirectDisplayID,
            brightness: *mut f32,
        ) -> i32;
        pub fn DisplayServicesSetBrightness(display: CGDirectDisplayID, brightness: f32) -> i32;
        pub fn DisplayServicesCanChangeBrightness(display: CGDirectDisplayID) -> bool;
    }
}

/// A drawable display: CoreGraphics id + its desktop frame in points
/// (top-left origin, like `CGDisplayBounds`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ActiveDisplay {
    pub id: u32,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub is_main: bool,
    pub is_builtin: bool,
    pub vendor_id: u32,
    pub model_id: u32,
}

/// Active, non-mirrored displays with their frames.
#[cfg(target_os = "macos")]
pub fn active_displays() -> Vec<ActiveDisplay> {
    use ffi::*;
    let mut ids: [CGDirectDisplayID; 16] = [0; 16];
    let mut count: u32 = 0;
    if unsafe { CGGetActiveDisplayList(16, ids.as_mut_ptr(), &mut count) } != 0 {
        return Vec::new();
    }
    ids[..count as usize]
        .iter()
        .filter(|&&id| unsafe { CGDisplayMirrorsDisplay(id) } == K_CG_NULL_DIRECT_DISPLAY)
        .map(|&id| {
            let r = unsafe { CGDisplayBounds(id) };
            ActiveDisplay {
                id,
                x: r.origin.x,
                y: r.origin.y,
                width: r.size.width,
                height: r.size.height,
                is_main: unsafe { CGDisplayIsMain(id) } != 0,
                is_builtin: unsafe { CGDisplayIsBuiltin(id) } != 0,
                vendor_id: unsafe { CGDisplayVendorNumber(id) },
                model_id: unsafe { CGDisplayModelNumber(id) },
            }
        })
        .collect()
}

#[cfg(not(target_os = "macos"))]
pub fn active_displays() -> Vec<ActiveDisplay> {
    Vec::new()
}

/// Height (points) of the main display — the reference for converting the
/// top-left CoreGraphics desktop space to AppKit's bottom-left one.
#[cfg(target_os = "macos")]
pub fn main_display_height() -> f64 {
    unsafe { ffi::CGDisplayBounds(ffi::CGMainDisplayID()).size.height }
}

#[cfg(not(target_os = "macos"))]
pub fn main_display_height() -> f64 {
    0.0
}

/// Can DisplayServices drive this display's backlight?
#[cfg(target_os = "macos")]
pub fn can_change_brightness(id: u32) -> bool {
    unsafe { ffi::DisplayServicesCanChangeBrightness(id) }
}

#[cfg(not(target_os = "macos"))]
pub fn can_change_brightness(_id: u32) -> bool {
    false
}

/// Current DisplayServices brightness (0..1), `None` when unsupported.
#[cfg(target_os = "macos")]
pub fn get_brightness(id: u32) -> Option<f32> {
    if !can_change_brightness(id) {
        return None;
    }
    let mut b: f32 = 0.0;
    (unsafe { ffi::DisplayServicesGetBrightness(id, &mut b) } == 0).then(|| b.clamp(0.0, 1.0))
}

#[cfg(not(target_os = "macos"))]
pub fn get_brightness(_id: u32) -> Option<f32> {
    None
}

/// Set DisplayServices brightness (0..1). `false` when unsupported / failed.
#[cfg(target_os = "macos")]
pub fn set_brightness(id: u32, value: f32) -> bool {
    can_change_brightness(id)
        && unsafe { ffi::DisplayServicesSetBrightness(id, value.clamp(0.0, 1.0)) } == 0
}

#[cfg(not(target_os = "macos"))]
pub fn set_brightness(_id: u32, _value: f32) -> bool {
    false
}

/// Human display names from `system_profiler` as `(vendor_id, model_id,
/// name)`. Slow-ish (100–300 ms) — call off the UI thread.
pub fn profiler_names() -> Vec<(u32, u32, String)> {
    let out = match Command::new("system_profiler").args(["SPDisplaysDataType", "-json"]).output() {
        Ok(o) if o.status.success() => o,
        _ => return Vec::new(),
    };
    parse_profiler_names(&String::from_utf8_lossy(&out.stdout))
}

/// `system_profiler` exposes vendor / product ids as hex strings with a 0x
/// prefix; canonicalise to u32.
pub fn parse_profiler_names(json: &str) -> Vec<(u32, u32, String)> {
    let Ok(root) = serde_json::from_str::<serde_json::Value>(json) else {
        return Vec::new();
    };
    let hex = |d: &serde_json::Value, key: &str| {
        d.get(key)
            .and_then(|v| v.as_str())
            .and_then(|s| u32::from_str_radix(s.trim_start_matches("0x"), 16).ok())
            .unwrap_or(0)
    };
    let mut named = Vec::new();
    for gpu in root.get("SPDisplaysDataType").and_then(|v| v.as_array()).into_iter().flatten() {
        for d in gpu.get("spdisplays_ndrvs").and_then(|v| v.as_array()).into_iter().flatten() {
            let name = d.get("_name").and_then(|v| v.as_str()).unwrap_or("");
            if !name.is_empty() {
                named.push((
                    hex(d, "_spdisplays_display-vendor-id"),
                    hex(d, "_spdisplays_display-product-id"),
                    name.to_string(),
                ));
            }
        }
    }
    named
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_profiler_names() {
        let json = r#"{"SPDisplaysDataType":[{"spdisplays_ndrvs":[
            {"_name":"Color LCD","_spdisplays_display-vendor-id":"0x610","_spdisplays_display-product-id":"0xa04f"},
            {"_name":"","_spdisplays_display-vendor-id":"0x1"},
            {"_name":"DELL U2720Q"}
        ]}]}"#;
        assert_eq!(
            parse_profiler_names(json),
            vec![(0x610, 0xa04f, "Color LCD".to_string()), (0, 0, "DELL U2720Q".to_string())]
        );
        assert!(parse_profiler_names("nope").is_empty());
    }
}
