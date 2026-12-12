//! Offline file render: `stash-fxhost --render <job.json>`.
//!
//! Runs a WAV file through a plugin chain as fast as the plugins allow, with
//! no audio device and no windows, then exits. Contract with the parent:
//!
//! - **stdout**: exactly one JSON line —
//!   `{"ok":true,"frames":N,"sample_rate":R,"latency":L,"tail_frames":T}` or
//!   `{"error":"…","key":"…"}` (`key` only when a slot failed to load). The
//!   exit code is always 0; anything a plugin prints goes to stderr instead.
//! - **stderr**: `progress\t<fraction 0..1>\t<phase>` lines (`load`, `render`,
//!   `tail`, `done`), at most ~10 per second, plus whatever plugins log.
//!
//! The output is written to `<output>.part` and renamed on success; SIGTERM /
//! SIGINT delete the partial file and exit immediately.

use std::collections::HashMap;
use std::fs::File;
use std::io::{BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicU64;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{json, Value};

use crate::chain::{ProcessMode, RtChain, MAX_BLOCK};
use crate::proto::SlotSpec;
use crate::vst3host::{HostCtx, Module};
use crate::{create_slot, Instance};

pub const DEFAULT_TAIL_MS: f64 = 10_000.0;
pub const DEFAULT_BLOCK: usize = 1024;
pub const MIN_BLOCK: usize = 64;
pub const DEFAULT_TEMPO: f64 = 120.0;
/// The tail ends early once the output stays below this level …
const SILENCE_DBFS: f64 = -90.0;
/// … for this long.
const SILENCE_HOLD_SECS: f64 = 0.25;
const PROGRESS_EVERY: Duration = Duration::from_millis(100);
/// How long plugin teardown may take after the result is written.
const TEARDOWN_GRACE: Duration = Duration::from_secs(5);

// ----------------------------------------------------------------------- job

#[derive(Debug, Clone, Deserialize)]
pub struct RenderJob {
    pub input: String,
    pub output: String,
    #[serde(default)]
    pub slots: Vec<SlotSpec>,
    /// Cap for the rendered tail (ms). Default 10 000.
    #[serde(default)]
    pub tail_ms: Option<f64>,
    /// BPM reported to tempo-synced plugins. Default 120.
    #[serde(default)]
    pub tempo: Option<f64>,
    /// Frames per plugin `process` call; clamped to 64..=4096. Default 1024.
    #[serde(default)]
    pub block: Option<i64>,
}

impl RenderJob {
    pub fn parse(text: &str) -> Result<Self, String> {
        let job: RenderJob = serde_json::from_str(text).map_err(|e| format!("bad render job: {e}"))?;
        if job.input.is_empty() || job.output.is_empty() {
            return Err("bad render job: input and output paths are required".into());
        }
        Ok(job)
    }

    pub fn block(&self) -> usize {
        self.block
            .map(|b| b.clamp(MIN_BLOCK as i64, MAX_BLOCK as i64) as usize)
            .unwrap_or(DEFAULT_BLOCK)
    }

    pub fn tail_ms(&self) -> f64 {
        self.tail_ms.filter(|t| t.is_finite()).unwrap_or(DEFAULT_TAIL_MS).max(0.0)
    }

    pub fn tempo(&self) -> f64 {
        self.tempo
            .filter(|t| t.is_finite() && *t > 0.0)
            .unwrap_or(DEFAULT_TEMPO)
            .clamp(20.0, 400.0)
    }

    /// Slots that take part in the render (bypassed ones aren't even loaded).
    pub fn active_slots(&self) -> impl Iterator<Item = &SlotSpec> {
        self.slots.iter().filter(|s| !s.bypass)
    }
}

/// Tail to render: the plugins' reported tails summed (an infinite tail counts
/// as the cap), never more than `cap`.
pub fn tail_budget(tails: &[Option<u64>], cap: u64) -> u64 {
    tails
        .iter()
        .fold(0u64, |acc, t| acc.saturating_add(t.unwrap_or(cap)))
        .min(cap)
}

// ---------------------------------------------------------------- WAV input

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SampleKind {
    Float,
    Int(u16),
}

/// Full-scale-normalised value of a `bits`-wide signed integer sample.
pub fn int_to_f32(v: i32, bits: u16) -> f32 {
    (v as f64 / (1u64 << (bits.clamp(1, 32) - 1)) as f64) as f32
}

/// Streaming WAV reader that yields stereo f32 (mono is duplicated, extra
/// channels beyond the first two are ignored).
pub struct WavIn<R: Read> {
    reader: hound::WavReader<R>,
    channels: usize,
    kind: SampleKind,
}

impl WavIn<BufReader<File>> {
    pub fn open(path: &str) -> Result<Self, String> {
        let r = hound::WavReader::open(path).map_err(|e| format!("can't read {path}: {e}"))?;
        Self::new(r)
    }
}

impl<R: Read> WavIn<R> {
    pub fn new(reader: hound::WavReader<R>) -> Result<Self, String> {
        let spec = reader.spec();
        if spec.channels == 0 {
            return Err("the input WAV has no channels".into());
        }
        let kind = match (spec.sample_format, spec.bits_per_sample) {
            (hound::SampleFormat::Float, 32) => SampleKind::Float,
            (hound::SampleFormat::Int, b @ 8..=32) => SampleKind::Int(b),
            (f, b) => return Err(format!("unsupported input WAV format ({b}-bit {f:?})")),
        };
        Ok(Self { channels: spec.channels as usize, kind, reader })
    }

    pub fn sample_rate(&self) -> u32 {
        self.reader.spec().sample_rate
    }

    /// Frames according to the header.
    pub fn frames(&self) -> u64 {
        self.reader.duration() as u64
    }

    /// Fill `l` / `r` with up to `min(l.len(), r.len())` frames; returns how
    /// many were read (0 at the end; a trailing partial frame is dropped).
    pub fn read(&mut self, l: &mut [f32], r: &mut [f32]) -> Result<usize, String> {
        let ch = self.channels;
        match self.kind {
            SampleKind::Float => fill(self.reader.samples::<f32>(), ch, l, r),
            SampleKind::Int(bits) => {
                fill(self.reader.samples::<i32>().map(|s| s.map(|v| int_to_f32(v, bits))), ch, l, r)
            }
        }
    }
}

impl<R: Read + std::io::Seek> WavIn<R> {
    /// Continue reading at `frame` (clamped to the end).
    pub fn seek(&mut self, frame: u64) -> Result<(), String> {
        let f = frame.min(self.frames()).min(u32::MAX as u64) as u32;
        self.reader.seek(f).map_err(|e| format!("seeking the input WAV failed: {e}"))
    }
}

fn fill(
    mut it: impl Iterator<Item = hound::Result<f32>>,
    ch: usize,
    l: &mut [f32],
    r: &mut [f32],
) -> Result<usize, String> {
    let want = l.len().min(r.len());
    for n in 0..want {
        let (mut a, mut b) = (0.0, None);
        for c in 0..ch {
            match it.next() {
                None => return Ok(n),
                Some(Err(e)) => return Err(format!("reading the input WAV failed: {e}")),
                Some(Ok(v)) if c == 0 => a = v,
                Some(Ok(v)) if c == 1 => b = Some(v),
                Some(Ok(_)) => {}
            }
        }
        l[n] = a;
        r[n] = b.unwrap_or(a);
    }
    Ok(want)
}

// ------------------------------------------------------------ render core

/// Frames to drop from the head of a block of `n` to compensate for latency:
/// consumes up to `n` from `skip` and returns where the kept part starts.
pub fn trim_head(skip: &mut u64, n: usize) -> usize {
    let s = (*skip).min(n as u64);
    *skip -= s;
    s as usize
}

/// Detects the output staying below −90 dBFS for 250 ms.
pub struct SilenceDetector {
    threshold: f32,
    needed: u64,
    run: u64,
}

impl SilenceDetector {
    pub fn new(sample_rate: f64) -> Self {
        Self {
            threshold: 10f64.powf(SILENCE_DBFS / 20.0) as f32,
            needed: (SILENCE_HOLD_SECS * sample_rate).round().max(1.0) as u64,
            run: 0,
        }
    }

    /// Feed a block; true once the silent run is long enough.
    pub fn feed(&mut self, l: &[f32], r: &[f32]) -> bool {
        for (a, b) in l.iter().zip(r) {
            // NaN compares false → counts as signal, which is the safe side.
            if a.abs() < self.threshold && b.abs() < self.threshold {
                self.run += 1;
            } else {
                self.run = 0;
            }
        }
        self.run >= self.needed
    }
}

/// Lets an event through at most once per `every`.
pub struct Throttle {
    every: Duration,
    last: Option<Instant>,
}

impl Throttle {
    pub fn new(every: Duration) -> Self {
        Self { every, last: None }
    }

    pub fn ready(&mut self, now: Instant) -> bool {
        match self.last {
            Some(t) if now.saturating_duration_since(t) < self.every => false,
            _ => {
                self.last = Some(now);
                true
            }
        }
    }
}

pub struct Plan {
    /// Total chain latency (frames) to compensate.
    pub latency: u64,
    /// Most tail frames to render after the input.
    pub tail_cap: u64,
    pub block: usize,
    pub sample_rate: f64,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Rendered {
    pub frames: u64,
    pub tail_frames: u64,
}

/// Pull input → chain → push output. The first `latency` output frames are
/// dropped and `latency` zero frames are fed after the input, so the output
/// lines up with the input sample for sample; then up to `tail_cap` frames of
/// silence are fed while the output still rings. `progress` gets the overall
/// fraction (against `expected_frames + latency + tail_cap`) and the phase.
pub fn render_stream(
    chain: &mut RtChain,
    plan: &Plan,
    expected_frames: u64,
    mut read: impl FnMut(&mut [f32], &mut [f32]) -> Result<usize, String>,
    mut write: impl FnMut(&[f32], &[f32]) -> Result<(), String>,
    mut progress: impl FnMut(f64, &'static str),
) -> Result<Rendered, String> {
    let block = plan.block.clamp(1, MAX_BLOCK);
    let total = (expected_frames + plan.latency + plan.tail_cap).max(1) as f64;
    let (mut l, mut r) = (vec![0f32; block], vec![0f32; block]);
    let mut skip = plan.latency;
    let mut fed = 0u64;
    let mut written = 0u64;

    let mut step = |l: &mut [f32], r: &mut [f32], skip: &mut u64| -> Result<u64, String> {
        chain.process(l, r);
        let s = trim_head(skip, l.len());
        write(&l[s..], &r[s..])?;
        Ok((l.len() - s) as u64)
    };

    // Input.
    loop {
        let n = read(&mut l, &mut r)?;
        if n == 0 {
            break;
        }
        written += step(&mut l[..n], &mut r[..n], &mut skip)?;
        fed += n as u64;
        progress((fed as f64 / total).min(1.0), "render");
    }
    // Latency flush: push the delayed last `latency` input frames out.
    let mut left = plan.latency;
    while left > 0 {
        let n = (left as usize).min(block);
        l[..n].fill(0.0);
        r[..n].fill(0.0);
        written += step(&mut l[..n], &mut r[..n], &mut skip)?;
        left -= n as u64;
        fed += n as u64;
        progress((fed as f64 / total).min(1.0), "render");
    }
    // Tail.
    let mut silence = SilenceDetector::new(plan.sample_rate);
    let mut tail = 0u64;
    while tail < plan.tail_cap {
        let n = ((plan.tail_cap - tail) as usize).min(block);
        l[..n].fill(0.0);
        r[..n].fill(0.0);
        // `skip` is 0 by now, so the whole processed block is written.
        written += step(&mut l[..n], &mut r[..n], &mut skip)?;
        tail += n as u64;
        fed += n as u64;
        progress((fed as f64 / total).min(1.0), "tail");
        if silence.feed(&l[..n], &r[..n]) {
            break;
        }
    }
    Ok(Rendered { frames: written, tail_frames: tail })
}

// ---------------------------------------------------------------- session

pub struct Failure {
    pub error: String,
    pub key: Option<String>,
}

impl From<String> for Failure {
    fn from(error: String) -> Self {
        Failure { error, key: None }
    }
}

fn progress_line(fraction: f64, phase: &str) {
    let _ = writeln!(std::io::stderr().lock(), "progress\t{fraction:.4}\t{phase}");
}

/// Owns everything a render loads. Field order is drop order: the realtime
/// halves go first, then the UI halves, then the modules they came from.
struct Session {
    chain: RtChain,
    instances: Vec<Instance>,
    modules: HashMap<PathBuf, Arc<Module>>,
    host: HostCtx,
}

impl Session {
    fn new() -> Self {
        Self { chain: RtChain::default(), instances: Vec::new(), modules: HashMap::new(), host: HostCtx::new() }
    }

    fn run(&mut self, job: &RenderJob, part: &Path) -> Result<Value, Failure> {
        let mut input = WavIn::open(&job.input)?;
        let rate = input.sample_rate();
        let sr = rate as f64;
        let tempo = Arc::new(AtomicU64::new(job.tempo().to_bits()));
        let mut throttle = Throttle::new(PROGRESS_EVERY);

        if throttle.ready(Instant::now()) {
            progress_line(0.0, "load");
        }
        for spec in job.active_slots() {
            let (inst, rt, _) =
                create_slot(&self.host, &mut self.modules, spec, sr, tempo.clone(), ProcessMode::Offline)
                    .map_err(|error| Failure { error, key: Some(spec.key.clone()) })?;
            self.instances.push(inst);
            self.chain.slots.push(rt);
            if throttle.ready(Instant::now()) {
                progress_line(0.0, "load");
            }
        }
        self.chain.sample_rate = sr;

        let cap = (job.tail_ms() / 1000.0 * sr).round() as u64;
        let latency: u64 = self.instances.iter().map(|i| i.latency(sr)).sum();
        let tails: Vec<Option<u64>> = self.instances.iter().map(|i| i.tail(sr)).collect();
        let plan = Plan { latency, tail_cap: tail_budget(&tails, cap), block: job.block(), sample_rate: sr };

        let spec = hound::WavSpec {
            channels: 2,
            sample_rate: rate,
            bits_per_sample: 32,
            sample_format: hound::SampleFormat::Float,
        };
        let mut out = hound::WavWriter::create(part, spec)
            .map_err(|e| format!("can't write {}: {e}", part.display()))?;
        let werr = |e: hound::Error| format!("writing the output failed: {e}");
        let expected = input.frames();
        let done = render_stream(
            &mut self.chain,
            &plan,
            expected,
            |l, r| input.read(l, r),
            |l: &[f32], r: &[f32]| {
                for (a, b) in l.iter().zip(r) {
                    out.write_sample(*a).map_err(werr)?;
                    out.write_sample(*b).map_err(werr)?;
                }
                Ok(())
            },
            |f, phase| {
                if throttle.ready(Instant::now()) {
                    progress_line(f, phase);
                }
            },
        )?;
        out.finalize().map_err(werr)?;
        std::fs::rename(part, &job.output).map_err(|e| format!("can't move the output into place: {e}"))?;
        progress_line(1.0, "done");
        Ok(json!({
            "ok": true,
            "frames": done.frames,
            "sample_rate": rate,
            "latency": latency,
            "tail_frames": done.tail_frames,
        }))
    }
}

fn load_job(path: Option<&str>) -> Result<RenderJob, Failure> {
    let path = path.ok_or("usage: stash-fxhost --render <job.json>".to_string())?;
    let text = std::fs::read_to_string(path).map_err(|e| format!("can't read the render job {path}: {e}"))?;
    Ok(RenderJob::parse(&text)?)
}

/// Entry point for `--render`. Never returns.
pub fn main(job_path: Option<&str>) -> ! {
    let result_out = sys::take_stdout();
    sys::on_terminate();
    #[cfg(target_os = "macos")]
    quiet_app();

    let mut session = None;
    let mut part = None;
    let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let job = load_job(job_path)?;
        let p = PathBuf::from(format!("{}.part", job.output));
        sys::set_partial(&p);
        part = Some(p.clone());
        session.insert(Session::new()).run(&job, &p)
    }))
    .unwrap_or_else(|e| {
        let msg = e
            .downcast_ref::<String>()
            .cloned()
            .or_else(|| e.downcast_ref::<&str>().map(|s| s.to_string()))
            .unwrap_or_else(|| "unknown".into());
        Err(Failure::from(format!("the render crashed: {msg}")))
    });

    let line = match res {
        Ok(v) => v,
        Err(f) => {
            if let Some(p) = &part {
                let _ = std::fs::remove_file(p);
            }
            match f.key {
                Some(key) => json!({ "error": f.error, "key": key }),
                None => json!({ "error": f.error }),
            }
        }
    };
    // Lets the app tell this host from one that predates live audition.
    let mut line = line;
    line["host_version"] = json!(env!("CARGO_PKG_VERSION"));
    sys::clear_partial();
    sys::write_result(result_out, &line);

    // Tear the plugins down politely, but never let one keep us alive.
    std::thread::spawn(|| {
        std::thread::sleep(TEARDOWN_GRACE);
        sys::hard_exit(0);
    });
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| drop(session)));
    sys::hard_exit(0)
}

