//! VST3 hosting: module loading, class enumeration, instance lifecycle,
//! realtime processing, state and parameters.
//!
//! Threading follows the VST3 contract: everything except `process()` runs on
//! the controller (main / UI) thread; the [`Vst3Rt`] half is moved into the
//! audio chain and only ever calls `process()`.

pub mod com;

use std::ffi::c_void;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

use serde::Serialize;
use vst3::Steinberg::Vst::*;
use vst3::Steinberg::*;
use vst3::{ComPtr, ComWrapper, Interface};

use crate::chain::{ProcessMode, RtProc, MAX_BLOCK};
use com::*;

// ------------------------------------------------------------------ modules

type GetFactoryFn = unsafe extern "system" fn() -> *mut IPluginFactory;

/// A loaded `.vst3` bundle. Kept alive (via `Arc`) by every instance created
/// from it — unloading the code under a live instance would crash.
pub struct Module {
    pub path: PathBuf,
    /// `Option` only so `Drop` can release it *before* the code is unmapped.
    factory: Option<ComPtr<IPluginFactory>>,
    #[cfg(target_os = "macos")]
    _bundle: objc2_core_foundation::CFRetained<objc2_core_foundation::CFBundle>,
    #[cfg(not(target_os = "macos"))]
    lib: Option<libloading::Library>,
}

// SAFETY: the factory is only used from the controller thread; the module is
// shared between instances purely to keep the code mapped.
unsafe impl Send for Module {}
unsafe impl Sync for Module {}

impl Module {
    #[cfg(target_os = "macos")]
    pub fn load(path: &Path) -> Result<Arc<Module>, String> {
        use objc2_core_foundation::{CFBundle, CFString, CFURLPathStyle, CFURL};
        let url_str = CFString::from_str(&path.to_string_lossy());
        let url = CFURL::with_file_system_path(None, Some(&url_str), CFURLPathStyle::CFURLPOSIXPathStyle, true)
            .ok_or("bad bundle path")?;
        let bundle = CFBundle::new(None, Some(&url)).ok_or("not a bundle")?;
        unsafe {
            if !CFBundle::load_executable(&bundle) {
                return Err("could not load the plugin binary".into());
            }
            let sym = |name: &str| {
                let n = CFString::from_str(name);
                CFBundle::function_pointer_for_name(&bundle, Some(&n))
            };
            // The SDK exports `bundleEntry`; some Rust-built plugins `BundleEntry`.
            let mut entry = sym("bundleEntry");
            if entry.is_null() {
                entry = sym("BundleEntry");
            }
            if !entry.is_null() {
                let f: unsafe extern "C" fn(*const c_void) -> bool = std::mem::transmute(entry);
                if !f(objc2_core_foundation::CFRetained::as_ptr(&bundle).as_ptr() as *const c_void) {
                    return Err("bundleEntry failed".into());
                }
            }
            let gf = sym("GetPluginFactory");
            if gf.is_null() {
                return Err("no GetPluginFactory export".into());
            }
            let gf: GetFactoryFn = std::mem::transmute(gf);
            let factory = ComPtr::from_raw(gf()).ok_or("GetPluginFactory returned null")?;
            Ok(Arc::new(Module {
                path: path.to_path_buf(),
                factory: Some(factory),
                _bundle: bundle,
            }))
        }
    }

