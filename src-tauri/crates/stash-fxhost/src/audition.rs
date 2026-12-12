//! Live audition (take-editor track FX): play a WAV through the current
//! chain to an OUTPUT device only, looping a range, so plugin tweaks are heard
//! while the window is open — no input device, no `start` needed.
//!
//! Threads:
//! - **reader** (`fx-audition-read`): decodes the file (any WAV the offline
//!   render reads) into an SPSC ring of interleaved stereo frames, following
//!   the loop plan (seeks back to the loop start at its end). Nothing is
//!   decoded on the audio thread, and nothing is held in memory beyond the
//!   ring (~2 s), so a take of any length auditions.
//! - **audio** (cpal output callback): pulls blocks from the ring, runs them
//!   through the chain at the FILE's rate and writes them out — through a
//!   cubic resampler when the device can't open at that rate. An underrun
//!   plays silence (still through the chain, so tails ring on).
//! - **report** (`fx-audition-report`): `audition {pos_ms, playing}` and
//!   `meter {out}` events at ~10 Hz.
//!
//! The position comes from the frames the callback consumed, mapped through
//! the same loop plan the reader follows ([`LoopPlan::pos_at`]).

use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use cpal::traits::{DeviceTrait, StreamTrait};
use cpal::{FromSample, Sample, SizedSample};
use serde::Deserialize;
use serde_json::json;

use crate::chain::RtChain;
use crate::proto::event;
use crate::render::WavIn;

/// Frames the callback runs through the chain at a time.
const BLOCK: usize = 256;
/// Frames the reader decodes at a time.
const CHUNK: usize = 4096;
/// Ring length (s of file audio).
const RING_SEC: usize = 2;
/// The stream starts once this much is decoded (s), or after [`PREFILL_WAIT`].
const PREFILL_SEC: f64 = 0.25;
const PREFILL_WAIT: Duration = Duration::from_millis(500);
const REPORT_EVERY: Duration = Duration::from_millis(100);

#[derive(Debug, Clone, Deserialize)]
pub struct AuditionArgs {
    pub path: String,
    #[serde(default)]
    pub start_ms: Option<f64>,
    #[serde(default)]
    pub loop_from_ms: Option<f64>,
    #[serde(default)]
    pub loop_to_ms: Option<f64>,
    /// Output device name (default output when absent).
    #[serde(default)]
    pub output: Option<String>,
    /// Linear output gain (0..4, default 1).
    #[serde(default)]
    pub gain: Option<f32>,
}

// ------------------------------------------------------------ loop plan (pure)

/// Where playback starts and which range repeats, in frames of the file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LoopPlan {
    pub start: u64,
    pub from: u64,
    pub to: u64,
}

impl LoopPlan {
    /// `len` frames in the file; `range` = the loop (else the whole file). A
    /// start outside the loop starts at the loop's beginning (like the
    /// editor's transport). `None` for an empty file.
    pub fn new(len: u64, start: u64, range: Option<(u64, u64)>) -> Option<Self> {
        if len == 0 {
            return None;
        }
        let (from, to) = match range {
            Some((a, b)) if b.min(len) > a.min(len) => (a.min(len), b.min(len)),
            _ => (0, len),
        };
        let start = if (from..to).contains(&start) { start } else { from };
        Some(Self { start, from, to })
    }

    /// From milliseconds at `rate`.
    pub fn from_ms(len: u64, rate: u32, start_ms: Option<f64>, range_ms: Option<(f64, f64)>) -> Option<Self> {
        let f = |ms: f64| (ms.max(0.0) * rate as f64 / 1000.0).round() as u64;
        Self::new(len, start_ms.map(f).unwrap_or(0), range_ms.map(|(a, b)| (f(a), f(b))))
    }

    /// The file frame playing after `consumed` frames.
    pub fn pos_at(&self, consumed: u64) -> u64 {
        let first = self.to - self.start;
        if consumed < first {
            self.start + consumed
        } else {
            self.from + (consumed - first) % (self.to - self.from)
        }
    }

    /// Frames to read from `cur` before wrapping back to `from`.
    pub fn until_wrap(&self, cur: u64) -> u64 {
        self.to.saturating_sub(cur)
    }
}

// ------------------------------------------------------------ resampler (pure)

