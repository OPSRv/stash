//! Audio I/O: interface input → plugin chain → monitor output, plus a
//! lock-free tap into a WAV writer thread for takes.
//!
//! Two cpal streams (input + output may be different devices) bridged by an
//! SPSC ring. Processing happens in the input callback, so the recorded take
//! is exactly what the player hears, minus the output-side buffering.

use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{FromSample, Sample, SizedSample};
use serde::Serialize;
use serde_json::json;

use crate::chain::RtChain;
use crate::proto::{event, Channel, StartArgs};

#[derive(Debug, Clone, Serialize)]
pub struct DeviceInfo {
    pub name: String,
    pub channels: u16,
    pub sample_rate: u32,
    pub default: bool,
}

pub fn list_devices() -> serde_json::Value {
    let host = cpal::default_host();
    let def_in = host.default_input_device().and_then(|d| d.name().ok());
    let def_out = host.default_output_device().and_then(|d| d.name().ok());
    let collect = |it: Option<Vec<cpal::Device>>, input: bool, def: &Option<String>| -> Vec<DeviceInfo> {
        it.unwrap_or_default()
            .into_iter()
            .filter_map(|d| {
                let name = d.name().ok()?;
                let cfg = if input { d.default_input_config() } else { d.default_output_config() }.ok()?;
                Some(DeviceInfo {
                    default: def.as_deref() == Some(name.as_str()),
                    channels: cfg.channels(),
                    sample_rate: cfg.sample_rate().0,
                    name,
                })
            })
            .collect()
    };
    let ins = collect(host.input_devices().ok().map(|i| i.collect()), true, &def_in);
    let outs = collect(host.output_devices().ok().map(|i| i.collect()), false, &def_out);
    json!({ "inputs": ins, "outputs": outs })
}

pub(crate) fn find_device(input: bool, name: Option<&str>) -> Result<cpal::Device, String> {
    let host = cpal::default_host();
    if let Some(name) = name.filter(|n| !n.is_empty()) {
        let devs = if input { host.input_devices() } else { host.output_devices() }
            .map_err(|e| e.to_string())?;
        for d in devs {
            if d.name().ok().as_deref() == Some(name) {
                return Ok(d);
            }
        }
        return Err(format!("{} device \"{name}\" not found", if input { "input" } else { "output" }));
    }
    if input { host.default_input_device() } else { host.default_output_device() }
        .ok_or_else(|| format!("no default {} device", if input { "input" } else { "output" }))
}

/// Native rate of the input device — plugins are configured for it before the
/// streams start.
pub fn input_rate(name: Option<&str>) -> Result<u32, String> {
    let d = find_device(true, name)?;
    Ok(d.default_input_config().map_err(|e| e.to_string())?.sample_rate().0)
}

/// Peak meter stored as f32 bits; the meter thread swaps it back to 0.
#[derive(Default)]
struct Peak(AtomicU32);

impl Peak {
    fn feed(&self, buf: &[f32]) {
        let p = buf.iter().fold(0.0f32, |m, s| m.max(s.abs()));
        let _ = self.0.fetch_update(Ordering::Relaxed, Ordering::Relaxed, |cur| {
            (p > f32::from_bits(cur)).then_some(p.to_bits())
        });
    }
    fn take(&self) -> f32 {
        f32::from_bits(self.0.swap(0, Ordering::Relaxed))
    }
}

/// Live knobs the callbacks read every block.
pub struct Live {
    pub monitor: AtomicBool,
    pub monitor_gain: AtomicU32,
    pub input_gain: AtomicU32,
    pub channel: AtomicU32,
}

impl Live {
    fn new(a: &StartArgs) -> Self {
        Self {
            monitor: AtomicBool::new(a.monitor),
            monitor_gain: AtomicU32::new(a.monitor_gain.to_bits()),
            input_gain: AtomicU32::new(a.input_gain.to_bits()),
            channel: AtomicU32::new(channel_code(a.channel)),
        }
    }
}

pub fn channel_code(c: Channel) -> u32 {
    match c {
        Channel::Stereo => 0,
        Channel::Left => 1,
        Channel::Right => 2,
    }
}