/// Plugins may poke `NSApplication`; make sure that never yields a Dock icon,
/// menu bar or window in this headless mode.
#[cfg(target_os = "macos")]
fn quiet_app() {
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSApplication, NSApplicationActivationPolicy};
    if let Some(mtm) = MainThreadMarker::new() {
        NSApplication::sharedApplication(mtm).setActivationPolicy(NSApplicationActivationPolicy::Prohibited);
    }
}

#[cfg(unix)]
mod sys {
    use std::ffi::{c_char, c_int, CString};
    use std::io::Write;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::io::FromRawFd;
    use std::path::Path;
    use std::sync::atomic::{AtomicPtr, Ordering};

    extern "C" {
        fn dup(fd: c_int) -> c_int;
        fn dup2(src: c_int, dst: c_int) -> c_int;
        fn signal(sig: c_int, handler: extern "C" fn(c_int)) -> usize;
        fn unlink(path: *const c_char) -> c_int;
        fn _exit(code: c_int) -> !;
    }

    const SIGINT: c_int = 2;
    const SIGTERM: c_int = 15;

    /// Path of the in-progress output, for the signal handler to delete.
    static PARTIAL: AtomicPtr<c_char> = AtomicPtr::new(std::ptr::null_mut());

    /// Keep the real stdout for the result line and point fd 1 at stderr, so
    /// nothing a plugin prints can corrupt the one-line contract.
    pub fn take_stdout() -> Option<std::fs::File> {
        let _ = std::io::stdout().flush();
        unsafe {
            let fd = dup(1);
            if fd < 0 {
                return None;
            }
            dup2(2, 1);
            Some(std::fs::File::from_raw_fd(fd))
        }
    }

