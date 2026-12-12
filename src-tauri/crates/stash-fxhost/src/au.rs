//! Audio Unit hosting (macOS only): enumeration, instantiation (AUv2 and
//! AUv3 through the same v2 C API), realtime rendering, state and parameters.
//!
//! Like the VST3 side, each plugin is split into a UI-thread half
//! ([`AuInstance`]) and an audio-thread half ([`AuRt`]). Both hold the same
//! [`Unit`] through an `Arc`, so the unit is disposed only after both are gone.

use std::ffi::c_void;
use std::ptr::{self, NonNull};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use objc2_audio_toolbox::*;
use objc2_core_audio_types::*;
use objc2_core_foundation::*;

use crate::chain::{ProcessMode, RtProc, MAX_BLOCK};
use crate::vst3host::{ClassInfo, ParamInfo};

const PROP_CLASS_INFO: u32 = 0;
const PROP_PARAMETER_LIST: u32 = 3;
const PROP_PARAMETER_INFO: u32 = 4;
const PROP_SET_RENDER_CALLBACK: u32 = 23;
const PROP_STREAM_FORMAT: u32 = 8;
const PROP_MAX_FRAMES: u32 = 14;
const PROP_LATENCY: u32 = 12;
const PROP_TAIL_TIME: u32 = 20;
const PROP_HOST_CALLBACKS: u32 = 27;
const PROP_OFFLINE_RENDER: u32 = 37;
const SCOPE_GLOBAL: u32 = 0;
const SCOPE_INPUT: u32 = 1;
const SCOPE_OUTPUT: u32 = 2;

const FLAG_CFNAME_RELEASE: u32 = 1 << 4;
const FLAG_HAS_CFNAME: u32 = 1 << 27;
const FLAG_WRITABLE: u32 = 1 << 31;

const EFFECT_TYPES: [u32; 2] = [kAudioUnitType_Effect, kAudioUnitType_MusicEffect];

fn check(st: i32, what: &str) -> Result<(), String> {
    if st == 0 {
        Ok(())
    } else {
        Err(format!("{what} failed (OSStatus {st})"))
    }
}

/// `uid` is `TTTTTTTT-SSSSSSSS-MMMMMMMM` (type / subtype / manufacturer in hex):
/// unambiguous even for four-char codes with non-ASCII bytes.
pub fn uid_of(d: &AudioComponentDescription) -> String {
    format!(
        "{:08X}-{:08X}-{:08X}",
        d.componentType, d.componentSubType, d.componentManufacturer
    )
}

pub fn parse_uid(uid: &str) -> Option<(u32, u32, u32)> {
    let mut it = uid.split('-').map(|p| u32::from_str_radix(p, 16).ok());
    let t = it.next()??;
    let s = it.next()??;
    let m = it.next()??;
    if it.next().is_some() {
        return None;
    }
    Some((t, s, m))
}

/// "Vendor: Name" is the AU naming convention.
pub fn split_name(full: &str) -> (String, String) {
    match full.split_once(": ") {
        Some((v, n)) => (v.trim().to_string(), n.trim().to_string()),
        None => (String::new(), full.trim().to_string()),
    }
}

fn desc(t: u32, s: u32, m: u32) -> AudioComponentDescription {
    AudioComponentDescription {
        componentType: t,
        componentSubType: s,
        componentManufacturer: m,
        componentFlags: 0,
        componentFlagsMask: 0,
    }
}

unsafe fn component_name(c: AudioComponent) -> String {
    let mut name: *const CFString = ptr::null();
    if AudioComponentCopyName(c, NonNull::from(&mut name)) != 0 || name.is_null() {
        return String::new();
    }
    let s = CFRetained::from_raw(NonNull::new_unchecked(name as *mut CFString));
    s.to_string()
}

/// Every effect AU registered with the system.
pub fn scan() -> Vec<ClassInfo> {
    let mut out = Vec::new();
    for ty in EFFECT_TYPES {
        let mut d = desc(ty, 0, 0);
        let mut c: AudioComponent = ptr::null_mut();
        loop {
            c = unsafe { AudioComponentFindNext(c, NonNull::from(&mut d)) };
            if c.is_null() {
                break;
            }
            let mut real = desc(0, 0, 0);
            if unsafe { AudioComponentGetDescription(c, NonNull::from(&mut real)) } != 0 {
                continue;
            }
            let (vendor, name) = split_name(&unsafe { component_name(c) });
            let mut ver = 0u32;
            let version = if unsafe { AudioComponentGetVersion(c, NonNull::from(&mut ver)) } == 0 {
                format!("{}.{}.{}", ver >> 16, (ver >> 8) & 0xff, ver & 0xff)
            } else {
                String::new()
            };
            out.push(ClassInfo {
                format: "au",
                path: String::new(),
                uid: uid_of(&real),
                name,
                vendor,
                category: "Fx".into(),
                version,
                is_instrument: false,
            });
        }
    }
    out
}

