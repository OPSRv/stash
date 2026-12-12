//! Wire protocol: one JSON object per line.
//!
//! stdin  → `{"id": 7, "cmd": "set_chain", ...}`
//! stdout → `{"id": 7, "ok": true, "result": {...}}` | `{"id": 7, "ok": false, "error": "..."}`
//! stdout → `{"event": "meter", ...}` (unsolicited)
//!
//! Every write goes through [`send`], which holds the stdout lock for the whole
//! line so events from the meter thread never interleave with replies.

use std::io::Write;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Channel {
    #[default]
    Stereo,
    Left,
    Right,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Format {
    Vst3,
    Au,
}

/// Identifies one plugin in a chain. `key` is stable across edits so a
/// reorder / re-send keeps the live instance (and its unsaved GUI tweaks).
#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct SlotSpec {
    pub key: String,
    pub format: Format,
    /// VST3: bundle path. AU: unused.
    #[serde(default)]
    pub path: String,
    /// VST3: class id (32 hex chars). AU: `TYPE-SUBTYPE-MANUF` (4CCs as hex).
    pub uid: String,
    #[serde(default)]
    pub name: String,
    /// Opaque saved state (base64), as returned by `get_states`.
    #[serde(default)]
    pub state: Option<String>,
    #[serde(default)]
    pub bypass: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct StartArgs {
    pub input: Option<String>,
    pub output: Option<String>,
    #[serde(default)]
    pub channel: Channel,
    pub buffer: Option<u32>,
    #[serde(default = "yes")]
    pub monitor: bool,
    #[serde(default = "unity")]
    pub monitor_gain: f32,
    #[serde(default = "unity")]
    pub input_gain: f32,
}

fn yes() -> bool {
    true
}
fn unity() -> f32 {
    1.0
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "cmd", rename_all = "snake_case")]
pub enum Command {
    Ping,
    Scan {
        #[serde(default)]
        extra_paths: Vec<String>,
    },
    Devices,
    Start(StartArgs),
    Stop,
    Configure {
        monitor: Option<bool>,
        monitor_gain: Option<f32>,
        input_gain: Option<f32>,
        channel: Option<Channel>,
    },
    SetChain {
        slots: Vec<SlotSpec>,
    },
    Bypass {
        key: String,
        on: bool,
    },
    OpenEditor {
        key: String,
    },
    CloseEditor {
        key: String,
    },
    GetStates,
    Params {
        key: String,
    },
    SetParam {
        key: String,
        id: u32,
        /// Normalized 0..1.
        value: f64,
    },
    Tempo {
        bpm: f64,
    },
    RecordStart {
        path: String,
    },
    RecordStop,
    /// Play a WAV through the chain to an output only (take-editor track FX).
    AuditionStart(crate::audition::AuditionArgs),
    AuditionStop,
    Quit,
}

#[derive(Debug, Deserialize)]
pub struct Request {
    pub id: u64,
    #[serde(flatten)]
    pub cmd: Command,
}

pub fn send(v: &Value) {
    let stdout = std::io::stdout();
    let mut out = stdout.lock();
    let _ = serde_json::to_writer(&mut out, v);
    let _ = out.write_all(b"\n");
    let _ = out.flush();
}

pub fn reply(id: u64, res: Result<Value, String>) {
    send(&match res {
        Ok(result) => json!({ "id": id, "ok": true, "result": result }),
        Err(error) => json!({ "id": id, "ok": false, "error": error }),
    });
}

pub fn event(name: &str, mut payload: Value) {
    if let Value::Object(ref mut m) = payload {
        m.insert("event".into(), Value::String(name.into()));
        send(&payload);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_flattened_commands() {
        let r: Request = serde_json::from_str(
            r#"{"id":3,"cmd":"set_chain","slots":[{"key":"a","format":"vst3","path":"/p.vst3","uid":"00"}]}"#,
        )
        .unwrap();
        assert_eq!(r.id, 3);
        match r.cmd {
            Command::SetChain { slots } => {
                assert_eq!(slots[0].format, Format::Vst3);
                assert!(!slots[0].bypass);
            }
            _ => panic!(),
        }
        let r: Request =
            serde_json::from_str(r#"{"id":4,"cmd":"start","channel":"left"}"#).unwrap();
        match r.cmd {
            Command::Start(a) => {
                assert_eq!(a.channel, Channel::Left);
                assert!(a.monitor);
                assert_eq!(a.input_gain, 1.0);
            }
            _ => panic!(),
        }
        let r: Request = serde_json::from_str(r#"{"id":5,"cmd":"get_states"}"#).unwrap();
        assert!(matches!(r.cmd, Command::GetStates));
        let r: Request = serde_json::from_str(
            r#"{"id":6,"cmd":"audition_start","path":"/t.wav","start_ms":1500,"loop_from_ms":1000,"loop_to_ms":2000.5,"gain":0}"#,
        )
        .unwrap();
        match r.cmd {
            Command::AuditionStart(a) => {
                assert_eq!(a.path, "/t.wav");
                assert_eq!((a.start_ms, a.loop_to_ms, a.gain), (Some(1500.0), Some(2000.5), Some(0.0)));
                assert!(a.output.is_none());
            }
            _ => panic!(),
        }
        let r: Request = serde_json::from_str(r#"{"id":7,"cmd":"audition_stop"}"#).unwrap();
        assert!(matches!(r.cmd, Command::AuditionStop));
    }
}