    #[cfg(not(target_os = "macos"))]
    pub fn load(path: &Path) -> Result<Arc<Module>, String> {
        let stem = path
            .file_stem()
            .ok_or("bad bundle path")?
            .to_string_lossy()
            .into_owned();
        let arch = if cfg!(target_arch = "aarch64") { "aarch64" } else { "x86_64" };
        let bin = if path.is_file() {
            path.to_path_buf()
        } else {
            path.join("Contents")
                .join(format!("{arch}-linux"))
                .join(format!("{stem}.so"))
        };
        unsafe {
            let lib = libloading::Library::new(&bin).map_err(|e| format!("load {}: {e}", bin.display()))?;
            if let Ok(entry) = lib.get::<unsafe extern "C" fn(*mut c_void) -> bool>(b"ModuleEntry\0") {
                // The SDK passes the dlopen handle; plugins only use it to find
                // their own bundle path, so any non-null handle works.
                let probe = libloading::os::unix::Library::open(Some(&bin), libc_rtld_lazy())
                    .map_err(|e| e.to_string())?;
                let raw = probe.into_raw();
                let ok = entry(raw);
                drop(libloading::os::unix::Library::from_raw(raw));
                if !ok {
                    return Err("ModuleEntry failed".into());
                }
            }
            let gf = lib
                .get::<GetFactoryFn>(b"GetPluginFactory\0")
                .map_err(|_| "no GetPluginFactory export".to_string())?;
            let factory = ComPtr::from_raw(gf()).ok_or("GetPluginFactory returned null")?;
            Ok(Arc::new(Module {
                path: path.to_path_buf(),
                factory: Some(factory),
                lib: Some(lib),
            }))
        }
    }

    fn factory(&self) -> &ComPtr<IPluginFactory> {
        self.factory.as_ref().expect("factory released")
    }

    pub fn classes(&self) -> Vec<ClassInfo> {
        let mut out = Vec::new();
        unsafe {
            let f2 = self.factory().cast::<IPluginFactory2>();
            let mut vendor = String::new();
            let mut finfo: PFactoryInfo = std::mem::zeroed();
            if self.factory().getFactoryInfo(&mut finfo) == kResultOk {
                vendor = read_cstr(&finfo.vendor);
            }
            for i in 0..self.factory().countClasses() {
                let (cid, category, name, sub, cvendor, version) = if let Some(f2) = &f2 {
                    let mut ci: PClassInfo2 = std::mem::zeroed();
                    if f2.getClassInfo2(i, &mut ci) != kResultOk {
                        continue;
                    }
                    (
                        ci.cid,
                        read_cstr(&ci.category),
                        read_cstr(&ci.name),
                        read_cstr(&ci.subCategories),
                        read_cstr(&ci.vendor),
                        read_cstr(&ci.version),
                    )
                } else {
                    let mut ci: PClassInfo = std::mem::zeroed();
                    if self.factory().getClassInfo(i, &mut ci) != kResultOk {
                        continue;
                    }
                    (ci.cid, read_cstr(&ci.category), read_cstr(&ci.name), String::new(), String::new(), String::new())
                };
                if category != "Audio Module Class" {
                    continue;
                }
                out.push(ClassInfo {
                    format: "vst3",
                    path: self.path.display().to_string(),
                    uid: cid_to_hex(&cid),
                    name,
                    vendor: if cvendor.is_empty() { vendor.clone() } else { cvendor },
                    is_instrument: sub.contains("Instrument"),
                    category: sub,
                    version,
                });
            }
        }
        out
    }
}

impl Drop for Module {
    fn drop(&mut self) {
        drop(self.factory.take());
        #[cfg(target_os = "macos")]
        unsafe {
            let sym = objc2_core_foundation::CFString::from_str("bundleExit");
            let exit = objc2_core_foundation::CFBundle::function_pointer_for_name(&self._bundle, Some(&sym));
            if !exit.is_null() {
                let f: unsafe extern "C" fn() -> bool = std::mem::transmute(exit);
                f();
            }
        }
        #[cfg(not(target_os = "macos"))]
        if let Some(lib) = self.lib.take() {
            unsafe {
                if let Ok(exit) = lib.get::<unsafe extern "C" fn() -> bool>(b"ModuleExit\0") {
                    exit();
                }
            }
            drop(lib);
        }
    }
}

#[cfg(not(target_os = "macos"))]
fn libc_rtld_lazy() -> i32 {
    // RTLD_LAZY | RTLD_NOLOAD — the module is already mapped by `Library::new`.
    0x0001 | 0x0004
}

#[derive(Debug, Clone, Serialize)]
pub struct ClassInfo {
    pub format: &'static str,
    pub path: String,
    pub uid: String,
    pub name: String,
    pub vendor: String,
    pub category: String,
    pub version: String,
    pub is_instrument: bool,
}