// ------------------------------------------------------------------ instance

/// Owns the `AudioUnit`; disposed when the last half lets go.
pub struct Unit(pub AudioUnit);

// SAFETY: AU calls are thread-safe per Apple's contract for the split we use
// (render on the audio thread, properties on the main thread).
unsafe impl Send for Unit {}
unsafe impl Sync for Unit {}

impl Drop for Unit {
    fn drop(&mut self) {
        unsafe {
            AudioUnitUninitialize(self.0);
            AudioComponentInstanceDispose(self.0);
        }
    }
}

/// Instantiate asynchronously (required for out-of-process AUv3) while
/// spinning the main run loop until the completion handler fires.
fn instantiate(comp: AudioComponent) -> Result<AudioUnit, String> {
    let slot: Arc<Mutex<Option<(usize, i32)>>> = Arc::new(Mutex::new(None));
    let s2 = slot.clone();
    let block = block2::RcBlock::new(move |unit: AudioComponentInstance, st: i32| {
        if let Ok(mut g) = s2.lock() {
            *g = Some((unit as usize, st));
        }
    });
    unsafe { AudioComponentInstantiate(comp, AudioComponentInstantiationOptions(0), &block) };
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        if let Some((u, st)) = *slot.lock().map_err(|_| "poisoned")? {
            check(st, "instantiating the Audio Unit")?;
            if u == 0 {
                return Err("the Audio Unit could not be created".into());
            }
            return Ok(u as AudioUnit);
        }
        if Instant::now() > deadline {
            return Err("the Audio Unit took too long to load".into());
        }
        unsafe { CFRunLoop::run_in_mode(kCFRunLoopDefaultMode, 0.02, true) };
    }
}

fn stream_format(sr: f64, ch: u32) -> AudioStreamBasicDescription {
    AudioStreamBasicDescription {
        mSampleRate: sr,
        mFormatID: kAudioFormatLinearPCM,
        mFormatFlags: kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked | kAudioFormatFlagIsNonInterleaved,
        mBytesPerPacket: 4,
        mFramesPerPacket: 1,
        mBytesPerFrame: 4,
        mChannelsPerFrame: ch,
        mBitsPerChannel: 32,
        mReserved: 0,
    }
}

unsafe fn set_prop<T>(u: AudioUnit, id: u32, scope: u32, elem: u32, v: &T) -> i32 {
    AudioUnitSetProperty(u, id, scope, elem, v as *const T as *const c_void, size_of::<T>() as u32)
}

/// Shared with the render callback: where to read the current input block.
struct InputFeed {
    ptrs: [*const f32; 2],
    frames: usize,
}

pub struct AuInstance {
    unit: Arc<Unit>,
    channels: u32,
    pub dirty: Arc<AtomicBool>,
    mode: ProcessMode,
    /// Declared after `unit`: outlives the unit it is registered with.
    _transport: Option<Arc<Transport>>,
}

pub struct AuRt {
    unit: Arc<Unit>,
    feed: Box<InputFeed>,
    channels: u32,
    out: [Vec<f32>; 2],
    mono_in: Vec<f32>,
    sample_time: f64,
    transport: Option<Arc<Transport>>,
}

/// Musical position reported through the AU host callbacks (offline mode
/// only). Written by `AuRt::process` right before `AudioUnitRender`, read by
/// the callbacks the unit makes from inside that render call.
pub struct Transport {
    sample_time: AtomicU64,
    sample_rate: f64,
    tempo: Arc<AtomicU64>,
}

impl Transport {
    fn tempo(&self) -> f64 {
        let t = f64::from_bits(self.tempo.load(Ordering::Relaxed));
        if t > 0.0 { t } else { 120.0 }
    }
    fn sample(&self) -> f64 {
        f64::from_bits(self.sample_time.load(Ordering::Relaxed))
    }
    fn beat(&self) -> f64 {
        self.sample() / self.sample_rate.max(1.0) * self.tempo() / 60.0
    }
}