/// Shared between the input callback and the record controller.
#[derive(Default)]
struct RecShared {
    armed: AtomicBool,
    /// Unix time (ns) at which the first recorded frame hit the converter.
    first_ns: AtomicU64,
    frames: AtomicU64,
}

enum WriterMsg {
    Open(String, u32, mpsc::Sender<Result<(), String>>),
    Close(mpsc::Sender<Result<u64, String>>),
}

pub struct Engine {
    _input: cpal::Stream,
    _output: cpal::Stream,
    pub live: Arc<Live>,
    pub sample_rate: u32,
    pub buffer: Option<u32>,
    pub input_name: String,
    pub output_name: String,
    rec: Arc<RecShared>,
    rec_path: Option<String>,
    writer: mpsc::Sender<WriterMsg>,
    stop_meter: Arc<AtomicBool>,
}

#[derive(Debug, Serialize)]
pub struct TakeInfo {
    pub path: String,
    pub frames: u64,
    pub sample_rate: u32,
    /// Wall-clock time of the first sample, for aligning with the video.
    pub start_unix_ms: f64,
}

impl Engine {
    pub fn start(a: &StartArgs, chain: Arc<Mutex<RtChain>>) -> Result<Engine, String> {
        let in_dev = find_device(true, a.input.as_deref())?;
        let out_dev = find_device(false, a.output.as_deref())?;
        let in_cfg = in_dev.default_input_config().map_err(|e| e.to_string())?;
        let sr = in_cfg.sample_rate();
        let in_ch = in_cfg.channels() as usize;

        // Output must run at the input's rate — no resampler in the path.
        let out_supported = out_dev
            .supported_output_configs()
            .map_err(|e| e.to_string())?
            .filter(|c| c.min_sample_rate() <= sr && c.max_sample_rate() >= sr)
            .max_by_key(|c| (c.sample_format() == cpal::SampleFormat::F32, c.channels().min(2)))
            .ok_or_else(|| {
                format!("the output device can't run at {} Hz like the input — pick another output", sr.0)
            })?
            .with_sample_rate(sr);
        let out_ch = out_supported.channels() as usize;

        let buffer = a.buffer.filter(|b| (16..=4096).contains(b));
        let fixed = |range: &cpal::SupportedBufferSize| match (buffer, range) {
            (Some(b), cpal::SupportedBufferSize::Range { min, max }) if b >= *min && b <= *max => {
                cpal::BufferSize::Fixed(b)
            }
            _ => cpal::BufferSize::Default,
        };
        let in_conf = cpal::StreamConfig {
            channels: in_cfg.channels(),
            sample_rate: sr,
            buffer_size: fixed(in_cfg.buffer_size()),
        };
        let out_conf = cpal::StreamConfig {
            channels: out_supported.channels(),
            sample_rate: sr,
            buffer_size: fixed(out_supported.buffer_size()),
        };

        {
            let mut c = chain.lock().unwrap();
            c.sample_rate = sr.0 as f64;
            for s in &mut c.slots {
                s.proc.set_sample_rate(sr.0 as f64);
            }
        }

        let live = Arc::new(Live::new(a));
        let rec = Arc::new(RecShared::default());
        let peaks = Arc::new([Peak::default(), Peak::default(), Peak::default(), Peak::default()]);

        // Monitor ring: ~1 s of stereo, prefilled with one buffer of silence so
        // output jitter doesn't underrun on the first callbacks.
        let ring_frames = sr.0 as usize;
        let (mut mon_tx, mon_rx) = rtrb::RingBuffer::<f32>::new(ring_frames * 2);
        let prefill = buffer.unwrap_or(256) as usize * 2;
        for _ in 0..prefill * 2 {
            let _ = mon_tx.push(0.0);
        }
        let (rec_tx, rec_rx) = rtrb::RingBuffer::<f32>::new(ring_frames * 2 * 4);
        let writer = spawn_writer(rec_rx);

        let err_cb = |e: cpal::StreamError| event("stream_error", json!({ "message": e.to_string() }));

        let input = build_input(
            &in_dev,
            in_cfg.sample_format(),
            &in_conf,
            InputState {
                ch: in_ch,
                chain,
                live: live.clone(),
                rec: rec.clone(),
                peaks: peaks.clone(),
                mon_tx,
                rec_tx,
                l: vec![0.0; 8192],
                r: vec![0.0; 8192],
                max_backlog: (prefill * 4).max(4096),
            },
            err_cb,
        )?;
        let output = build_output(
            &out_dev,
            out_supported.sample_format(),
            &out_conf,
            OutputState {
                ch: out_ch,
                rx: mon_rx,
                live: live.clone(),
                peaks: peaks.clone(),
                backlog_limit: (prefill * 8).max(8192) * 2,
            },
            err_cb,
        )?;
        input.play().map_err(|e| e.to_string())?;
        output.play().map_err(|e| e.to_string())?;

        let stop_meter = Arc::new(AtomicBool::new(false));
        {
            let stop = stop_meter.clone();
            let peaks = peaks.clone();
            let rec = rec.clone();
            std::thread::Builder::new()
                .name("fx-meter".into())
                .spawn(move || {
                    while !stop.load(Ordering::Relaxed) {
                        std::thread::sleep(Duration::from_millis(50));
                        event(
                            "meter",
                            json!({
                                "in": [peaks[0].take(), peaks[1].take()],
                                "out": [peaks[2].take(), peaks[3].take()],
                                "rec_frames": rec.frames.load(Ordering::Relaxed),
                            }),
                        );
                    }
                })
                .map_err(|e| e.to_string())?;
        }

        Ok(Engine {
            _input: input,
            _output: output,
            live,
            sample_rate: sr.0,
            buffer,
            input_name: in_dev.name().unwrap_or_default(),
            output_name: out_dev.name().unwrap_or_default(),
            rec,
            rec_path: None,
            writer,
            stop_meter,
        })
    }

