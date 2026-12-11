//! Persisted settings + live server/device status for the OLED display.

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use super::screen::Screen;
use super::server::HttpServer;
use super::sources::SysSampler;

pub const DEFAULT_PORT: u16 = 8787;

/// The device counts as online while its last poll is younger than this.
pub const ONLINE_WINDOW: Duration = Duration::from_secs(5);

/// Unknown keys (e.g. the old push-era `host`) are ignored on load.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct OledSettings {
    pub enabled: bool,
    pub port: u16,
}

impl Default for OledSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            port: DEFAULT_PORT,
        }
    }
}

impl OledSettings {
    pub fn load(path: &Path) -> Self {
        std::fs::read_to_string(path)
            .ok()
            .and_then(|s| serde_json::from_str::<OledSettings>(&s).ok())
            .map(|mut s| {
                if s.port == 0 {
                    s.port = DEFAULT_PORT;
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

/// Listener health: `listening` iff the server is bound.
#[derive(Debug, Clone, Default)]
pub struct ServerStatus {
    pub listening: bool,
    pub bind_error: Option<String>,
}

/// What we know about the polling device.
#[derive(Debug, Clone, Default)]
pub struct DeviceLink {
    /// Monotonic time of the last poll (drives online/offline).
    pub last_poll: Option<Instant>,
    /// Wall-clock time of the last poll (epoch ms), for the UI.
    pub last_poll_ms: Option<i64>,
    pub ip: Option<String>,
    pub fw: Option<String>,
    /// Latched online flag — flipped only on transitions so `oled:status`
    /// is emitted once per change, not per poll.
    pub online: bool,
    /// Last frame served on `/oled/screen`.
    pub screen: Option<Screen>,
}

impl DeviceLink {
    pub fn is_online(&self, now: Instant) -> bool {
        self.last_poll
            .is_some_and(|t| now.saturating_duration_since(t) < ONLINE_WINDOW)
    }
}

/// A user-sent message Stash serves instead of the composed screen.
#[derive(Debug, Clone, PartialEq)]
pub struct ManualMessage {
    pub screen: Screen,
    pub until: Instant,
}

/// The active manual message, if it hasn't expired yet.
pub fn active_manual(manual: &Option<ManualMessage>, now: Instant) -> Option<&ManualMessage> {
    manual.as_ref().filter(|m| now < m.until)
}

/// Metronome transport as broadcast by the metronome shell on
/// `metronome:status`. Only kept while playing.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct MetronomeLive {
    pub playing: bool,
    pub bpm: u32,
    pub numerator: u8,
    pub denominator: u8,
    /// BPM counts the dotted group (6/8 ♩. = 120), not the written note.
    /// Absent in broadcasts from older shells.
    #[serde(default)]
    pub dotted: bool,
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
    /// The HTTP server. `Some` iff enabled and bound.
    pub server: Mutex<Option<HttpServer>>,
    pub server_status: Mutex<ServerStatus>,
    pub device: Mutex<DeviceLink>,
    pub manual: Mutex<Option<ManualMessage>>,
    /// CPU/RAM/battery for the idle screen, refreshed at most every 10 s.
    pub sys: Mutex<SysSampler>,
    pub metronome: Mutex<Option<MetronomeLive>>,
    pub drums: Mutex<Option<DrumsLive>>,
}

impl OledState {
    pub fn new(settings_path: PathBuf) -> Self {
        Self {
            settings: Mutex::new(OledSettings::load(&settings_path)),
            settings_path,
            server: Mutex::new(None),
            server_status: Mutex::new(ServerStatus::default()),
            device: Mutex::new(DeviceLink::default()),
            manual: Mutex::new(None),
            sys: Mutex::new(SysSampler::new()),
            metronome: Mutex::new(None),
            drums: Mutex::new(None),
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
            port: 9000,
        };
        s.save(&p).unwrap();
        assert_eq!(OledSettings::load(&p), s);
        // Push-era file: `host` is ignored, port falls back to default.
        std::fs::write(&p, r#"{"enabled":true,"host":"stash-oled.local"}"#).unwrap();
        assert_eq!(
            OledSettings::load(&p),
            OledSettings {
                enabled: true,
                port: DEFAULT_PORT
            }
        );
        std::fs::write(&p, r#"{"enabled":false,"port":0}"#).unwrap();
        assert_eq!(OledSettings::load(&p).port, DEFAULT_PORT);
        std::fs::remove_file(&p).ok();
    }

    #[test]
    fn manual_message_expires() {
        let now = Instant::now();
        let m = Some(ManualMessage {
            screen: Screen {
                title: "T".into(),
                text: "x".into(),
                progress: None,
            },
            until: now + Duration::from_secs(15),
        });
        assert!(active_manual(&m, now).is_some());
        assert!(active_manual(&m, now + Duration::from_secs(15)).is_none());
        assert!(active_manual(&None, now).is_none());
    }

    #[test]
    fn online_window() {
        let now = Instant::now();
        let mut d = DeviceLink::default();
        assert!(!d.is_online(now));
        d.last_poll = Some(now);
        assert!(d.is_online(now + Duration::from_secs(4)));
        assert!(!d.is_online(now + ONLINE_WINDOW));
    }
}