/// `HostCallbackInfo` (AudioUnitProperties.h), with our own fn signatures.
#[repr(C)]
struct HostCallbacks {
    user: *mut c_void,
    beat_and_tempo: Option<unsafe extern "C-unwind" fn(*mut c_void, *mut f64, *mut f64) -> i32>,
    musical_time: Option<unsafe extern "C-unwind" fn(*mut c_void, *mut u32, *mut f32, *mut u32, *mut f64) -> i32>,
    transport_state: Option<
        unsafe extern "C-unwind" fn(*mut c_void, *mut u8, *mut u8, *mut f64, *mut u8, *mut f64, *mut f64) -> i32,
    >,
    transport_state2: *mut c_void,
}

unsafe extern "C-unwind" fn host_beat_and_tempo(user: *mut c_void, beat: *mut f64, tempo: *mut f64) -> i32 {
    let t = &*(user as *const Transport);
    if !beat.is_null() {
        *beat = t.beat();
    }
    if !tempo.is_null() {
        *tempo = t.tempo();
    }
    0
}

unsafe extern "C-unwind" fn host_musical_time(
    user: *mut c_void,
    to_next_beat: *mut u32,
    num: *mut f32,
    den: *mut u32,
    downbeat: *mut f64,
) -> i32 {
    let t = &*(user as *const Transport);
    let beat = t.beat();
    if !to_next_beat.is_null() {
        let frac = beat.ceil() - beat;
        *to_next_beat = (frac * t.sample_rate * 60.0 / t.tempo()).round() as u32;
    }
    if !num.is_null() {
        *num = 4.0;
    }
    if !den.is_null() {
        *den = 4;
    }
    if !downbeat.is_null() {
        *downbeat = (beat / 4.0).floor() * 4.0;
    }
    0
}

unsafe extern "C-unwind" fn host_transport_state(
    user: *mut c_void,
    playing: *mut u8,
    changed: *mut u8,
    sample: *mut f64,
    cycling: *mut u8,
    cycle_start: *mut f64,
    cycle_end: *mut f64,
) -> i32 {
    let t = &*(user as *const Transport);
    for (p, v) in [(playing, 1u8), (changed, 0), (cycling, 0)] {
        if !p.is_null() {
            *p = v;
        }
    }
    for (p, v) in [(sample, t.sample()), (cycle_start, 0.0), (cycle_end, 0.0)] {
        if !p.is_null() {
            *p = v;
        }
    }
    0
}

// SAFETY: `feed` holds raw pointers only while `process` runs on the audio
// thread; the render callback it triggers is the only other reader.
unsafe impl Send for AuRt {}

unsafe extern "C-unwind" fn render_input(
    refcon: NonNull<c_void>,
    _flags: NonNull<AudioUnitRenderActionFlags>,
    _ts: NonNull<AudioTimeStamp>,
    _bus: u32,
    frames: u32,
    data: *mut AudioBufferList,
) -> i32 {
    let feed = &*(refcon.as_ptr() as *const InputFeed);
    if data.is_null() {
        return -50;
    }
    let n = (frames as usize).min(feed.frames);
    let count = (*data).mNumberBuffers as usize;
    let bufs = ptr::addr_of_mut!((*data).mBuffers) as *mut AudioBuffer;
    for i in 0..count {
        let b = &mut *bufs.add(i);
        let src = feed.ptrs[i.min(1)];
        if b.mData.is_null() {
            // The unit asked us to provide the memory.
            b.mData = src as *mut c_void;
        } else if !src.is_null() {
            ptr::copy_nonoverlapping(src, b.mData as *mut f32, n);
        }
        b.mDataByteSize = (n * 4) as u32;
    }
    0
}

/// `AudioBufferList` with room for two buffers (the C struct is a flexible array).
#[repr(C)]
struct BufList2 {
    n: u32,
    bufs: [AudioBuffer; 2],
}

