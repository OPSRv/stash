//! Persisted settings + live link status for the OLED status display.

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::async_runtime::JoinHandle;

use super::resolve::Ipv4Resolver;
use super::screen::Screen;

pub const DEFAULT_HOST: &str = "stash-oled.local";

/// Whole request budget (DNS + connect + response). The device sits on
/// the LAN, so anything slower than this is effectively "offline".
pub const HTTP_TIMEOUT: Duration = Duration::from_millis(1500);

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct OledSettings {
    pub enabled: bool,
    pub host: String,
}

impl Default for OledSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            host: DEFAULT_HOST.into(),
        }
    }
}

impl OledSettings {
    pub fn load(path: &Path) -> Self {
        std::fs::read_to_string(path)
            .ok()
            .and_then(|s| serde_json::from_str::<OledSettings>(&s).ok())
            .map(|mut s| {
                if s.host.trim().is_empty() {
                    s.host = DEFAULT_HOST.into();
                }
                s
            })
            .unwrap_or_default()
    }

    pub fn save(&self, path: &Path) -> Result<(), String> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let json = serde_json::to_string_pretty(self).map_err(|e| e.to_string())?;
        std::fs::write(path, json).map_err(|e| e.to_string())
    }
}

/// `GET /api/info` payload. Every field is optional so a firmware that
/// adds/drops keys never breaks the status card.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct DeviceInfo {
    pub name: Option<String>,
    pub fw: Option<String>,
    pub ip: Option<String>,
    pub rssi: Option<i32>,
    pub uptime: Option<u64>,
}

/// Connection health, updated by the push loop and manual sends.
#[derive(Debug, Clone, Default)]
pub struct LinkStatus {
    pub connected: bool,
    pub last_error: Option<String>,
    pub last_ok_ms: Option<i64>,
    pub device: Option<DeviceInfo>,
    pub screen: Option<Screen>,
}

/// Metronome transport as broadcast by the metronome shell on
/// `metronome:status`. Only kept while playing.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct MetronomeLive {
    pub playing: bool,
    pub bpm: u32,
    pub numerator: u8,
    pub denominator: u8,
}

/// Drum machine transport as broadcast by the drums shell on
/// `drums:status`. `preset` is a human label (genre name) or null.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct DrumsLive {
    pub playing: bool,
    pub bpm: u32,
    #[serde(default)]
    pub preset: Option<String>,
}

pub struct OledState {
    pub settings: Mutex<OledSettings>,
    pub settings_path: PathBuf,
    pub link: Mutex<LinkStatus>,
    /// The push loop. `Some` iff the display is enabled.
    pub task: Mutex<Option<JoinHandle<()>>>,
    pub metronome: Mutex<Option<MetronomeLive>>,
    pub drums: Mutex<Option<DrumsLive>>,
    pub client: reqwest::Client,
    /// IPv4-only cached resolver behind `client` (see `resolve.rs`).
    pub resolver: std::sync::Arc<Ipv4Resolver>,
}

impl OledState {
    pub fn new(settings_path: PathBuf) -> Self {
        let resolver = std::sync::Arc::new(Ipv4Resolver::default());
        let client = reqwest::Client::builder()
            .dns_resolver(std::sync::Arc::clone(&resolver))
            .timeout(HTTP_TIMEOUT)
            .connect_timeout(HTTP_TIMEOUT)
            // LAN device: a system HTTP proxy would only get in the way.
            .no_proxy()
            .build()
            .unwrap_or_default();
        Self {
            settings: Mutex::new(OledSettings::load(&settings_path)),
            settings_path,
            link: Mutex::new(LinkStatus::default()),
            task: Mutex::new(None),
            metronome: Mutex::new(None),
            drums: Mutex::new(None),
            client,
            resolver,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_round_trip_and_defaults() {
        let p = std::env::temp_dir().join(format!("stash-oled-{}.json", std::process::id()));
        std::fs::remove_file(&p).ok();
        assert_eq!(OledSettings::load(&p), OledSettings::default());
        let s = OledSettings {
            enabled: true,
            host: "192.168.1.50".into(),
        };
        s.save(&p).unwrap();
        assert_eq!(OledSettings::load(&p), s);
        std::fs::write(&p, r#"{"enabled":true,"host":"  "}"#).unwrap();
        assert_eq!(OledSettings::load(&p).host, DEFAULT_HOST);
        std::fs::remove_file(&p).ok();
    }
}
