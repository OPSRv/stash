//! Plugin discovery. Each VST3 bundle is probed in a short-lived child
//! process (`stash-fxhost --scan-vst3 <bundle>`), so a plugin that crashes or
//! hangs on load only kills its probe — it just doesn't show up in the list.

use std::io::Read;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::vst3host::{find_bundles, search_paths, Module};

const PROBE_TIMEOUT: Duration = Duration::from_secs(20);
const PARALLEL: usize = 4;

/// Child mode: print the bundle's effect classes as a JSON array.
pub fn scan_one_child(path: &str) {
    let out = match Module::load(std::path::Path::new(path)) {
        Ok(m) => serde_json::to_string(&m.classes()).unwrap_or_else(|_| "[]".into()),
        Err(_) => "[]".into(),
    };
    println!("{out}");
}

fn probe(exe: &PathBuf, bundle: &PathBuf) -> Vec<Value> {
    let Ok(mut child) = Command::new(exe)
        .arg("--scan-vst3")
        .arg(bundle)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
    else {
        return Vec::new();
    };
    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if started.elapsed() < PROBE_TIMEOUT => std::thread::sleep(Duration::from_millis(25)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Vec::new();
            }
        }
    }
    let mut s = String::new();
    if let Some(mut out) = child.stdout.take() {
        let _ = out.read_to_string(&mut s);
    }
    let line = s.lines().rev().find(|l| l.trim_start().starts_with('[')).unwrap_or("[]");
    serde_json::from_str(line).unwrap_or_default()
}

pub fn scan_all(extra: &[String]) -> Vec<Value> {
    let bundles = find_bundles(&search_paths(extra));
    let exe = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("stash-fxhost"));
    let queue = std::sync::Mutex::new(bundles.into_iter());
    let found = std::sync::Mutex::new(Vec::new());
    std::thread::scope(|s| {
        for _ in 0..PARALLEL {
            s.spawn(|| loop {
                let next = queue.lock().unwrap().next();
                let Some(b) = next else { break };
                let classes = probe(&exe, &b);
                found.lock().unwrap().extend(classes);
            });
        }
    });
    let mut out = found.into_inner().unwrap();
    #[cfg(target_os = "macos")]
    out.extend(crate::au::scan().into_iter().map(|c| serde_json::to_value(c).unwrap_or_default()));
    out.retain(|c| !c.get("is_instrument").and_then(Value::as_bool).unwrap_or(false));
    out.sort_by(|a, b| {
        let k = |v: &Value| {
            (
                v.get("vendor").and_then(Value::as_str).unwrap_or("").to_lowercase(),
                v.get("name").and_then(Value::as_str).unwrap_or("").to_lowercase(),
            )
        };
        k(a).cmp(&k(b))
    });
    out
}