    pub fn record_start(&mut self, path: String) -> Result<(), String> {
        if self.rec.armed.load(Ordering::Relaxed) {
            return Err("already recording".into());
        }
        let (tx, rx) = mpsc::channel();
        self.writer
            .send(WriterMsg::Open(path.clone(), self.sample_rate, tx))
            .map_err(|_| "writer gone")?;
        rx.recv_timeout(Duration::from_secs(5)).map_err(|_| "writer timeout")??;
        self.rec.first_ns.store(0, Ordering::Relaxed);
        self.rec.frames.store(0, Ordering::Relaxed);
        self.rec.armed.store(true, Ordering::Release);
        self.rec_path = Some(path);
        Ok(())
    }

    pub fn record_stop(&mut self) -> Result<TakeInfo, String> {
        let path = self.rec_path.take().ok_or("not recording")?;
        self.rec.armed.store(false, Ordering::Release);
        // Let an in-flight callback finish pushing before the writer drains.
        std::thread::sleep(Duration::from_millis(30));
        let (tx, rx) = mpsc::channel();
        self.writer.send(WriterMsg::Close(tx)).map_err(|_| "writer gone")?;
        let frames = rx.recv_timeout(Duration::from_secs(10)).map_err(|_| "writer timeout")??;
        let ns = self.rec.first_ns.load(Ordering::Relaxed);
        Ok(TakeInfo {
            path,
            frames,
            sample_rate: self.sample_rate,
            start_unix_ms: ns as f64 / 1e6,
        })
    }

    pub fn recording(&self) -> bool {
        self.rec_path.is_some()
    }
}

impl Drop for Engine {
    fn drop(&mut self) {
        self.stop_meter.store(true, Ordering::Relaxed);
        if self.rec_path.is_some() {
            let _ = self.record_stop();
        }
    }
}