    pub fn write_result(out: Option<std::fs::File>, v: &serde_json::Value) {
        let line = format!("{v}\n");
        match out {
            Some(mut f) => {
                let _ = f.write_all(line.as_bytes());
                let _ = f.flush();
            }
            None => {
                let _ = std::io::stdout().write_all(line.as_bytes());
            }
        }
        let _ = std::io::stderr().flush();
    }

    extern "C" fn on_signal(_sig: c_int) {
        // Only async-signal-safe calls in here.
        let p = PARTIAL.load(Ordering::SeqCst);
        unsafe {
            if !p.is_null() {
                unlink(p);
            }
            _exit(143);
        }
    }

    pub fn on_terminate() {
        unsafe {
            signal(SIGTERM, on_signal);
            signal(SIGINT, on_signal);
        }
    }

    pub fn set_partial(path: &Path) {
        if let Ok(c) = CString::new(path.as_os_str().as_bytes()) {
            // Leaked on purpose: the handler may read it at any time.
            PARTIAL.store(c.into_raw(), Ordering::SeqCst);
        }
    }

    pub fn clear_partial() {
        PARTIAL.store(std::ptr::null_mut(), Ordering::SeqCst);
    }

    pub fn hard_exit(code: i32) -> ! {
        let _ = std::io::stderr().flush();
        unsafe { _exit(code) }
    }
}

