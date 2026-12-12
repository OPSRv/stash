//! A running ffmpeg / plugin-host child of a render or a track freeze:
//! progress parsing and cancellation (split from `render.rs`).

use std::io::{BufRead, BufReader, Read};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

/// One line of ffmpeg's `-progress` output that matters.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Progress {
    /// Output written up to here, ms.
    At(f64),
    End,
}

/// `out_time_us=1234567` → 1234.567 ms (`out_time_ms` is microseconds too —
/// an ffmpeg misnomer); `progress=end`. Anything else → `None`.
pub fn parse_progress(line: &str) -> Option<Progress> {
    let (k, v) = line.trim().split_once('=')?;
    match k {
        "out_time_us" | "out_time_ms" => v.trim().parse::<f64>().ok().filter(|x| x.is_finite() && *x >= 0.0).map(|us| Progress::At(us / 1000.0)),
        "progress" if v.trim() == "end" => Some(Progress::End),
        _ => None,
    }
}

/// 0..1 of a programme `total_ms` long.
pub fn fraction(at_ms: f64, total_ms: i64) -> f64 {
    if total_ms <= 0 {
        return 0.0;
    }
    (at_ms / total_ms as f64).clamp(0.0, 1.0)
}

/// A running render; `cancel` kills ffmpeg — and every job [`link`]ed to it
/// (the track freezes a render waits for), at once rather than on their next
/// progress tick.
///
/// [`link`]: RenderJob::link
#[derive(Default)]
pub struct RenderJob {
    cancelled: AtomicBool,
    /// The running child process (ffmpeg, or the plugin host of a freeze).
    pub(super) child: Mutex<Option<Child>>,
    linked: Mutex<Vec<std::sync::Weak<RenderJob>>>,
}

impl RenderJob {
    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        if let Ok(mut c) = self.child.lock() {
            if let Some(child) = c.as_mut() {
                let _ = child.kill();
            }
        }
        let linked = self.linked.lock().map(|mut l| std::mem::take(&mut *l)).unwrap_or_default();
        for j in linked.iter().filter_map(std::sync::Weak::upgrade) {
            j.cancel();
        }
    }
    /// Cancelling `self` cancels `child` too (right away when `self` already
    /// is).
    pub fn link(&self, child: &Arc<RenderJob>) {
        if let Ok(mut l) = self.linked.lock() {
            l.retain(|w| w.strong_count() > 0);
            l.push(Arc::downgrade(child));
        }
        if self.is_cancelled() {
            child.cancel();
        }
    }
    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }
}

pub const CANCELLED: &str = "render cancelled";

/// Run `ffmpeg args`, feeding `on_progress` with 0..1. Blocking. Errors with
/// ffmpeg's last stderr line, or [`CANCELLED`].
pub fn run_with_progress(
    ffmpeg: &Path,
    args: &[String],
    total_ms: i64,
    job: &RenderJob,
    mut on_progress: impl FnMut(f64),
) -> Result<(), String> {
    let mut child = Command::new(ffmpeg)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("ffmpeg: {e}"))?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    *job.child.lock().map_err(|e| e.to_string())? = Some(child);
    if job.is_cancelled() {
        job.cancel();
    }
    // Drain stderr on its own thread so a chatty ffmpeg never blocks on it.
    let err_thread = std::thread::spawn(move || {
        let mut s = String::new();
        if let Some(mut e) = stderr {
            let _ = e.read_to_string(&mut s);
        }
        s
    });
    if let Some(out) = stdout {
        for line in BufReader::new(out).lines().map_while(Result::ok) {
            match parse_progress(&line) {
                Some(Progress::At(ms)) => on_progress(fraction(ms, total_ms)),
                Some(Progress::End) => on_progress(1.0),
                None => {}
            }
        }
    }
    let status = loop {
        let mut guard = job.child.lock().map_err(|e| e.to_string())?;
        let Some(child) = guard.as_mut() else { break None };
        match child.try_wait() {
            Ok(Some(st)) => {
                *guard = None;
                break Some(st);
            }
            Ok(None) => {}
            Err(e) => return Err(format!("ffmpeg: {e}")),
        }
        drop(guard);
        std::thread::sleep(std::time::Duration::from_millis(20));
    };
    let err = err_thread.join().unwrap_or_default();
    if job.is_cancelled() {
        return Err(CANCELLED.into());
    }
    match status {
        Some(st) if st.success() => Ok(()),
        _ => Err(format!("ffmpeg failed: {}", err.trim().lines().last().unwrap_or("unknown error"))),
    }
}