pub fn cid_to_hex(cid: &TUID) -> String {
    cid.iter().map(|b| format!("{:02X}", *b as u8)).collect()
}

pub fn hex_to_cid(s: &str) -> Option<TUID> {
    if s.len() != 32 {
        return None;
    }
    let mut out: TUID = [0; 16];
    for (i, o) in out.iter_mut().enumerate() {
        *o = u8::from_str_radix(&s[i * 2..i * 2 + 2], 16).ok()? as i8;
    }
    Some(out)
}

/// Default VST3 locations plus any user-supplied folders.
pub fn search_paths(extra: &[String]) -> Vec<PathBuf> {
    let mut v: Vec<PathBuf> = Vec::new();
    let home = std::env::var_os("HOME").map(PathBuf::from);
    if cfg!(target_os = "macos") {
        v.push("/Library/Audio/Plug-Ins/VST3".into());
        if let Some(h) = &home {
            v.push(h.join("Library/Audio/Plug-Ins/VST3"));
        }
    } else {
        if let Some(h) = &home {
            v.push(h.join(".vst3"));
        }
        v.push("/usr/lib/vst3".into());
        v.push("/usr/local/lib/vst3".into());
    }
    v.extend(extra.iter().map(PathBuf::from));
    v
}

/// Every `*.vst3` bundle under `roots` (vendor sub-folders included; we don't
/// descend into a bundle itself).
pub fn find_bundles(roots: &[PathBuf]) -> Vec<PathBuf> {
    fn walk(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
        if depth > 4 {
            return;
        }
        let Ok(rd) = std::fs::read_dir(dir) else { return };
        for e in rd.flatten() {
            let p = e.path();
            if p.extension().is_some_and(|x| x.eq_ignore_ascii_case("vst3")) {
                out.push(p);
            } else if p.is_dir() {
                walk(&p, depth + 1, out);
            }
        }
    }
    let mut out = Vec::new();
    for r in roots {
        walk(r, 0, &mut out);
    }
    out.sort();
    out.dedup();
    out
}

// ---------------------------------------------------------------- instances

pub struct HostCtx {
    pub app: ComPtr<IHostApplication>,
}