#[cfg(not(unix))]
mod sys {
    use std::io::Write;
    use std::path::Path;

    pub fn take_stdout() -> Option<std::fs::File> {
        None
    }
    pub fn write_result(_out: Option<std::fs::File>, v: &serde_json::Value) {
        let mut o = std::io::stdout().lock();
        let _ = writeln!(o, "{v}");
        let _ = o.flush();
    }
    pub fn on_terminate() {}
    pub fn set_partial(_path: &Path) {}
    pub fn clear_partial() {}
    pub fn hard_exit(code: i32) -> ! {
        std::process::exit(code)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chain::{RtProc, RtSlot};
    use std::sync::atomic::AtomicBool;

    #[test]
    fn parses_job_with_defaults_and_clamps() {
        let j = RenderJob::parse(
            r#"{"input":"/a.wav","output":"/b.wav","slots":[
                {"key":"k1","format":"au","uid":"1-2-3","state":null,"bypass":false},
                {"key":"k2","format":"vst3","path":"/x.vst3","uid":"00","bypass":true}]}"#,
        )
        .unwrap();
        assert_eq!(j.block(), DEFAULT_BLOCK);
        assert_eq!(j.tail_ms(), DEFAULT_TAIL_MS);
        assert_eq!(j.tempo(), DEFAULT_TEMPO);
        assert_eq!(j.active_slots().map(|s| s.key.as_str()).collect::<Vec<_>>(), ["k1"]);

