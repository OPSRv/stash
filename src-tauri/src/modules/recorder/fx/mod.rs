//! Plugin FX for the recorder: drives the out-of-process `stash-fxhost`
//! sidecar (VST3 / AU host + low-latency audio engine).
//!
//! The sidecar is downloaded on demand into `$APPLOCALDATA/fxhost/bin/` and
//! spoken to over JSON lines (see `crates/stash-fxhost/src/proto.rs`). It is
//! only spawned when the user turns FX on, so nothing here touches the popup
//! open path. A crashing plugin takes down the sidecar, never the app: the
//! reader thread notices EOF, fails pending calls and emits
//! `recorder:fx:exited`.
//!
//! The chain (with each plugin's opaque state) is persisted in
//! `fxhost/config.json`; GUI edits in plugin windows arrive as `dirty` events
//! and are saved after a short debounce.

pub mod commands;
pub mod mux;

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::oneshot;

pub const BIN_NAME: &str = "stash-fxhost";
pub const DOWNLOAD_URL: &str = "https://github.com/OPSRv/stash/releases/latest/download/stash-fxhost";
/// Below this the download is a truncated / error page, not the binary.
pub const MIN_BIN_BYTES: u64 = 300_000;

const CALL_TIMEOUT: Duration = Duration::from_secs(20);
/// Scanning probes every bundle in a subprocess; big plugin folders take a while.
const SCAN_TIMEOUT: Duration = Duration::from_secs(240);

/// One plugin in the user's chain, as persisted and as sent to the sidecar.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct FxSlot {
    /// Stable id: survives reorders so the live instance is reused.
    pub key: String,
    /// `vst3` | `au`.
    pub format: String,
    #[serde(default)]
    pub path: String,
    pub uid: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub vendor: String,
    /// Opaque plugin state (base64), refreshed from the sidecar.
    #[serde(default)]
    pub state: Option<String>,
    #[serde(default)]
    pub bypass: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct FxConfig {
    /// The user wants takes recorded through the plugin chain.
    pub enabled: bool,
    pub input: Option<String>,
    pub output: Option<String>,
    /// `stereo` | `left` | `right`.
    pub channel: String,
    /// Requested device buffer in frames.
    pub buffer: u32,
    /// Hear the processed signal through `output`.
    pub monitor: bool,
    pub monitor_gain: f32,
    pub input_gain: f32,
    /// Manual nudge (ms) applied when lining the FX audio up with the video:
    /// positive delays the audio.
    pub sync_offset_ms: i64,
    pub chain: Vec<FxSlot>,
}

impl Default for FxConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            input: None,
            output: None,
            channel: "stereo".into(),
            buffer: 128,
            monitor: true,
            monitor_gain: 1.0,
            input_gain: 1.0,
            sync_offset_ms: 0,
            chain: Vec::new(),
        }
    }
}

impl FxConfig {
    pub fn normalize(&mut self) {
        if !matches!(self.channel.as_str(), "stereo" | "left" | "right") {
            self.channel = "stereo".into();
        }
        self.buffer = self.buffer.clamp(16, 4096);
        self.monitor_gain = finite_or(self.monitor_gain, 1.0).clamp(0.0, 2.0);
        self.input_gain = finite_or(self.input_gain, 1.0).clamp(0.0, 4.0);
        self.sync_offset_ms = self.sync_offset_ms.clamp(-2000, 2000);
        self.chain.retain(|s| matches!(s.format.as_str(), "vst3" | "au") && !s.uid.is_empty());
    }

    pub fn start_args(&self) -> Value {
        json!({
            "cmd": "start",
            "input": self.input,
            "output": self.output,
            "channel": self.channel,
            "buffer": self.buffer,
            "monitor": self.monitor,
            "monitor_gain": self.monitor_gain,
            "input_gain": self.input_gain,
        })
    }

    /// Merge `get_states` output (`{key: b64}`) into the chain. Returns
    /// whether anything changed.
    pub fn merge_states(&mut self, states: &serde_json::Map<String, Value>) -> bool {
        let mut changed = false;
        for slot in &mut self.chain {
            if let Some(s) = states.get(&slot.key).and_then(Value::as_str) {
                if !s.is_empty() && slot.state.as_deref() != Some(s) {
                    slot.state = Some(s.to_string());
                    changed = true;
                }
            }
        }
        changed
    }
}

fn finite_or(v: f32, d: f32) -> f32 {
    if v.is_finite() {
        v
    } else {
        d
    }
}

type Pending = Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>>;

struct Client {
    child: Child,
    stdin: ChildStdin,
    pending: Pending,
    next_id: u64,
    generation: u64,
}

