//! The plugin host binary as track FX see it: installed or not, and what
//! it understands (`--render` for freezes, `audition_start` for the live
//! audition) — probed once per binary by `track_fx::TrackFxState`.

use std::io::{BufRead, BufReader};
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::Duration;

use serde::Serialize;
use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum HostState {
    /// Installed and able to render.
    Ready,
    Missing,
    /// Installed but predates `--render`: update it.
    Outdated,
}

/// What an installed host can do.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Probe {
    /// Understands `--render` (track FX freezes).
    pub(super) render: bool,
    /// Understands `audition_start` (0.3.0+, which tags its `--render`
    /// answer with `host_version`).
    pub(super) audition: bool,
}

/// What `bin` understands: a current host answers a `--render` with a
/// missing job with one structured error line (tagged with `host_version`
/// since live audition); an old one ignores the flag and starts its NDJSON
/// loop (`ready` event), then quits on the closed stdin.
pub(super) fn probe_host(bin: &Path) -> Probe {
    let probe = std::env::temp_dir().join("stash-fxhost-probe-missing.json");
    let Ok(mut child) = Command::new(bin).arg("--render").arg(&probe).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn() else {
        return Probe { render: false, audition: false };
    };
    let out = child.stdout.take();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let line = out.and_then(|o| BufReader::new(o).lines().map_while(Result::ok).find(|l| !l.trim().is_empty()));
        let _ = tx.send(line);
    });
    let line = rx.recv_timeout(Duration::from_secs(10)).ok().flatten();
    let _ = child.kill();
    let _ = child.wait();
    let v = line.and_then(|l| serde_json::from_str::<Value>(&l).ok());
    let render = v.as_ref().is_some_and(|v| v.get("error").is_some());
    Probe { render, audition: render && v.as_ref().is_some_and(|v| v.get("host_version").is_some()) }
}
