//! One long-lived `stash-fxhost` process spoken to over JSON lines — the
//! plumbing shared by the live recorder rack (`FxState`) and the track-FX
//! edit host (`recorder/track_fx_edit.rs`). Owns the child, its stdin, the
//! pending-reply table and the reader threads; what an event or an exit
//! means is up to the owner (callbacks).

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::oneshot;

pub const CALL_TIMEOUT: Duration = Duration::from_secs(20);

type Reply = Result<Value, String>;
type Pending = Arc<Mutex<HashMap<u64, oneshot::Sender<Reply>>>>;

const CRASHED: &str = "the plugin host stopped (a plugin may have crashed)";

/// A running host process. Dropping it asks the host to quit (it releases
/// any audio device and closes plugin windows), killing it as a fallback.
pub struct HostProc {
    child: Child,
    stdin: ChildStdin,
    pending: Pending,
    next_id: u64,
    pub generation: u64,
}

impl HostProc {
    /// Spawn `bin` in NDJSON mode. `on_event(name, msg)` runs on the reader
    /// thread for every unsolicited event; `on_exit` once stdout closes
    /// (quit or crash), after every pending call failed.
    pub fn spawn(
        bin: &Path,
        generation: u64,
        on_event: impl Fn(&str, &Value) + Send + 'static,
        on_exit: impl FnOnce() + Send + 'static,
    ) -> Result<Self, String> {
        let mut child = Command::new(bin)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("start plugin host: {e}"))?;
        let stdin = child.stdin.take().ok_or("no stdin")?;
        let stdout = child.stdout.take().ok_or("no stdout")?;
        let stderr = child.stderr.take();
        let pending: Pending = Arc::new(Mutex::new(HashMap::new()));
        let p2 = pending.clone();
        std::thread::Builder::new()
            .name("fxhost-reader".into())
            .spawn(move || {
                for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                    let Ok(msg) = serde_json::from_str::<Value>(&line) else { continue };
                    if let Some(name) = msg.get("event").and_then(Value::as_str) {
                        on_event(name, &msg);
                        continue;
                    }
                    let Some(id) = msg.get("id").and_then(Value::as_u64) else { continue };
                    let res = if msg.get("ok").and_then(Value::as_bool) == Some(true) {
                        Ok(msg.get("result").cloned().unwrap_or(Value::Null))
                    } else {
                        Err(msg.get("error").and_then(Value::as_str).unwrap_or("plugin host error").to_string())
                    };
                    if let Some(tx) = p2.lock().ok().and_then(|mut p| p.remove(&id)) {
                        let _ = tx.send(res);
                    }
                }
                // EOF: the host exited (quit, or a plugin crashed it).
                if let Ok(mut p) = p2.lock() {
                    for (_, tx) in p.drain() {
                        let _ = tx.send(Err(CRASHED.into()));
                    }
                }
                on_exit();
            })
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
        Ok(Self { child, stdin, pending, next_id: 0, generation })
    }

    /// Write one command; the reply arrives on the returned receiver (await
    /// it with [`wait_reply`] after releasing any lock around `self`).
    pub fn send(&mut self, cmd: Value) -> Result<oneshot::Receiver<Reply>, String> {
        self.next_id += 1;
        let id = self.next_id;
        let mut msg = cmd;
        msg["id"] = json!(id);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().map_err(|e| e.to_string())?.insert(id, tx);
        let mut line = serde_json::to_vec(&msg).map_err(|e| e.to_string())?;
        line.push(b'\n');
        self.stdin
            .write_all(&line)
            .and_then(|_| self.stdin.flush())
            .map_err(|e| format!("plugin host stopped: {e}"))?;
        Ok(rx)
    }
}

/// Await a reply from [`HostProc::send`].
pub async fn wait_reply(rx: oneshot::Receiver<Reply>, timeout: Duration) -> Reply {
    match tokio::time::timeout(timeout, rx).await {
        Ok(Ok(res)) => res,
        Ok(Err(_)) => Err(CRASHED.into()),
        Err(_) => Err("the plugin host did not answer in time".into()),
    }
}

impl Drop for HostProc {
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

/// The host binary under `dir` (`<app data>/fxhost`): an explicit override
/// (`STASH_FXHOST_BIN`), the downloaded copy, or — dev builds — the
/// workspace build.
pub fn resolve_bin(dir: &Path) -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("STASH_FXHOST_BIN").map(PathBuf::from) {
        if p.is_file() {
            return Some(p);
        }
    }
    let installed = dir.join("bin").join(super::BIN_NAME);
    if std::fs::metadata(&installed).is_ok_and(|m| m.len() >= super::MIN_BIN_BYTES) {
        return Some(installed);
    }
    if cfg!(debug_assertions) {
        let dev = Path::new(env!("CARGO_MANIFEST_DIR")).join("target").join("debug").join(super::BIN_NAME);
        if dev.is_file() {
            return Some(dev);
        }
    }
    None
}