impl Drop for Client {
    fn drop(&mut self) {
        // Closing stdin makes the host quit cleanly (it releases the audio
        // devices); kill only as a fallback.
        let _ = self.stdin.write_all(b"{\"id\":0,\"cmd\":\"quit\"}\n");
        let _ = self.stdin.flush();
        let deadline = std::time::Instant::now() + Duration::from_millis(1500);
        while std::time::Instant::now() < deadline {
            if let Ok(Some(_)) = self.child.try_wait() {
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// An FX take being captured by the sidecar alongside a web take.
#[derive(Debug, Clone)]
pub struct FxTake {
    pub take_id: String,
    pub path: PathBuf,
}

pub struct FxState {
    pub dir: PathBuf,
    pub config: Mutex<FxConfig>,
    client: Mutex<Option<Client>>,
    generation: AtomicU64,
    /// Engine info from the last successful `start` (devices, rate, buffer).
    pub engine: Mutex<Option<Value>>,
    /// Per-slot load errors from the last `set_chain`.
    pub slot_errors: Mutex<HashMap<String, String>>,
    pub take: Mutex<Option<FxTake>>,
    save_scheduled: AtomicBool,
}

impl FxState {
    pub fn new(dir: PathBuf) -> Self {
        let mut cfg = std::fs::read(dir.join("config.json"))
            .ok()
            .and_then(|b| serde_json::from_slice::<FxConfig>(&b).ok())
            .unwrap_or_default();
        cfg.normalize();
        Self {
            dir,
            config: Mutex::new(cfg),
            client: Mutex::new(None),
            generation: AtomicU64::new(0),
            engine: Mutex::new(None),
            slot_errors: Mutex::new(HashMap::new()),
            take: Mutex::new(None),
            save_scheduled: AtomicBool::new(false),
        }
    }

    pub fn installed_bin(&self) -> PathBuf {
        self.dir.join("bin").join(BIN_NAME)
    }

    /// The binary to run: an explicit override, the downloaded copy, or (dev
    /// builds) the workspace build.
    pub fn bin_path(&self) -> Option<PathBuf> {
        if let Some(p) = std::env::var_os("STASH_FXHOST_BIN").map(PathBuf::from) {
            if p.is_file() {
                return Some(p);
            }
        }
        let installed = self.installed_bin();
        if std::fs::metadata(&installed).is_ok_and(|m| m.len() >= MIN_BIN_BYTES) {
            return Some(installed);
        }
        if cfg!(debug_assertions) {
            let dev = Path::new(env!("CARGO_MANIFEST_DIR")).join("target").join("debug").join(BIN_NAME);
            if dev.is_file() {
                return Some(dev);
            }
        }
        None
    }

    pub fn host_running(&self) -> bool {
        self.client.lock().map(|c| c.is_some()).unwrap_or(false)
    }

    pub fn engine_running(&self) -> bool {
        self.engine.lock().map(|e| e.is_some()).unwrap_or(false)
    }

    pub fn save_config(&self) -> Result<(), String> {
        let cfg = self.config.lock().map_err(|e| e.to_string())?.clone();
        std::fs::create_dir_all(&self.dir).map_err(|e| e.to_string())?;
        let tmp = self.dir.join("config.json.tmp");
        let bytes = serde_json::to_vec_pretty(&cfg).map_err(|e| e.to_string())?;
        std::fs::write(&tmp, bytes).map_err(|e| e.to_string())?;
        std::fs::rename(&tmp, self.dir.join("config.json")).map_err(|e| e.to_string())
    }

    /// Send one command; spawns the sidecar on first use.
    pub async fn call(&self, app: &AppHandle, cmd: Value) -> Result<Value, String> {
        let timeout = if cmd.get("cmd").and_then(Value::as_str) == Some("scan") {
            SCAN_TIMEOUT
        } else {
            CALL_TIMEOUT
        };
        let rx = {
            let mut guard = self.client.lock().map_err(|e| e.to_string())?;
            if guard.is_none() {
                *guard = Some(self.spawn(app)?);
            }
            let client = guard.as_mut().ok_or("plugin host unavailable")?;
            client.next_id += 1;
            let id = client.next_id;
            let mut msg = cmd;
            msg["id"] = json!(id);
            let (tx, rx) = oneshot::channel();
            client.pending.lock().map_err(|e| e.to_string())?.insert(id, tx);
            let mut line = serde_json::to_vec(&msg).map_err(|e| e.to_string())?;
            line.push(b'\n');
            if let Err(e) = client.stdin.write_all(&line).and_then(|_| client.stdin.flush()) {
                *guard = None;
                return Err(format!("plugin host stopped: {e}"));
            }
            rx
        };
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err("the plugin host stopped (a plugin may have crashed)".into()),
            Err(_) => Err("the plugin host did not answer in time".into()),
        }
    }

    /// Stop the sidecar (and with it the engine and every plugin window).
    pub fn shutdown(&self) {
        let client = self.client.lock().ok().and_then(|mut g| g.take());
        drop(client);
        if let Ok(mut e) = self.engine.lock() {
            *e = None;
        }
    }

    fn spawn(&self, app: &AppHandle) -> Result<Client, String> {
        let bin = self
            .bin_path()
            .ok_or("the plugin host isn't installed yet — install it from the FX panel")?;
        let mut child = Command::new(&bin)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("start plugin host: {e}"))?;
        let stdin = child.stdin.take().ok_or("no stdin")?;
        let stdout = child.stdout.take().ok_or("no stdout")?;
        let stderr = child.stderr.take();
        let pending: Pending = Arc::new(Mutex::new(HashMap::new()));
        let generation = self.generation.fetch_add(1, Ordering::SeqCst) + 1;

        let p2 = pending.clone();
        let app2 = app.clone();
        std::thread::Builder::new()
            .name("fxhost-reader".into())
            .spawn(move || reader_loop(app2, stdout, p2, generation))
            .map_err(|e| e.to_string())?;
        if let Some(err) = stderr {
            std::thread::Builder::new()
                .name("fxhost-stderr".into())
                .spawn(move || {
                    for line in BufReader::new(err).lines().map_while(Result::ok) {
                        tracing::debug!(target: "fxhost", "{line}");
                    }
                })
                .map_err(|e| e.to_string())?;
        }
        Ok(Client { child, stdin, pending, next_id: 0, generation })
    }

    /// Called by the reader thread when the sidecar's stdout closes.
    fn on_exit(&self, generation: u64) -> bool {
        let Ok(mut guard) = self.client.lock() else { return false };
        if guard.as_ref().is_some_and(|c| c.generation == generation) {
            // Reaps the (already exiting) process.
            drop(guard.take());
            if let Ok(mut e) = self.engine.lock() {
                *e = None;
            }
            return true;
        }
        false
    }

    /// Debounced: GUI tweaks fire `dirty` many times a second while a knob turns.
    fn schedule_state_save(&self, app: &AppHandle) {
        if self.save_scheduled.swap(true, Ordering::SeqCst) {
            return;
        }
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(1500)).await;
            let st = app.state::<FxState>();
            st.save_scheduled.store(false, Ordering::SeqCst);
            let _ = st.refresh_states(&app).await;
        });
    }

    /// Pull every plugin's current state from the sidecar and persist it.
    pub async fn refresh_states(&self, app: &AppHandle) -> Result<(), String> {
        if !self.host_running() {
            return Ok(());
        }
        let res = self.call(app, json!({ "cmd": "get_states" })).await?;
        let Some(states) = res.get("states").and_then(Value::as_object) else {
            return Ok(());
        };
        let changed = self.config.lock().map_err(|e| e.to_string())?.merge_states(states);
        if changed {
            self.save_config()?;
        }
        Ok(())
    }
}