impl AuInstance {
    pub fn new(
        uid: &str,
        sample_rate: f64,
        state: Option<&[u8]>,
        mode: ProcessMode,
        tempo: Arc<AtomicU64>,
    ) -> Result<(AuInstance, AuRt), String> {
        let (t, s, m) = parse_uid(uid).ok_or("bad Audio Unit id")?;
        let mut d = desc(t, s, m);
        let comp = unsafe { AudioComponentFindNext(ptr::null_mut(), NonNull::from(&mut d)) };
        if comp.is_null() {
            return Err("this Audio Unit is no longer installed".into());
        }
        let unit = Arc::new(Unit(instantiate(comp)?));
        // Boxed so the callback's pointer survives `AuRt` being moved; the
        // callback only runs inside `AudioUnitRender` from `AuRt::process`.
        let mut feed = Box::new(InputFeed { ptrs: [ptr::null(); 2], frames: 0 });
        let feed_ptr: *mut InputFeed = &mut *feed;
        let u = unit.0;
        let cb = AURenderCallbackStruct { inputProc: Some(render_input), inputProcRefCon: feed_ptr as *mut c_void };
        unsafe {
            check(set_prop(u, PROP_SET_RENDER_CALLBACK, SCOPE_INPUT, 0, &cb), "connecting the input")?;
        }
        let transport = (mode == ProcessMode::Offline).then(|| {
            let t = Arc::new(Transport { sample_time: AtomicU64::new(0), sample_rate, tempo });
            let cbs = HostCallbacks {
                user: Arc::as_ptr(&t) as *mut c_void,
                beat_and_tempo: Some(host_beat_and_tempo),
                musical_time: Some(host_musical_time),
                transport_state: Some(host_transport_state),
                transport_state2: ptr::null_mut(),
            };
            // Optional: units that don't care about tempo reject it.
            unsafe { set_prop(u, PROP_HOST_CALLBACKS, SCOPE_GLOBAL, 0, &cbs) };
            t
        });
        let mut inst = AuInstance {
            unit: unit.clone(),
            channels: 2,
            dirty: Arc::new(AtomicBool::new(false)),
            mode,
            _transport: transport.clone(),
        };
        inst.configure(sample_rate)?;
        if let Some(st) = state {
            // A stale preset must not stop the plugin from loading.
            let _ = inst.set_state(st);
        }
        let rt = AuRt {
            unit,
            feed,
            channels: inst.channels,
            out: [vec![0.0; MAX_BLOCK], vec![0.0; MAX_BLOCK]],
            mono_in: vec![0.0; MAX_BLOCK],
            sample_time: 0.0,
            transport,
        };
        Ok((inst, rt))
    }

    /// (Re)apply stream formats for `sr` and initialize. Stereo, falling back
    /// to mono for mono-only effects.
    fn configure(&mut self, sr: f64) -> Result<(), String> {
        let u = self.unit.0;
        unsafe {
            AudioUnitUninitialize(u);
            let max = MAX_BLOCK as u32;
            set_prop(u, PROP_MAX_FRAMES, SCOPE_GLOBAL, 0, &max);
            if self.mode == ProcessMode::Offline {
                // Not every unit supports it; the render works either way.
                let on = 1u32;
                set_prop(u, PROP_OFFLINE_RENDER, SCOPE_GLOBAL, 0, &on);
            }
            let mut last = 0;
            for ch in [2u32, 1] {
                let f = stream_format(sr, ch);
                let a = set_prop(u, PROP_STREAM_FORMAT, SCOPE_INPUT, 0, &f);
                let b = set_prop(u, PROP_STREAM_FORMAT, SCOPE_OUTPUT, 0, &f);
                if a == 0 && b == 0 {
                    self.channels = ch;
                    return check(AudioUnitInitialize(u), "initializing the Audio Unit");
                }
                last = if a != 0 { a } else { b };
            }
            Err(format!("the Audio Unit rejected {sr} Hz float audio (OSStatus {last})"))
        }
    }

    pub fn setup(&mut self, sr: f64) -> Result<(), String> {
        let before = self.channels;
        self.configure(sr)?;
        if self.channels != before {
            return Err("the Audio Unit changed its channel layout".into());
        }
        Ok(())
    }

    fn get_seconds(&self, prop: u32) -> f64 {
        let mut v = 0f64;
        let mut size = size_of::<f64>() as u32;
        let st = unsafe {
            AudioUnitGetProperty(
                self.unit.0,
                prop,
                SCOPE_GLOBAL,
                0,
                NonNull::from(&mut v).cast(),
                NonNull::from(&mut size),
            )
        };
        if st == 0 && v.is_finite() && v > 0.0 { v } else { 0.0 }
    }

    /// Processing latency in seconds (`kAudioUnitProperty_Latency`).
    pub fn latency_seconds(&self) -> f64 {
        self.get_seconds(PROP_LATENCY)
    }

