//! Live status on a small ESP32 + 128x32 OLED over Wi-Fi (HTTP, pull).
//!
//! While enabled, Stash listens on `0.0.0.0:<port>` (default 8787) and
//! the device polls `GET /oled/screen` ~1/s. Each poll gets a frame
//! composed from what Stash is doing (Pomodoro → Metronome → Drums →
//! Music → clock + CPU/RAM), or the active manual message
//! (`/oled <text>`, the `oled_control` tool, Settings → Send test), whose
//! hold Stash owns. Pull, not push: macOS Local Network privacy blocks
//! Stash's outgoing LAN connections but not inbound ones.

pub mod agent;
pub mod commands;
pub mod driver;
pub mod screen;
pub mod server;
pub mod sources;
pub mod state;

pub use state::OledState;