fn reader_loop(app: AppHandle, stdout: std::process::ChildStdout, pending: Pending, generation: u64) {
    for line in BufReader::new(stdout).lines().map_while(Result::ok) {
        let Ok(msg) = serde_json::from_str::<Value>(&line) else { continue };
        if let Some(name) = msg.get("event").and_then(Value::as_str) {
            match name {
                "ready" => {}
                "dirty" => app.state::<FxState>().schedule_state_save(&app),
                other => {
                    let _ = app.emit(&format!("recorder:fx:{other}"), &msg);
                }
            }
            continue;
        }
        let Some(id) = msg.get("id").and_then(Value::as_u64) else { continue };
        let res = if msg.get("ok").and_then(Value::as_bool) == Some(true) {
            Ok(msg.get("result").cloned().unwrap_or(Value::Null))
        } else {
            Err(msg.get("error").and_then(Value::as_str).unwrap_or("plugin host error").to_string())
        };
        if let Some(tx) = pending.lock().ok().and_then(|mut p| p.remove(&id)) {
            let _ = tx.send(res);
        }
    }
    // EOF: the sidecar exited (quit, or a plugin crashed it).
    if let Ok(mut p) = pending.lock() {
        for (_, tx) in p.drain() {
            let _ = tx.send(Err("the plugin host stopped (a plugin may have crashed)".into()));
        }
    }
    if app.state::<FxState>().on_exit(generation) {
        let _ = app.emit("recorder:fx:exited", json!({}));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_normalizes_garbage() {
        let mut c: FxConfig = serde_json::from_str(
            r#"{"channel":"middle","buffer":1,"monitor_gain":9,"sync_offset_ms":99999,
                "chain":[{"key":"a","format":"vst3","uid":"X"},{"key":"b","format":"clap","uid":"Y"}]}"#,
        )
        .unwrap();
        c.normalize();
        assert_eq!(c.channel, "stereo");
        assert_eq!(c.buffer, 16);
        assert_eq!(c.monitor_gain, 2.0);
        assert_eq!(c.sync_offset_ms, 2000);
        assert_eq!(c.chain.len(), 1);
        assert!(c.monitor, "missing fields fall back to defaults");
    }

    #[test]
    fn merges_states_by_key() {
        let mut c = FxConfig::default();
        c.chain.push(FxSlot {
            key: "a".into(),
            format: "vst3".into(),
            path: String::new(),
            uid: "U".into(),
            name: String::new(),
            vendor: String::new(),
            state: None,
            bypass: false,
        });
        let states = json!({ "a": "QUJD", "zzz": "eA==" });
        assert!(c.merge_states(states.as_object().unwrap()));
        assert_eq!(c.chain[0].state.as_deref(), Some("QUJD"));
        assert!(!c.merge_states(states.as_object().unwrap()), "unchanged second time");
    }
}