    /// Tail length in seconds (`kAudioUnitProperty_TailTime`).
    pub fn tail_seconds(&self) -> f64 {
        self.get_seconds(PROP_TAIL_TIME)
    }

    pub fn raw(&self) -> AudioUnit {
        self.unit.0
    }

    /// Full preset (ClassInfo plist) as binary plist bytes.
    pub fn get_state(&self) -> Vec<u8> {
        unsafe {
            let mut plist: *const CFPropertyList = ptr::null();
            let mut size = size_of::<*const CFPropertyList>() as u32;
            let st = AudioUnitGetProperty(
                self.unit.0,
                PROP_CLASS_INFO,
                SCOPE_GLOBAL,
                0,
                NonNull::from(&mut plist).cast(),
                NonNull::from(&mut size),
            );
            if st != 0 || plist.is_null() {
                return Vec::new();
            }
            let plist = CFRetained::from_raw(NonNull::new_unchecked(plist as *mut CFPropertyList));
            CFPropertyListCreateData(None, Some(&plist), CFPropertyListFormat::BinaryFormat_v1_0, 0, ptr::null_mut())
                .map(|d| d.to_vec())
                .unwrap_or_default()
        }
    }

    pub fn set_state(&mut self, bytes: &[u8]) -> Result<(), String> {
        if bytes.is_empty() {
            return Ok(());
        }
        unsafe {
            let data = CFData::from_bytes(bytes);
            let plist = CFPropertyListCreateWithData(None, Some(&data), 0, ptr::null_mut(), ptr::null_mut())
                .ok_or("unreadable Audio Unit preset")?;
            let raw: *const CFPropertyList = CFRetained::as_ptr(&plist).as_ptr();
            check(set_prop(self.unit.0, PROP_CLASS_INFO, SCOPE_GLOBAL, 0, &raw), "restoring the preset")
        }
    }

    fn param_ids(&self) -> Vec<u32> {
        unsafe {
            let mut size = 0u32;
            if AudioUnitGetPropertyInfo(self.unit.0, PROP_PARAMETER_LIST, SCOPE_GLOBAL, 0, &mut size, ptr::null_mut()) != 0
                || size == 0
            {
                return Vec::new();
            }
            let mut ids = vec![0u32; size as usize / 4];
            if AudioUnitGetProperty(
                self.unit.0,
                PROP_PARAMETER_LIST,
                SCOPE_GLOBAL,
                0,
                NonNull::new_unchecked(ids.as_mut_ptr() as *mut c_void),
                NonNull::from(&mut size),
            ) != 0
            {
                return Vec::new();
            }
            ids.truncate(size as usize / 4);
            ids
        }
    }

    fn param_info(&self, id: u32) -> Option<AudioUnitParameterInfo> {
        unsafe {
            let mut info: AudioUnitParameterInfo = std::mem::zeroed();
            let mut size = size_of::<AudioUnitParameterInfo>() as u32;
            let st = AudioUnitGetProperty(
                self.unit.0,
                PROP_PARAMETER_INFO,
                SCOPE_GLOBAL,
                id,
                NonNull::from(&mut info).cast(),
                NonNull::from(&mut size),
            );
            (st == 0).then_some(info)
        }
    }

    /// Parameters, normalized to 0..1 like the VST3 side.
    pub fn params(&self) -> Vec<ParamInfo> {
        self.param_ids()
            .into_iter()
            .filter_map(|id| {
                let info = self.param_info(id)?;
                let flags = info.flags.0;
                let title = unsafe {
                    if flags & FLAG_HAS_CFNAME != 0 && !info.cfNameString.is_null() {
                        let s = (*info.cfNameString).to_string();
                        if flags & FLAG_CFNAME_RELEASE != 0 {
                            drop(CFRetained::from_raw(NonNull::new_unchecked(info.cfNameString as *mut CFString)));
                        }
                        s
                    } else {
                        let bytes: Vec<u8> = info.name.iter().take_while(|c| **c != 0).map(|c| *c as u8).collect();
                        String::from_utf8_lossy(&bytes).into_owned()
                    }
                };
                let mut v = 0f32;
                unsafe { AudioUnitGetParameter(self.unit.0, id, SCOPE_GLOBAL, 0, NonNull::from(&mut v)) };
                let unit = info.unit.0;
                let (min, max) = (info.minValue, info.maxValue);
                let norm = if max > min { ((v - min) / (max - min)) as f64 } else { 0.0 };
                let units = unit_label(unit).to_string();
                let steps = if unit == 1 || unit == 2 { (max - min).round() as i32 } else { 0 };
                Some(ParamInfo {
                    id,
                    title,
                    display: format_value(v, unit),
                    units,
                    steps,
                    value: norm.clamp(0.0, 1.0),
                    automatable: flags & FLAG_WRITABLE != 0,
                })
            })
            .collect()
    }