/// Streaming cubic (Catmull-Rom) resampler over stereo frames: one output
/// frame per call, pulling source frames as needed. A few frames of
/// latency (three source frames); no allocation.
#[derive(Debug, Clone)]
pub struct Resampler {
    /// Source frames per output frame.
    step: f64,
    /// Fraction between `h[1]` and `h[2]`.
    frac: f64,
    h: [[f32; 2]; 4],
}

impl Resampler {
    pub fn new(src_rate: u32, dst_rate: u32) -> Self {
        Self { step: src_rate as f64 / dst_rate.max(1) as f64, frac: 0.0, h: [[0.0; 2]; 4] }
    }

    pub fn next_frame(&mut self, mut pull: impl FnMut() -> [f32; 2]) -> [f32; 2] {
        while self.frac >= 1.0 {
            self.frac -= 1.0;
            self.h = [self.h[1], self.h[2], self.h[3], pull()];
        }
        let t = self.frac as f32;
        let mut out = [0.0f32; 2];
        for (c, o) in out.iter_mut().enumerate() {
            let (p0, p1, p2, p3) = (self.h[0][c], self.h[1][c], self.h[2][c], self.h[3][c]);
            *o = p1
                + 0.5
                    * t
                    * (p2 - p0 + t * (2.0 * p0 - 5.0 * p1 + 4.0 * p2 - p3 + t * (3.0 * (p1 - p2) + p3 - p0)));
        }
        self.frac += self.step;
        out
    }
}

// ------------------------------------------------------------ runtime

#[derive(Default)]
struct Peak(AtomicU32);

impl Peak {
    fn feed(&self, v: f32) {
        let p = v.abs();
        // Only the audio thread raises it; a racing `take` at worst drops one
        // block's peak from the meter.
        if p > f32::from_bits(self.0.load(Ordering::Relaxed)) {
            self.0.store(p.to_bits(), Ordering::Relaxed);
        }
    }
    fn take(&self) -> f32 {
        f32::from_bits(self.0.swap(0, Ordering::Relaxed))
    }
}

/// The callback's source: ring → chain-processed block at the file's rate.
struct Source {
    rx: rtrb::Consumer<f32>,
    chain: Arc<Mutex<RtChain>>,
    l: Vec<f32>,
    r: Vec<f32>,
    pos: usize,
    len: usize,
    consumed: Arc<AtomicU64>,
}

impl Source {
    fn next(&mut self) -> [f32; 2] {
        if self.pos >= self.len {
            self.refill();
        }
        let f = [self.l[self.pos], self.r[self.pos]];
        self.pos += 1;
        f
    }

    fn refill(&mut self) {
        let n = (self.rx.slots() / 2).min(BLOCK);
        let n = if n == 0 {
            // Underrun (or the reader is seeking): silence through the chain.
            self.l[..BLOCK / 4].fill(0.0);
            self.r[..BLOCK / 4].fill(0.0);
            BLOCK / 4
        } else {
            if let Ok(chunk) = self.rx.read_chunk(n * 2) {
                let (a, b) = chunk.as_slices();
                for (k, s) in a.iter().chain(b.iter()).enumerate() {
                    if k % 2 == 0 {
                        self.l[k / 2] = *s;
                    } else {
                        self.r[k / 2] = *s;
                    }
                }
                chunk.commit_all();
            }
            self.consumed.fetch_add(n as u64, Ordering::Relaxed);
            n
        };
        match self.chain.try_lock() {
            Ok(mut c) => c.process(&mut self.l[..n], &mut self.r[..n]),
            // The controller is swapping the chain: drop this block to silence
            // rather than leak it dry.
            Err(_) => {
                self.l[..n].fill(0.0);
                self.r[..n].fill(0.0);
            }
        }
        self.pos = 0;
        self.len = n;
    }
}

struct Player {
    ch: usize,
    src: Source,
    rs: Option<Resampler>,
    gain: f32,
    peaks: Arc<[Peak; 2]>,
}

impl Player {
    fn run<T: Sample + FromSample<f32>>(&mut self, out: &mut [T]) {
        let ch = self.ch.max(1);
        let Player { src, rs, gain, peaks, .. } = self;
        for frame in out.chunks_mut(ch) {
            let [l, r] = match rs {
                Some(rs) => rs.next_frame(|| src.next()),
                None => src.next(),
            };
            let (l, r) = (l * *gain, r * *gain);
            peaks[0].feed(l);
            peaks[1].feed(r);
            if frame.len() == 1 {
                frame[0] = T::from_sample(0.5 * (l + r));
            } else {
                frame[0] = T::from_sample(l);
                frame[1] = T::from_sample(r);
                for s in frame.iter_mut().skip(2) {
                    *s = T::from_sample(0.0f32);
                }
            }
        }
    }
}

