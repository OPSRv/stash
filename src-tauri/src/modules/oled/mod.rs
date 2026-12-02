//! Live status on a small ESP32 + 128x32 OLED over Wi-Fi (HTTP).
//!
//! While enabled, a background loop composes one frame per second from
//! what Stash is doing (Pomodoro → Metronome → Drums → Music → clock +
//! CPU/RAM) and POSTs it to `http://<host>/api/display` when it changes
//! or every few seconds as a heartbeat. `/oled <text>` and the
//! `oled_control` tool push a manual message with a hold.

pub mod agent;
pub mod commands;
pub mod driver;
pub mod resolve;
pub mod screen;
pub mod sources;
pub mod state;

pub use state::OledState;