impl HostCtx {
    pub fn new() -> Self {
        Self {
            app: ComWrapper::new(HostApp)
                .to_com_ptr::<IHostApplication>()
                .expect("IHostApplication"),
        }
    }
    fn unknown(&self) -> *mut FUnknown {
        self.app.as_ptr() as *mut FUnknown
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct ParamInfo {
    pub id: u32,
    pub title: String,
    pub units: String,
    pub steps: i32,
    pub value: f64,
    pub display: String,
    pub automatable: bool,
}

/// UI-thread half of a loaded VST3 plugin.
pub struct Vst3Instance {
    _module: Arc<Module>,
    component: ComPtr<IComponent>,
    processor: ComPtr<IAudioProcessor>,
    controller: Option<ComPtr<IEditController>>,
    connections: Option<(ComPtr<IConnectionPoint>, ComPtr<IConnectionPoint>)>,
    separate_controller: bool,
    _handler: ComPtr<IComponentHandler>,
    /// GUI → processor edits (shared with the component handler).
    to_processor: Arc<std::sync::Mutex<rtrb::Producer<(u32, f64)>>>,
    pub dirty: Arc<AtomicBool>,
    active: bool,
    max_block: i32,
    mode: ProcessMode,
}

impl Vst3Instance {
    /// Create, initialise and activate an instance. Returns the UI half and
    /// the realtime half (to be moved into the audio chain).
    pub fn new(
        module: Arc<Module>,
        uid: &str,
        host: &HostCtx,
        sample_rate: f64,
        state: Option<&[u8]>,
        tempo: Arc<AtomicU64>,
        mode: ProcessMode,
    ) -> Result<(Vst3Instance, Vst3Rt), String> {
        let cid = hex_to_cid(uid).ok_or("bad VST3 class id")?;
        unsafe {
            let mut obj: *mut c_void = std::ptr::null_mut();
            let r = module.factory().createInstance(
                cid.as_ptr(),
                IComponent::IID.as_ptr() as FIDString,
                &mut obj,
            );
            let component = (r == kResultOk)
                .then(|| ComPtr::from_raw(obj as *mut IComponent))
                .flatten()
                .ok_or("plugin refused to create its component")?;
            if component.initialize(host.unknown()) != kResultOk {
                return Err("component initialize failed".into());
            }
            let processor = component
                .cast::<IAudioProcessor>()
                .ok_or("component has no audio processor")?;

            // Controller: same object, or a separate class we instantiate.
            let mut separate_controller = false;
            let controller = match component.cast::<IEditController>() {
                Some(c) => Some(c),
                None => {
                    let mut ccid: TUID = [0; 16];
                    if component.getControllerClassId(&mut ccid) == kResultOk {
                        let mut obj: *mut c_void = std::ptr::null_mut();
                        let r = module.factory().createInstance(
                            ccid.as_ptr(),
                            IEditController::IID.as_ptr() as FIDString,
                            &mut obj,
                        );
                        let c = (r == kResultOk)
                            .then(|| ComPtr::from_raw(obj as *mut IEditController))
                            .flatten();
                        if let Some(c) = &c {
                            if c.initialize(host.unknown()) != kResultOk {
                                return Err("controller initialize failed".into());
                            }
                            separate_controller = true;
                        }
                        c
                    } else {
                        None
                    }
                }
            };

            let connections = if separate_controller {
                let cp = component.cast::<IConnectionPoint>();
                let ctrl = controller.as_ref().and_then(|c| c.cast::<IConnectionPoint>());
                match (cp, ctrl) {
                    (Some(a), Some(b)) => {
                        a.connect(b.as_ptr());
                        b.connect(a.as_ptr());
                        Some((a, b))
                    }
                    _ => None,
                }
            } else {
                None
            };

            let (prod, cons) = rtrb::RingBuffer::<(u32, f64)>::new(1024);
            let to_processor = Arc::new(std::sync::Mutex::new(prod));
            let dirty = Arc::new(AtomicBool::new(false));
            let handler = ComWrapper::new(ComponentHandler {
                to_processor: to_processor.clone(),
                dirty: dirty.clone(),
            })
            .to_com_ptr::<IComponentHandler>()
            .expect("IComponentHandler");
            if let Some(c) = &controller {
                c.setComponentHandler(handler.as_ptr());
            }

            let mut inst = Vst3Instance {
                _module: module,
                component,
                processor,
                controller,
                connections,
                separate_controller,
                _handler: handler,
                to_processor,
                dirty,
                active: false,
                max_block: MAX_BLOCK as i32,
                mode,
            };
            let (in_bus, out_bus) = inst.configure_buses()?;
            if let Some(s) = state {
                // A broken saved state shouldn't make the plugin unloadable —
                // fall back to its defaults.
                let _ = inst.set_state(s);
            } else if inst.separate_controller {
                inst.sync_controller_from_component();
            }
            inst.setup(sample_rate)?;
            let rt = Vst3Rt::new(inst.processor.clone(), in_bus, out_bus, cons, sample_rate, tempo, mode);
            Ok((inst, rt))
        }
    }

    /// Activate the main audio buses as stereo (falling back to whatever the
    /// plugin insists on) and deactivate event / aux buses we don't feed.
    unsafe fn configure_buses(&mut self) -> Result<(BusLayout, BusLayout), String> {
        let audio = MediaTypes_::kAudio as MediaType;
        let event = MediaTypes_::kEvent as MediaType;
        let dir_in = BusDirections_::kInput as BusDirection;
        let dir_out = BusDirections_::kOutput as BusDirection;
        let n_in = self.component.getBusCount(audio, dir_in);
        let n_out = self.component.getBusCount(audio, dir_out);
        if n_out < 1 {
            return Err("plugin has no audio output".into());
        }
        if n_in < 1 {
            return Err("plugin has no audio input (instrument?) — only effects can sit in the chain".into());
        }
        for (dir, n) in [(dir_in, n_in), (dir_out, n_out)] {
            for i in 0..n {
                self.component.activateBus(audio, dir, i, (i == 0) as TBool);
            }
        }
        for dir in [dir_in, dir_out] {
            for i in 0..self.component.getBusCount(event, dir) {
                self.component.activateBus(event, dir, i, 0);
            }
        }
        let arr = |dir: BusDirection, n: i32| -> Vec<SpeakerArrangement> {
            (0..n)
                .map(|i| {
                    let mut a: SpeakerArrangement = 0;
                    self.processor.getBusArrangement(dir, i, &mut a);
                    a
                })
                .collect()
        };
        let mut ins = arr(dir_in, n_in);
        let mut outs = arr(dir_out, n_out);
        ins[0] = SpeakerArr::kStereo;
        outs[0] = SpeakerArr::kStereo;
        if self.processor.setBusArrangements(ins.as_mut_ptr(), n_in, outs.as_mut_ptr(), n_out) != kResultOk {
            // Mono-only effects: ask for mono and let the adapter duplicate.
            ins[0] = SpeakerArr::kMono;
            outs[0] = SpeakerArr::kMono;
            let _ = self.processor.setBusArrangements(ins.as_mut_ptr(), n_in, outs.as_mut_ptr(), n_out);
        }
        let layout = |dir: BusDirection, n: i32| -> BusLayout {
            BusLayout {
                channels: (0..n)
                    .map(|i| {
                        let mut bi: BusInfo = std::mem::zeroed();
                        if self.component.getBusInfo(audio, dir, i, &mut bi) == kResultOk {
                            bi.channelCount.max(0) as usize
                        } else {
                            0
                        }
                    })
                    .collect(),
            }
        };
        Ok((layout(dir_in, n_in), layout(dir_out, n_out)))
    }

    /// (Re)configure for a sample rate and activate.
    pub fn setup(&mut self, sample_rate: f64) -> Result<(), String> {
        unsafe {
            self.deactivate();
            let mut ps = ProcessSetup {
                processMode: process_mode(self.mode),
                symbolicSampleSize: SymbolicSampleSizes_::kSample32 as int32,
                maxSamplesPerBlock: self.max_block,
                sampleRate: sample_rate,
            };
            if self.processor.setupProcessing(&mut ps) != kResultOk {
                return Err(format!("plugin rejected {sample_rate} Hz"));
            }
            if self.component.setActive(1) != kResultOk {
                return Err("plugin failed to activate".into());
            }
            self.processor.setProcessing(1);
            self.active = true;
        }
        Ok(())
    }

    /// Processing latency in samples (valid once activated).
    pub fn latency_samples(&self) -> u32 {
        unsafe { self.processor.getLatencySamples() }
    }

    /// Tail length in samples; `None` for an infinite tail.
    pub fn tail_samples(&self) -> Option<u32> {
        let n = unsafe { self.processor.getTailSamples() };
        (n != kInfiniteTail).then_some(n)
    }

    pub fn deactivate(&mut self) {
        if self.active {
            unsafe {
                self.processor.setProcessing(0);
                self.component.setActive(0);
            }
            self.active = false;
        }
    }

    unsafe fn sync_controller_from_component(&self) {
        if let Some(c) = &self.controller {
            let (w, s) = new_stream(Vec::new());
            if self.component.getState(s.as_ptr()) == kResultOk {
                let (_, s2) = new_stream(stream_bytes(&w));
                c.setComponentState(s2.as_ptr());
            }
        }
    }

    /// Opaque blob: `SFX3` + u32 len + component state + u32 len + controller state.
    pub fn get_state(&self) -> Vec<u8> {
        unsafe {
            let (cw, cs) = new_stream(Vec::new());
            self.component.getState(cs.as_ptr());
            let comp = stream_bytes(&cw);
            let ctrl = match &self.controller {
                Some(c) if self.separate_controller => {
                    let (w, s) = new_stream(Vec::new());
                    c.getState(s.as_ptr());
                    stream_bytes(&w)
                }
                _ => Vec::new(),
            };
            pack_state(&comp, &ctrl)
        }
    }

    pub fn set_state(&mut self, blob: &[u8]) -> Result<(), String> {
        let (comp, ctrl) = unpack_state(blob).ok_or("unrecognised plugin state")?;
        unsafe {
            let (_, s) = new_stream(comp.to_vec());
            if self.component.setState(s.as_ptr()) != kResultOk {
                return Err("plugin rejected its saved state".into());
            }
            if let Some(c) = &self.controller {
                let (_, s) = new_stream(comp.to_vec());
                c.setComponentState(s.as_ptr());
                if self.separate_controller && !ctrl.is_empty() {
                    let (_, s) = new_stream(ctrl.to_vec());
                    c.setState(s.as_ptr());
                }
            }
        }
        Ok(())
    }

    pub fn params(&self) -> Vec<ParamInfo> {
        let Some(c) = &self.controller else { return Vec::new() };
        unsafe {
            (0..c.getParameterCount())
                .filter_map(|i| {
                    let mut pi: ParameterInfo = std::mem::zeroed();
                    if c.getParameterInfo(i, &mut pi) != kResultOk {
                        return None;
                    }
                    let flags = pi.flags as u32;
                    if flags & (ParameterInfo_::ParameterFlags_::kIsReadOnly as u32) != 0
                        || flags & (ParameterInfo_::ParameterFlags_::kIsHidden as u32) != 0
                    {
                        return None;
                    }
                    let value = c.getParamNormalized(pi.id);
                    let mut disp: String128 = [0; 128];
                    let display = if c.getParamStringByValue(pi.id, value, &mut disp) == kResultOk {
                        read_wstr(&disp)
                    } else {
                        format!("{value:.3}")
                    };
                    Some(ParamInfo {
                        id: pi.id,
                        title: read_wstr(&pi.title),
                        units: read_wstr(&pi.units),
                        steps: pi.stepCount,
                        value,
                        display,
                        automatable: flags & (ParameterInfo_::ParameterFlags_::kCanAutomate as u32) != 0,
                    })
                })
                .collect()
        }
    }

    /// Set a normalized parameter from the API: tell the controller (so its GUI
    /// follows) and queue it for the processor.
    pub fn set_param(&self, id: u32, value: f64) {
        let v = value.clamp(0.0, 1.0);
        if let Some(c) = &self.controller {
            unsafe {
                c.setParamNormalized(id, v);
            }
        }
        if let Ok(mut q) = self.to_processor.lock() {
            let _ = q.push((id, v));
        }
        self.dirty.store(true, Ordering::Relaxed);
    }

    pub fn create_view(&self) -> Option<ComPtr<IPlugView>> {
        let c = self.controller.as_ref()?;
        unsafe { ComPtr::from_raw(c.createView(c"editor".as_ptr() as FIDString)) }
    }
}

impl Drop for Vst3Instance {
    fn drop(&mut self) {
        self.deactivate();
        unsafe {
            if let Some((a, b)) = self.connections.take() {
                a.disconnect(b.as_ptr());
                b.disconnect(a.as_ptr());
            }
            if let Some(c) = self.controller.take() {
                c.setComponentHandler(std::ptr::null_mut());
                if self.separate_controller {
                    c.terminate();
                }
            }
            self.component.terminate();
        }
    }
}

pub fn pack_state(comp: &[u8], ctrl: &[u8]) -> Vec<u8> {
    let mut v = Vec::with_capacity(12 + comp.len() + ctrl.len());
    v.extend_from_slice(b"SFX3");
    v.extend_from_slice(&(comp.len() as u32).to_le_bytes());
    v.extend_from_slice(comp);
    v.extend_from_slice(&(ctrl.len() as u32).to_le_bytes());
    v.extend_from_slice(ctrl);
    v
}

pub fn unpack_state(b: &[u8]) -> Option<(&[u8], &[u8])> {
    let rest = b.strip_prefix(b"SFX3")?;
    let n = u32::from_le_bytes(rest.get(..4)?.try_into().ok()?) as usize;
    let comp = rest.get(4..4 + n)?;
    let rest = rest.get(4 + n..)?;
    let m = u32::from_le_bytes(rest.get(..4)?.try_into().ok()?) as usize;
    let ctrl = rest.get(4..4 + m)?;
    Some((comp, ctrl))
}

// ----------------------------------------------------------------- realtime

#[derive(Debug, Clone)]
pub struct BusLayout {
    /// Channel count per bus; bus 0 is the main bus.
    pub channels: Vec<usize>,
}

/// Audio-thread half. Owns every buffer `process()` needs, preallocated.
pub struct Vst3Rt {
    processor: ComPtr<IAudioProcessor>,
    in_bufs: Vec<Vec<Vec<f32>>>,
    out_bufs: Vec<Vec<Vec<f32>>>,
    in_ptrs: Vec<Vec<*mut f32>>,
    out_ptrs: Vec<Vec<*mut f32>>,
    in_bus: Vec<AudioBusBuffers>,
    out_bus: Vec<AudioBusBuffers>,
    edits: rtrb::Consumer<(u32, f64)>,
    changes: ComWrapper<ParamChanges>,
    ctx: ProcessContext,
    tempo: Arc<AtomicU64>,
    mode: ProcessMode,
}

fn process_mode(m: ProcessMode) -> int32 {
    match m {
        ProcessMode::Realtime => ProcessModes_::kRealtime as int32,
        ProcessMode::Offline => ProcessModes_::kOffline as int32,
    }
}

// SAFETY: the processor is only called from the audio thread once moved
// there; the raw pointers point into buffers this struct owns.
unsafe impl Send for Vst3Rt {}

impl Vst3Rt {
    fn new(
        processor: ComPtr<IAudioProcessor>,
        ins: BusLayout,
        outs: BusLayout,
        edits: rtrb::Consumer<(u32, f64)>,
        sample_rate: f64,
        tempo: Arc<AtomicU64>,
        mode: ProcessMode,
    ) -> Self {
        let alloc = |l: &BusLayout| -> Vec<Vec<Vec<f32>>> {
            l.channels.iter().map(|&c| vec![vec![0.0; MAX_BLOCK]; c]).collect()
        };
        let mut in_bufs = alloc(&ins);
        let mut out_bufs = alloc(&outs);
        let ptrs = |b: &mut Vec<Vec<Vec<f32>>>| -> Vec<Vec<*mut f32>> {
            b.iter_mut().map(|bus| bus.iter_mut().map(|c| c.as_mut_ptr()).collect()).collect()
        };
        let mut in_ptrs = ptrs(&mut in_bufs);
        let mut out_ptrs = ptrs(&mut out_bufs);
        let bus = |p: &mut Vec<Vec<*mut f32>>| -> Vec<AudioBusBuffers> {
            p.iter_mut()
                .map(|chs| AudioBusBuffers {
                    numChannels: chs.len() as int32,
                    silenceFlags: 0,
                    __field0: AudioBusBuffers__type0 { channelBuffers32: chs.as_mut_ptr() },
                })
                .collect()
        };
        let in_bus = bus(&mut in_ptrs);
        let out_bus = bus(&mut out_ptrs);
        let mut ctx: ProcessContext = unsafe { std::mem::zeroed() };
        ctx.sampleRate = sample_rate;
        ctx.timeSigNumerator = 4;
        ctx.timeSigDenominator = 4;
        Self {
            processor,
            in_bufs,
            out_bufs,
            in_ptrs,
            out_ptrs,
            in_bus,
            out_bus,
            edits,
            changes: ComWrapper::new(ParamChanges::new()),
            ctx,
            tempo,
            mode,
        }
    }
}

impl RtProc for Vst3Rt {
    fn set_sample_rate(&mut self, sr: f64) {
        self.ctx.sampleRate = sr;
    }

    fn process(&mut self, l: &mut [f32], r: &mut [f32]) {
        let n = l.len().min(r.len()).min(MAX_BLOCK);
        // Main input bus ← stereo signal (mono buses get the mid).
        let main_in = &mut self.in_bufs[0];
        match main_in.len() {
            0 => {}
            1 => {
                for i in 0..n {
                    main_in[0][i] = 0.5 * (l[i] + r[i]);
                }
            }
            _ => {
                main_in[0][..n].copy_from_slice(&l[..n]);
                main_in[1][..n].copy_from_slice(&r[..n]);
                for c in main_in.iter_mut().skip(2) {
                    c[..n].fill(0.0);
                }
            }
        }

        self.changes.clear();
        while let Ok((id, v)) = self.edits.pop() {
            self.changes.set(id, v);
        }

        let bpm = f64::from_bits(self.tempo.load(Ordering::Relaxed));
        self.ctx.tempo = if bpm > 0.0 { bpm } else { 120.0 };
        self.ctx.state = ProcessContext_::StatesAndFlags_::kTempoValid
            | ProcessContext_::StatesAndFlags_::kTimeSigValid
            | ProcessContext_::StatesAndFlags_::kContTimeValid;
        if self.mode == ProcessMode::Offline {
            // File render: the transport is rolling from bar 1.
            self.ctx.state |= ProcessContext_::StatesAndFlags_::kPlaying
                | ProcessContext_::StatesAndFlags_::kProjectTimeMusicValid;
            self.ctx.projectTimeMusic =
                self.ctx.projectTimeSamples as f64 / self.ctx.sampleRate.max(1.0) * self.ctx.tempo / 60.0;
        }

        let changes_ptr = if self.changes.len() > 0 {
            self.changes
                .as_com_ref::<IParameterChanges>()
                .map(|c| c.as_ptr())
                .unwrap_or(std::ptr::null_mut())
        } else {
            std::ptr::null_mut()
        };
        let mut data = ProcessData {
            processMode: process_mode(self.mode),
            symbolicSampleSize: SymbolicSampleSizes_::kSample32 as int32,
            numSamples: n as int32,
            numInputs: self.in_bus.len() as int32,
            numOutputs: self.out_bus.len() as int32,
            inputs: self.in_bus.as_mut_ptr(),
            outputs: self.out_bus.as_mut_ptr(),
            inputParameterChanges: changes_ptr,
            outputParameterChanges: std::ptr::null_mut(),
            inputEvents: std::ptr::null_mut(),
            outputEvents: std::ptr::null_mut(),
            processContext: &mut self.ctx,
        };
        let ok = unsafe { self.processor.process(&mut data) } == kResultOk;
        self.ctx.continousTimeSamples += n as i64;
        self.ctx.projectTimeSamples += n as i64;
        if !ok {
            return; // leave the signal dry rather than emitting garbage
        }
        let main_out = &self.out_bufs[0];
        match main_out.len() {
            0 => {}
            1 => {
                l[..n].copy_from_slice(&main_out[0][..n]);
                r[..n].copy_from_slice(&main_out[0][..n]);
            }
            _ => {
                l[..n].copy_from_slice(&main_out[0][..n]);
                r[..n].copy_from_slice(&main_out[1][..n]);
            }
        }
        let _ = (&self.in_ptrs, &self.out_ptrs);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn state_blob_roundtrips() {
        let b = pack_state(b"comp", b"ctrl!");
        let (a, c) = unpack_state(&b).unwrap();
        assert_eq!(a, b"comp");
        assert_eq!(c, b"ctrl!");
        assert!(unpack_state(b"nope").is_none());
        assert!(unpack_state(&b[..b.len() - 1]).is_none());
    }

    #[test]
    fn cid_hex_roundtrips() {
        let cid: TUID = [1, -2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, -16];
        let h = cid_to_hex(&cid);
        assert_eq!(h.len(), 32);
        assert_eq!(hex_to_cid(&h).unwrap(), cid);
        assert!(hex_to_cid("zz").is_none());
    }
}