/// A WAV opened for audition (the controller sets the plugins up at its rate
/// before [`Audition::start`]).
pub struct Prepared {
    wav: WavIn<std::io::BufReader<std::fs::File>>,
    pub rate: u32,
    pub plan: LoopPlan,
}

pub fn prepare(a: &AuditionArgs) -> Result<Prepared, String> {
    let wav = WavIn::open(&a.path)?;
    let rate = wav.sample_rate();
    if rate == 0 {
        return Err("the audition file has no sample rate".into());
    }
    let range = a.loop_from_ms.zip(a.loop_to_ms);
    let plan = LoopPlan::from_ms(wav.frames(), rate, a.start_ms, range).ok_or("the audition file is empty")?;
    Ok(Prepared { wav, rate, plan })
}

/// A running audition. Dropping it stops the stream and its threads and
/// reports `audition {playing: false}`.
pub struct Audition {
    stream: Option<cpal::Stream>,
    stop: Arc<AtomicBool>,
    consumed: Arc<AtomicU64>,
    plan: LoopPlan,
    rate: u32,
    pub output_name: String,
    pub device_rate: u32,
}

impl Audition {
    pub fn start(p: Prepared, a: &AuditionArgs, chain: Arc<Mutex<RtChain>>) -> Result<Audition, String> {
        let Prepared { mut wav, rate, plan } = p;
        let dev = crate::engine::find_device(false, a.output.as_deref())?;
        let file_sr = cpal::SampleRate(rate);
        let direct = dev
            .supported_output_configs()
            .map_err(|e| e.to_string())?
            .filter(|c| c.min_sample_rate() <= file_sr && c.max_sample_rate() >= file_sr)
            .max_by_key(|c| (c.sample_format() == cpal::SampleFormat::F32, c.channels().min(2)));
        let supported = match direct {
            Some(c) => c.with_sample_rate(file_sr),
            None => dev.default_output_config().map_err(|e| e.to_string())?,
        };
        let device_rate = supported.sample_rate().0;
        let conf = cpal::StreamConfig {
            channels: supported.channels(),
            sample_rate: supported.sample_rate(),
            buffer_size: cpal::BufferSize::Default,
        };

        let stop = Arc::new(AtomicBool::new(false));
        let consumed = Arc::new(AtomicU64::new(0));
        let decoded = Arc::new(AtomicU64::new(0));
        let (mut tx, rx) = rtrb::RingBuffer::<f32>::new(rate as usize * RING_SEC * 2);
        wav.seek(plan.start)?;
        {
            let (stop, decoded) = (stop.clone(), decoded.clone());
            std::thread::Builder::new()
                .name("fx-audition-read".into())
                .spawn(move || {
                    let (mut l, mut r) = (vec![0.0f32; CHUNK], vec![0.0f32; CHUNK]);
                    let mut cur = plan.start;
                    while !stop.load(Ordering::Relaxed) {
                        if tx.slots() < CHUNK * 2 {
                            std::thread::sleep(Duration::from_millis(5));
                            continue;
                        }
                        let want = (CHUNK as u64).min(plan.until_wrap(cur)) as usize;
                        let got = match wav.read(&mut l[..want], &mut r[..want]) {
                            Ok(n) => n,
                            Err(e) => {
                                event("error", json!({ "message": format!("audition: {e}") }));
                                break;
                            }
                        };
                        for i in 0..got {
                            let _ = tx.push(l[i]);
                            let _ = tx.push(r[i]);
                        }
                        cur += got as u64;
                        decoded.fetch_add(got as u64, Ordering::Relaxed);
                        if got < want || cur >= plan.to {
                            if got == 0 && cur == plan.from {
                                break; // nothing to read at all
                            }
                            cur = plan.from;
                            if let Err(e) = wav.seek(cur) {
                                event("error", json!({ "message": format!("audition: {e}") }));
                                break;
                            }
                        }
                    }
                })
                .map_err(|e| e.to_string())?;
        }
        // Let the ring fill a little so the first callbacks don't underrun.
        let want = (rate as f64 * PREFILL_SEC) as u64;
        let t0 = std::time::Instant::now();
        while decoded.load(Ordering::Relaxed) < want && t0.elapsed() < PREFILL_WAIT {
            std::thread::sleep(Duration::from_millis(5));
        }

        {
            let mut c = chain.lock().map_err(|e| e.to_string())?;
            c.sample_rate = rate as f64;
            for s in &mut c.slots {
                s.proc.set_sample_rate(rate as f64);
            }
        }
        let peaks = Arc::new([Peak::default(), Peak::default()]);
        let player = Player {
            ch: conf.channels as usize,
            src: Source { rx, chain, l: vec![0.0; BLOCK], r: vec![0.0; BLOCK], pos: 0, len: 0, consumed: consumed.clone() },
            rs: (device_rate != rate).then(|| Resampler::new(rate, device_rate)),
            gain: a.gain.unwrap_or(1.0).clamp(0.0, 4.0),
            peaks: peaks.clone(),
        };
        let stream = build(&dev, supported.sample_format(), &conf, player).inspect_err(|_| stop.store(true, Ordering::Relaxed))?;
        stream.play().map_err(|e| {
            stop.store(true, Ordering::Relaxed);
            e.to_string()
        })?;
        {
            let (stop, consumed) = (stop.clone(), consumed.clone());
            std::thread::Builder::new()
                .name("fx-audition-report".into())
                .spawn(move || {
                    while !stop.load(Ordering::Relaxed) {
                        std::thread::sleep(REPORT_EVERY);
                        if stop.load(Ordering::Relaxed) {
                            break;
                        }
                        let pos = plan.pos_at(consumed.load(Ordering::Relaxed));
                        event("audition", json!({ "pos_ms": frames_to_ms(pos, rate), "playing": true }));
                        event("meter", json!({ "in": [0.0, 0.0], "out": [peaks[0].take(), peaks[1].take()], "rec_frames": 0 }));
                    }
                })
                .map_err(|e| e.to_string())?;
        }
        Ok(Audition {
            stream: Some(stream),
            stop,
            consumed,
            plan,
            rate,
            output_name: dev.name().unwrap_or_default(),
            device_rate,
        })
    }