fn spawn_writer(mut rx: rtrb::Consumer<f32>) -> mpsc::Sender<WriterMsg> {
    let (tx, ctl) = mpsc::channel::<WriterMsg>();
    std::thread::Builder::new()
        .name("fx-writer".into())
        .spawn(move || {
            let mut file: Option<hound::WavWriter<std::io::BufWriter<std::fs::File>>> = None;
            let mut frames: u64 = 0;
            let mut drain = |file: &mut Option<hound::WavWriter<_>>, frames: &mut u64| {
                let n = rx.slots();
                if n == 0 {
                    return;
                }
                if let Ok(chunk) = rx.read_chunk(n) {
                    let (a, b) = chunk.as_slices();
                    if let Some(w) = file.as_mut() {
                        for s in a.iter().chain(b.iter()) {
                            let v = (s.clamp(-1.0, 1.0) * 8_388_607.0) as i32;
                            let _ = w.write_sample(v);
                        }
                        *frames += (n / 2) as u64;
                    }
                    chunk.commit_all();
                }
            };
            loop {
                match ctl.recv_timeout(Duration::from_millis(20)) {
                    Ok(WriterMsg::Open(path, sr, reply)) => {
                        drain(&mut None, &mut 0); // discard anything stale
                        let spec = hound::WavSpec {
                            channels: 2,
                            sample_rate: sr,
                            bits_per_sample: 24,
                            sample_format: hound::SampleFormat::Int,
                        };
                        frames = 0;
                        let r = hound::WavWriter::create(&path, spec).map_err(|e| e.to_string());
                        let _ = reply.send(r.map(|w| {
                            file = Some(w);
                        }));
                    }
                    Ok(WriterMsg::Close(reply)) => {
                        drain(&mut file, &mut frames);
                        let r = match file.take() {
                            Some(w) => w.finalize().map(|_| frames).map_err(|e| e.to_string()),
                            None => Err("no take open".into()),
                        };
                        let _ = reply.send(r);
                    }
                    Err(mpsc::RecvTimeoutError::Timeout) => drain(&mut file, &mut frames),
                    Err(mpsc::RecvTimeoutError::Disconnected) => break,
                }
            }
        })
        .expect("spawn writer");
    tx
}

struct InputState {
    ch: usize,
    chain: Arc<Mutex<RtChain>>,
    live: Arc<Live>,
    rec: Arc<RecShared>,
    peaks: Arc<[Peak; 4]>,
    mon_tx: rtrb::Producer<f32>,
    rec_tx: rtrb::Producer<f32>,
    l: Vec<f32>,
    r: Vec<f32>,
    max_backlog: usize,
}

impl InputState {
    fn run<T>(&mut self, data: &[T], info: &cpal::InputCallbackInfo)
    where
        T: Sample,
        f32: FromSample<T>,
    {
        let ch = self.ch.max(1);
        let n = data.len() / ch;
        if self.l.len() < n {
            // Oversized device buffer — one-off growth, then steady state.
            self.l.resize(n, 0.0);
            self.r.resize(n, 0.0);
        }
        let (l, r) = (&mut self.l[..n], &mut self.r[..n]);
        let gain = f32::from_bits(self.live.input_gain.load(Ordering::Relaxed));
        let (li, ri) = match self.live.channel.load(Ordering::Relaxed) {
            1 => (0, 0),
            2 => (1.min(ch - 1), 1.min(ch - 1)),
            _ => (0, 1.min(ch - 1)),
        };
        for i in 0..n {
            l[i] = f32::from_sample(data[i * ch + li]) * gain;
            r[i] = f32::from_sample(data[i * ch + ri]) * gain;
        }
        self.peaks[0].feed(l);
        self.peaks[1].feed(r);

        match self.chain.try_lock() {
            Ok(mut c) => c.process(l, r),
            // The controller is swapping the chain (microseconds) — drop this
            // block to silence rather than leak a dry, unprocessed burst.
            Err(_) => {
                l.fill(0.0);
                r.fill(0.0);
            }
        }
        self.peaks[2].feed(l);
        self.peaks[3].feed(r);

        if self.rec.armed.load(Ordering::Acquire) {
            if self.rec.first_ns.load(Ordering::Relaxed) == 0 {
                let ts = info.timestamp();
                let lag = ts.callback.duration_since(&ts.capture).unwrap_or_default();
                let now = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or_default()
                    .saturating_sub(lag);
                self.rec.first_ns.store(now.as_nanos() as u64, Ordering::Relaxed);
            }
            if let Ok(mut chunk) = self.rec_tx.write_chunk_uninit(n * 2) {
                let (a, b) = chunk.as_mut_slices();
                for (k, s) in a.iter_mut().chain(b.iter_mut()).enumerate() {
                    let i = k / 2;
                    s.write(if k % 2 == 0 { l[i] } else { r[i] });
                }
                unsafe { chunk.commit_all() };
                self.rec.frames.fetch_add(n as u64, Ordering::Relaxed);
            }
        }

        if self.live.monitor.load(Ordering::Relaxed) && self.mon_tx.slots() >= n * 2 {
            // Two clocks (input + output device) drift: if the consumer lags
            // too far, skip a block instead of letting latency creep up.
            if self.mon_tx.buffer().capacity() - self.mon_tx.slots() < self.max_backlog * 2 {
                if let Ok(mut chunk) = self.mon_tx.write_chunk_uninit(n * 2) {
                    let (a, b) = chunk.as_mut_slices();
                    for (k, s) in a.iter_mut().chain(b.iter_mut()).enumerate() {
                        let i = k / 2;
                        s.write(if k % 2 == 0 { l[i] } else { r[i] });
                    }
                    unsafe { chunk.commit_all() };
                }
            }
        }
    }
}