    pub fn set_param(&self, id: u32, value: f64) -> Result<(), String> {
        let info = self.param_info(id).ok_or("no such parameter")?;
        let v = info.minValue + (info.maxValue - info.minValue) * value.clamp(0.0, 1.0) as f32;
        unsafe { check(AudioUnitSetParameter(self.unit.0, id, SCOPE_GLOBAL, 0, v, 0), "setting the parameter")? };
        self.dirty.store(true, Ordering::Relaxed);
        Ok(())
    }
}

fn unit_label(u: u32) -> &'static str {
    match u {
        3 => "%",
        4 => "s",
        8 => "Hz",
        13 => "dB",
        24 => "ms",
        9 => "cents",
        10 => "semitones",
        _ => "",
    }
}

fn format_value(v: f32, unit: u32) -> String {
    match unit {
        1 => format!("{}", v.round() as i64),
        2 => if v >= 0.5 { "On" } else { "Off" }.into(),
        _ => {
            let l = unit_label(unit);
            let n = if v.abs() >= 100.0 { format!("{v:.0}") } else { format!("{v:.2}") };
            if l.is_empty() { n } else { format!("{n} {l}") }
        }
    }
}

impl RtProc for AuRt {
    fn process(&mut self, l: &mut [f32], r: &mut [f32]) {
        let n = l.len().min(r.len()).min(MAX_BLOCK);
        unsafe {
            let feed = &mut *self.feed;
            if self.channels == 1 {
                for i in 0..n {
                    self.mono_in[i] = 0.5 * (l[i] + r[i]);
                }
                feed.ptrs = [self.mono_in.as_ptr(), self.mono_in.as_ptr()];
            } else {
                feed.ptrs = [l.as_ptr(), r.as_ptr()];
            }
            feed.frames = n;
            let mut list = BufList2 {
                n: self.channels,
                bufs: [
                    AudioBuffer { mNumberChannels: 1, mDataByteSize: (n * 4) as u32, mData: self.out[0].as_mut_ptr() as *mut c_void },
                    AudioBuffer { mNumberChannels: 1, mDataByteSize: (n * 4) as u32, mData: self.out[1].as_mut_ptr() as *mut c_void },
                ],
            };
            let mut ts: AudioTimeStamp = std::mem::zeroed();
            ts.mSampleTime = self.sample_time;
            ts.mFlags = AudioTimeStampFlags::SampleTimeValid;
            if let Some(t) = &self.transport {
                t.sample_time.store(self.sample_time.to_bits(), Ordering::Relaxed);
            }
            let mut flags = AudioUnitRenderActionFlags(0);
            let st = AudioUnitRender(
                self.unit.0,
                &mut flags,
                NonNull::from(&mut ts),
                0,
                n as u32,
                NonNull::from(&mut list).cast(),
            );
            self.sample_time += n as f64;
            feed.ptrs = [ptr::null(); 2];
            if st != 0 {
                return; // leave the dry signal untouched
            }
            let o0 = list.bufs[0].mData as *const f32;
            let o1 = if self.channels == 1 { o0 } else { list.bufs[1].mData as *const f32 };
            ptr::copy(o0, l.as_mut_ptr(), n);
            ptr::copy(o1, r.as_mut_ptr(), n);
        }
    }

    fn set_sample_rate(&mut self, _sr: f64) {
        self.sample_time = 0.0;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uid_roundtrip() {
        let d = desc(kAudioUnitType_Effect, 0x6c6d7472, 0xA1B2C3D4);
        let u = uid_of(&d);
        assert_eq!(parse_uid(&u), Some((kAudioUnitType_Effect, 0x6c6d7472, 0xA1B2C3D4)));
        assert_eq!(parse_uid("bad"), None);
    }

    #[test]
    fn splits_vendor() {
        assert_eq!(split_name("Apple: AUDelay"), ("Apple".into(), "AUDelay".into()));
        assert_eq!(split_name("Lonely"), ("".into(), "Lonely".into()));
    }
}