    pub fn pos_ms(&self) -> f64 {
        frames_to_ms(self.plan.pos_at(self.consumed.load(Ordering::Relaxed)), self.rate)
    }

    pub fn info(&self) -> serde_json::Value {
        json!({
            "sample_rate": self.rate,
            "device_rate": self.device_rate,
            "output": self.output_name,
            "pos_ms": self.pos_ms(),
            "loop_from_ms": frames_to_ms(self.plan.from, self.rate),
            "loop_to_ms": frames_to_ms(self.plan.to, self.rate),
        })
    }
}

impl Drop for Audition {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        let pos = self.pos_ms();
        drop(self.stream.take());
        event("audition", json!({ "pos_ms": pos, "playing": false }));
    }
}

fn frames_to_ms(frames: u64, rate: u32) -> f64 {
    (frames as f64 * 1000.0 / rate.max(1) as f64 * 10.0).round() / 10.0
}

fn build(dev: &cpal::Device, fmt: cpal::SampleFormat, conf: &cpal::StreamConfig, p: Player) -> Result<cpal::Stream, String> {
    fn go<T: SizedSample + FromSample<f32>>(dev: &cpal::Device, conf: &cpal::StreamConfig, mut p: Player) -> Result<cpal::Stream, String> {
        let err = |e: cpal::StreamError| event("stream_error", json!({ "message": e.to_string() }));
        dev.build_output_stream::<T, _, _>(conf, move |d, _| p.run(d), err, None).map_err(|e| e.to_string())
    }
    match fmt {
        cpal::SampleFormat::F32 => go::<f32>(dev, conf, p),
        cpal::SampleFormat::I16 => go::<i16>(dev, conf, p),
        cpal::SampleFormat::I32 => go::<i32>(dev, conf, p),
        cpal::SampleFormat::U16 => go::<u16>(dev, conf, p),
        f => Err(format!("unsupported output sample format {f:?}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loop_plan_positions_and_wraps() {
        // 10 s at 1 kHz, loop 2–5 s, start at 3 s.
        let p = LoopPlan::new(10_000, 3_000, Some((2_000, 5_000))).unwrap();
        assert_eq!(p, LoopPlan { start: 3_000, from: 2_000, to: 5_000 });
        assert_eq!(p.pos_at(0), 3_000);
        assert_eq!(p.pos_at(1_999), 4_999);
        assert_eq!(p.pos_at(2_000), 2_000, "wraps to the loop start");
        assert_eq!(p.pos_at(2_000 + 3_000 * 7 + 5), 2_005, "and keeps wrapping");
        assert_eq!(p.until_wrap(4_000), 1_000);
        // A start outside the loop starts at its beginning.
        assert_eq!(LoopPlan::new(10_000, 7_000, Some((2_000, 5_000))).unwrap().start, 2_000);
        assert_eq!(LoopPlan::new(10_000, 1_000, Some((2_000, 5_000))).unwrap().start, 2_000);
        // No / empty / inverted range → the whole file; past the end → 0.
        let w = LoopPlan::new(10_000, 12_000, None).unwrap();
        assert_eq!(w, LoopPlan { start: 0, from: 0, to: 10_000 });
        assert_eq!(LoopPlan::new(10_000, 500, Some((5_000, 5_000))).unwrap(), LoopPlan { start: 500, from: 0, to: 10_000 });
        assert_eq!(LoopPlan::new(10_000, 500, Some((6_000, 4_000))).unwrap().from, 0);
        // A range past the end is clipped.
        assert_eq!(LoopPlan::new(10_000, 9_000, Some((8_000, 60_000))).unwrap(), LoopPlan { start: 9_000, from: 8_000, to: 10_000 });
        assert!(LoopPlan::new(0, 0, None).is_none());
        // From ms at 48 kHz.
        let m = LoopPlan::from_ms(480_000, 48_000, Some(1_500.0), Some((1_000.0, 2_000.0))).unwrap();
        assert_eq!(m, LoopPlan { start: 72_000, from: 48_000, to: 96_000 });
        assert_eq!(frames_to_ms(m.pos_at(48_000), 48_000), 1_500.0);
    }

    fn run(rs: &mut Resampler, src: &[f32], n: usize) -> Vec<f32> {
        let mut i = 0;
        (0..n)
            .map(|_| {
                rs.next_frame(|| {
                    let v = src.get(i).copied().unwrap_or(0.0);
                    i += 1;
                    [v, -v]
                })
            })
            .map(|[l, r]| {
                assert_eq!(l, -r);
                l
            })
            .collect()
    }

    #[test]
    fn resampler_identity_and_ratios() {
        // Same rate: the input delayed by two frames, exactly.
        let src: Vec<f32> = (0..64).map(|i| (i as f32 * 0.3).sin()).collect();
        let out = run(&mut Resampler::new(48_000, 48_000), &src, 40);
        for k in 3..40 {
            assert!((out[k] - src[k - 3]).abs() < 1e-6, "{k}: {} vs {}", out[k], src[k - 3]);
        }
        // A linear ramp stays linear under cubic interpolation (any ratio).
        let ramp: Vec<f32> = (0..2_000).map(|i| i as f32).collect();
        let up = run(&mut Resampler::new(44_100, 48_000), &ramp, 1_000);
        let step = 44_100.0 / 48_000.0;
        for k in 10..1_000 {
            let d = up[k] - up[k - 1];
            assert!((d - step).abs() < 1e-3, "{k}: slope {d}");
        }
        // Downsampling consumes source frames at the ratio.
        let mut pulled = 0usize;
        let mut rs = Resampler::new(96_000, 48_000);
        for _ in 0..1_000 {
            rs.next_frame(|| {
                pulled += 1;
                [0.0, 0.0]
            });
        }
        assert!((1_997..=2_001).contains(&pulled), "{pulled}");
        // A sine survives 48k → 44.1k with small error.
        let f = 440.0f32;
        let sine: Vec<f32> = (0..48_000).map(|i| (2.0 * std::f32::consts::PI * f * i as f32 / 48_000.0).sin()).collect();
        let down = run(&mut Resampler::new(48_000, 44_100), &sine, 40_000);
        let delay = 3.0 * 44_100.0 / 48_000.0; // three source frames
        let mut worst = 0.0f32;
        for (k, v) in down.iter().enumerate().skip(100) {
            let t = (k as f32 - delay) / 44_100.0;
            worst = worst.max((v - (2.0 * std::f32::consts::PI * f * t).sin()).abs());
        }
        assert!(worst < 0.01, "worst error {worst}");
    }
}