struct OutputState {
    ch: usize,
    rx: rtrb::Consumer<f32>,
    live: Arc<Live>,
    peaks: Arc<[Peak; 4]>,
    backlog_limit: usize,
}

impl OutputState {
    fn run<T>(&mut self, out: &mut [T])
    where
        T: Sample + FromSample<f32>,
    {
        let _ = &self.peaks;
        let ch = self.ch.max(1);
        let n = out.len() / ch;
        // Latency creep guard (see input side).
        let excess = self.rx.slots().saturating_sub(self.backlog_limit);
        if excess > 0 {
            if let Ok(c) = self.rx.read_chunk(excess - excess % 2) {
                c.commit_all();
            }
        }
        let gain = f32::from_bits(self.live.monitor_gain.load(Ordering::Relaxed));
        let monitor = self.live.monitor.load(Ordering::Relaxed);
        for i in 0..n {
            let (l, r) = match (self.rx.pop(), self.rx.pop()) {
                (Ok(l), Ok(r)) => (l * gain, r * gain),
                _ => (0.0, 0.0),
            };
            let (l, r) = if monitor { (l, r) } else { (0.0, 0.0) };
            let frame = &mut out[i * ch..(i + 1) * ch];
            if ch == 1 {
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

fn build_input(
    dev: &cpal::Device,
    fmt: cpal::SampleFormat,
    conf: &cpal::StreamConfig,
    st: InputState,
    err: impl FnMut(cpal::StreamError) + Send + 'static,
) -> Result<cpal::Stream, String> {
    fn go<T>(
        dev: &cpal::Device,
        conf: &cpal::StreamConfig,
        mut st: InputState,
        err: impl FnMut(cpal::StreamError) + Send + 'static,
    ) -> Result<cpal::Stream, String>
    where
        T: SizedSample,
        f32: FromSample<T>,
    {
        dev.build_input_stream::<T, _, _>(conf, move |d, info| st.run(d, info), err, None)
            .map_err(|e| e.to_string())
    }
    match fmt {
        cpal::SampleFormat::F32 => go::<f32>(dev, conf, st, err),
        cpal::SampleFormat::I16 => go::<i16>(dev, conf, st, err),
        cpal::SampleFormat::I32 => go::<i32>(dev, conf, st, err),
        cpal::SampleFormat::U16 => go::<u16>(dev, conf, st, err),
        f => Err(format!("unsupported input sample format {f:?}")),
    }
}

fn build_output(
    dev: &cpal::Device,
    fmt: cpal::SampleFormat,
    conf: &cpal::StreamConfig,
    st: OutputState,
    err: impl FnMut(cpal::StreamError) + Send + 'static,
) -> Result<cpal::Stream, String> {
    fn go<T>(
        dev: &cpal::Device,
        conf: &cpal::StreamConfig,
        mut st: OutputState,
        err: impl FnMut(cpal::StreamError) + Send + 'static,
    ) -> Result<cpal::Stream, String>
    where
        T: SizedSample + FromSample<f32>,
    {
        dev.build_output_stream::<T, _, _>(conf, move |d, _| st.run(d), err, None)
            .map_err(|e| e.to_string())
    }
    match fmt {
        cpal::SampleFormat::F32 => go::<f32>(dev, conf, st, err),
        cpal::SampleFormat::I16 => go::<i16>(dev, conf, st, err),
        cpal::SampleFormat::I32 => go::<i32>(dev, conf, st, err),
        cpal::SampleFormat::U16 => go::<u16>(dev, conf, st, err),
        f => Err(format!("unsupported output sample format {f:?}")),
    }
}