        let j = RenderJob::parse(r#"{"input":"i","output":"o","tail_ms":-5,"tempo":90.5,"block":10}"#).unwrap();
        assert_eq!((j.block(), j.tail_ms(), j.tempo()), (MIN_BLOCK, 0.0, 90.5));
        let j = RenderJob::parse(r#"{"input":"i","output":"o","block":100000}"#).unwrap();
        assert_eq!(j.block(), MAX_BLOCK);
        assert!(j.slots.is_empty());

        assert!(RenderJob::parse(r#"{"output":"o"}"#).is_err());
        assert!(RenderJob::parse(r#"{"input":"","output":"o"}"#).is_err());
        assert!(RenderJob::parse("nope").is_err());
    }

    #[test]
    fn tail_budget_sums_and_caps() {
        assert_eq!(tail_budget(&[], 1000), 0);
        assert_eq!(tail_budget(&[Some(100), Some(200)], 1000), 300);
        assert_eq!(tail_budget(&[Some(800), Some(800)], 1000), 1000);
        assert_eq!(tail_budget(&[Some(1), None], 1000), 1000);
    }

    #[test]
    fn int_samples_normalise() {
        assert_eq!(int_to_f32(16384, 16), 0.5);
        assert_eq!(int_to_f32(-32768, 16), -1.0);
        assert_eq!(int_to_f32(-8_388_608, 24), -1.0);
        assert_eq!(int_to_f32(4_194_304, 24), 0.5);
        assert_eq!(int_to_f32(i32::MIN, 32), -1.0);
        assert_eq!(int_to_f32(64, 8), 0.5);
    }

    fn wav_bytes<S: hound::Sample + Copy>(channels: u16, bits: u16, fmt: hound::SampleFormat, s: &[S]) -> Vec<u8> {
        let mut buf = std::io::Cursor::new(Vec::new());
        let spec = hound::WavSpec { channels, sample_rate: 44_100, bits_per_sample: bits, sample_format: fmt };
        let mut w = hound::WavWriter::new(&mut buf, spec).unwrap();
        for v in s {
            w.write_sample(*v).unwrap();
        }
        w.finalize().unwrap();
        buf.into_inner()
    }

    fn read_all(bytes: Vec<u8>, block: usize) -> (Vec<f32>, Vec<f32>, u32) {
        let mut w = WavIn::new(hound::WavReader::new(std::io::Cursor::new(bytes)).unwrap()).unwrap();
        let (mut l, mut r) = (vec![0.0; block], vec![0.0; block]);
        let (mut ol, mut or) = (Vec::new(), Vec::new());
        loop {
            let n = w.read(&mut l, &mut r).unwrap();
            if n == 0 {
                break;
            }
            ol.extend_from_slice(&l[..n]);
            or.extend_from_slice(&r[..n]);
        }
        (ol, or, w.sample_rate())
    }

    #[test]
    fn reads_mono_int16_as_dual_mono() {
        let b = wav_bytes::<i16>(1, 16, hound::SampleFormat::Int, &[0, 16384, -32768, 8192, 1]);
        let (l, r, sr) = read_all(b, 2);
        assert_eq!(sr, 44_100);
        assert_eq!(l, vec![0.0, 0.5, -1.0, 0.25, 1.0 / 32768.0]);
        assert_eq!(l, r);
    }

    #[test]
    fn reads_stereo_int24_and_float() {
        let b = wav_bytes::<i32>(2, 24, hound::SampleFormat::Int, &[4_194_304, -4_194_304, 0, 8_388_607]);
        let (l, r, _) = read_all(b, 64);
        assert_eq!(l, vec![0.5, 0.0]);
        assert_eq!(r[0], -0.5);
        assert!((r[1] - 1.0).abs() < 1e-6);

        let b = wav_bytes::<f32>(2, 32, hound::SampleFormat::Float, &[0.1, 0.2, 0.3, 0.4, 0.5, 0.6]);
        let (l, r, _) = read_all(b, 4);
        assert_eq!((l, r), (vec![0.1, 0.3, 0.5], vec![0.2, 0.4, 0.6]));

        let b = wav_bytes::<i32>(2, 32, hound::SampleFormat::Int, &[i32::MIN, 1 << 30]);
        let (l, r, _) = read_all(b, 4);
        assert_eq!((l, r), (vec![-1.0], vec![0.5]));
    }

    #[test]
    fn multichannel_keeps_first_two() {
        let b = wav_bytes::<i16>(3, 16, hound::SampleFormat::Int, &[16384, 8192, 1, -16384, -8192, 2]);
        let (l, r, _) = read_all(b, 1);
        assert_eq!((l, r), (vec![0.5, -0.5], vec![0.25, -0.25]));
    }

    #[test]
    fn trim_head_consumes_latency_across_blocks() {
        let mut skip = 300;
        assert_eq!(trim_head(&mut skip, 128), 128);
        assert_eq!(trim_head(&mut skip, 128), 128);
        assert_eq!(trim_head(&mut skip, 128), 44);
        assert_eq!(skip, 0);
        assert_eq!(trim_head(&mut skip, 128), 0);
    }

    #[test]
    fn silence_detector_needs_a_full_quarter_second() {
        let mut d = SilenceDetector::new(1000.0); // 250 frames needed
        let quiet = vec![1e-6f32; 200];
        assert!(!d.feed(&quiet, &quiet));
        // A loud sample resets the run.
        assert!(!d.feed(&[0.5], &[0.0]));
        assert!(!d.feed(&quiet, &quiet));
        assert!(d.feed(&quiet[..50], &quiet[..50]));
        // Just above −90 dBFS is still signal.
        let mut d = SilenceDetector::new(1000.0);
        let hum = vec![4e-5f32; 1000];
        assert!(!d.feed(&hum, &hum));
    }

    #[test]
    fn throttle_limits_rate() {
        let mut t = Throttle::new(Duration::from_millis(100));
        let t0 = Instant::now();
        assert!(t.ready(t0));
        assert!(!t.ready(t0 + Duration::from_millis(50)));
        assert!(!t.ready(t0 + Duration::from_millis(99)));
        assert!(t.ready(t0 + Duration::from_millis(100)));
        assert!(!t.ready(t0 + Duration::from_millis(150)));
        assert!(t.ready(t0 + Duration::from_millis(250)));
    }

    /// Pure delay: reports nothing, just shifts by `d` frames.
    struct Delay {
        buf: std::collections::VecDeque<(f32, f32)>,
    }
    impl Delay {
        fn new(d: usize) -> Self {
            Self { buf: std::iter::repeat_n((0.0, 0.0), d).collect() }
        }
    }
    impl RtProc for Delay {
        fn process(&mut self, l: &mut [f32], r: &mut [f32]) {
            for i in 0..l.len() {
                self.buf.push_back((l[i], r[i]));
                let (a, b) = self.buf.pop_front().unwrap();
                l[i] = a;
                r[i] = b;
            }
        }
    }

    /// One-pole decay "reverb": rings after the input stops.
    struct Ring(f32);
    impl RtProc for Ring {
        fn process(&mut self, l: &mut [f32], r: &mut [f32]) {
            for i in 0..l.len() {
                self.0 = self.0 * 0.99 + l[i];
                l[i] = self.0 * 0.01;
                r[i] = l[i];
            }
        }
    }

    fn chain_of(procs: Vec<Box<dyn RtProc>>) -> RtChain {
        RtChain {
            slots: procs
                .into_iter()
                .enumerate()
                .map(|(i, proc)| RtSlot { key: i.to_string(), bypass: Arc::new(AtomicBool::new(false)), proc })
                .collect(),
            sample_rate: 1000.0,
        }
    }

    fn run(chain: &mut RtChain, plan: &Plan, input: &[f32]) -> (Vec<f32>, Rendered, Vec<(f64, &'static str)>) {
        let mut pos = 0;
        let mut out = Vec::new();
        let mut prog = Vec::new();
        let done = render_stream(
            chain,
            plan,
            input.len() as u64,
            |l, r| {
                let n = (input.len() - pos).min(l.len());
                l[..n].copy_from_slice(&input[pos..pos + n]);
                r[..n].copy_from_slice(&input[pos..pos + n]);
                pos += n;
                Ok(n)
            },
            |l, r| {
                assert_eq!(l, r);
                out.extend_from_slice(l);
                Ok(())
            },
            |f, p| prog.push((f, p)),
        )
        .unwrap();
        (out, done, prog)
    }

    #[test]
    fn empty_chain_copies_input_exactly() {
        let input: Vec<f32> = (0..1000).map(|i| (i as f32 * 0.01).sin()).collect();
        let plan = Plan { latency: 0, tail_cap: 0, block: 64, sample_rate: 1000.0 };
        let (out, done, prog) = run(&mut RtChain::default(), &plan, &input);
        assert_eq!(out, input);
        assert_eq!(done, Rendered { frames: 1000, tail_frames: 0 });
        assert_eq!(prog.last().unwrap().0, 1.0);
        assert!(prog.windows(2).all(|w| w[0].0 <= w[1].0));
    }

    #[test]
    fn latency_is_compensated_sample_exact() {
        // Two delays (37 + 100) reported as 137 frames of latency, odd block.
        let input: Vec<f32> = (0..500).map(|i| i as f32).collect();
        let mut chain = chain_of(vec![Box::new(Delay::new(37)), Box::new(Delay::new(100))]);
        let plan = Plan { latency: 137, tail_cap: 0, block: 64, sample_rate: 1000.0 };
        let (out, done, _) = run(&mut chain, &plan, &input);
        assert_eq!(out, input);
        assert_eq!(done.frames, 500);
        // Latency longer than the input still works.
        let mut chain = chain_of(vec![Box::new(Delay::new(900))]);
        let plan = Plan { latency: 900, tail_cap: 0, block: 64, sample_rate: 1000.0 };
        let (out, _, _) = run(&mut chain, &plan, &input);
        assert_eq!(out, input);
    }

    #[test]
    fn tail_stops_on_silence_or_cap() {
        let mut input = vec![0.0f32; 100];
        input[0] = 1.0;
        // 0.99^n * 0.01 < 3.16e-5 after ~575 frames; +250 frames hold.
        let mut chain = chain_of(vec![Box::new(Ring(0.0))]);
        let plan = Plan { latency: 0, tail_cap: 10_000, block: 64, sample_rate: 1000.0 };
        let (out, done, prog) = run(&mut chain, &plan, &input);
        assert!(done.tail_frames > 400 && done.tail_frames < 1000, "{done:?}");
        assert_eq!(out.len() as u64, 100 + done.tail_frames);
        assert!(out[100] > 0.0);
        assert!(prog.iter().any(|p| p.1 == "tail"));

        let mut chain = chain_of(vec![Box::new(Ring(0.0))]);
        let plan = Plan { latency: 0, tail_cap: 200, block: 64, sample_rate: 1000.0 };
        let (out, done, _) = run(&mut chain, &plan, &input);
        assert_eq!((out.len(), done.tail_frames), (300, 200));
    }
}
