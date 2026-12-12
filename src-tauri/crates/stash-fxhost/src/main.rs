//! `stash-fxhost` — out-of-process audio-plugin host for the Stash recorder.
//!
//! Lives outside the app bundle (downloaded on opt-in, like `stash-diarize`)
//! so a misbehaving third-party plugin can only take this process down, never
//! Stash itself. Speaks newline-delimited JSON on stdin/stdout (see `proto`).
//!
//! Threads:
//! - **main**: the controller — plugin instances, state, params, editor
//!   windows (VST3 / AU require their UI-side calls here). On macOS this is
//!   the AppKit run loop; commands are dispatched onto it.
//! - **stdin**: parses requests and hands them to main.
//! - **audio** (cpal): runs the chain; **writer**: WAV takes; **meter**/**watch**:
//!   periodic events.
//!
//! Two exclusive audio modes: the live input engine (`start` — the recorder
//! rack) and the output-only audition (`audition_start` — take-editor track
//! FX, see `audition`). A process runs at most one of them.

mod audition;
mod chain;
mod editor;
mod engine;
mod proto;
mod render;
mod scan;
mod vst3host;

#[cfg(target_os = "macos")]
mod au;
#[cfg(target_os = "macos")]
mod editor_mac;

use std::cell::RefCell;
use std::collections::HashMap;
use std::io::BufRead;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use base64::Engine as _;
use serde_json::{json, Value};

use chain::{ProcessMode, RtChain, RtSlot};
use engine::Engine;
use proto::{event, reply, Command, Format, Request, SlotSpec, StartArgs};
use vst3host::{HostCtx, Module, Vst3Instance};

const DEFAULT_RATE: f64 = 48_000.0;

enum Instance {
    Vst3(Vst3Instance),
    #[cfg(target_os = "macos")]
    Au(au::AuInstance),
}

impl Instance {
    fn setup(&mut self, sr: f64) -> Result<(), String> {
        match self {
            Instance::Vst3(i) => i.setup(sr),
            #[cfg(target_os = "macos")]
            Instance::Au(i) => i.setup(sr),
        }
    }
    fn get_state(&self) -> Vec<u8> {
        match self {
            Instance::Vst3(i) => i.get_state(),
            #[cfg(target_os = "macos")]
            Instance::Au(i) => i.get_state(),
        }
    }
    fn params(&self) -> Value {
        match self {
            Instance::Vst3(i) => json!(i.params()),
            #[cfg(target_os = "macos")]
            Instance::Au(i) => json!(i.params()),
        }
    }
    fn set_param(&self, id: u32, v: f64) -> Result<(), String> {
        match self {
            Instance::Vst3(i) => {
                i.set_param(id, v);
                Ok(())
            }
            #[cfg(target_os = "macos")]
            Instance::Au(i) => i.set_param(id, v),
        }
    }
    /// Processing latency in samples at `sr`.
    fn latency(&self, sr: f64) -> u64 {
        match self {
            Instance::Vst3(i) => {
                let _ = sr;
                i.latency_samples() as u64
            }
            #[cfg(target_os = "macos")]
            Instance::Au(i) => (i.latency_seconds() * sr).round() as u64,
        }
    }
    /// Reported tail in samples at `sr`; `None` = infinite.
    fn tail(&self, sr: f64) -> Option<u64> {
        match self {
            Instance::Vst3(i) => {
                let _ = sr;
                i.tail_samples().map(u64::from)
            }
            #[cfg(target_os = "macos")]
            Instance::Au(i) => Some((i.tail_seconds() * sr).ceil() as u64),
        }
    }
    fn dirty(&self) -> Arc<AtomicBool> {
        match self {
            Instance::Vst3(i) => i.dirty.clone(),
            #[cfg(target_os = "macos")]
            Instance::Au(i) => i.dirty.clone(),
        }
    }
}

struct Slot {
    spec: SlotSpec,
    inst: Instance,
    bypass: Arc<AtomicBool>,
}

struct Controller {
    host: HostCtx,
    modules: HashMap<PathBuf, Arc<Module>>,
    slots: Vec<Slot>,
    chain: Arc<Mutex<RtChain>>,
    engine: Option<Engine>,
    audition: Option<audition::Audition>,
    last_start: Option<StartArgs>,
    sample_rate: f64,
    tempo: Arc<AtomicU64>,
    editors: HashMap<String, editor::Editor>,
    /// Shared with the watch thread, which turns GUI edits into `dirty` events.
    watched: Arc<Mutex<Vec<(String, Arc<AtomicBool>)>>>,
}

fn b64() -> base64::engine::GeneralPurpose {
    base64::engine::general_purpose::STANDARD
}

impl Controller {
    fn new() -> Self {
        let watched: Arc<Mutex<Vec<(String, Arc<AtomicBool>)>>> = Arc::default();
        {
            let w = watched.clone();
            std::thread::Builder::new()
                .name("fx-watch".into())
                .spawn(move || loop {
                    std::thread::sleep(std::time::Duration::from_millis(700));
                    let keys: Vec<String> = w
                        .lock()
                        .map(|g| {
                            g.iter()
                                .filter(|(_, d)| d.swap(false, Ordering::Relaxed))
                                .map(|(k, _)| k.clone())
                                .collect()
                        })
                        .unwrap_or_default();
                    for key in keys {
                        event("dirty", json!({ "key": key }));
                    }
                })
                .expect("spawn watch");
        }
        Self {
            host: HostCtx::new(),
            modules: HashMap::new(),
            slots: Vec::new(),
            chain: Arc::new(Mutex::new(RtChain {
                slots: Vec::new(),
                sample_rate: DEFAULT_RATE,
            })),
            engine: None,
            audition: None,
            last_start: None,
            sample_rate: DEFAULT_RATE,
            tempo: Arc::new(AtomicU64::new(120.0f64.to_bits())),
            editors: HashMap::new(),
            watched,
        }
    }

    fn handle(&mut self, cmd: Command) -> Result<Value, String> {
        match cmd {
            Command::Ping => Ok(json!({ "version": env!("CARGO_PKG_VERSION") })),
            Command::Scan { extra_paths } => Ok(json!({ "plugins": scan::scan_all(&extra_paths) })),
            Command::Devices => Ok(engine::list_devices()),
            Command::Start(args) => self.start(args),
            Command::Stop => {
                self.engine = None;
                Ok(json!({}))
            }
            Command::Configure { monitor, monitor_gain, input_gain, channel } => {
                if let Some(e) = &self.engine {
                    if let Some(m) = monitor {
                        e.live.monitor.store(m, Ordering::Relaxed);
                    }
                    if let Some(g) = monitor_gain {
                        e.live.monitor_gain.store(g.clamp(0.0, 4.0).to_bits(), Ordering::Relaxed);
                    }
                    if let Some(g) = input_gain {
                        e.live.input_gain.store(g.clamp(0.0, 4.0).to_bits(), Ordering::Relaxed);
                    }
                    if let Some(c) = channel {
                        e.live.channel.store(engine::channel_code(c), Ordering::Relaxed);
                    }
                }
                if let Some(a) = &mut self.last_start {
                    a.monitor = monitor.unwrap_or(a.monitor);
                    a.monitor_gain = monitor_gain.unwrap_or(a.monitor_gain);
                    a.input_gain = input_gain.unwrap_or(a.input_gain);
                    a.channel = channel.unwrap_or(a.channel);
                }
                Ok(json!({}))
            }
            Command::SetChain { slots } => Ok(self.set_chain(slots)),
            Command::Bypass { key, on } => {
                let s = self.slot(&key)?;
                s.bypass.store(on, Ordering::Relaxed);
                s.spec.bypass = on;
                Ok(json!({}))
            }
            Command::OpenEditor { key } => self.open_editor(&key),
            Command::CloseEditor { key } => {
                self.editors.remove(&key);
                Ok(json!({}))
            }
            Command::GetStates => Ok(json!({
                "states": self
                    .slots
                    .iter()
                    .map(|s| (s.spec.key.clone(), Value::String(b64().encode(s.inst.get_state()))))
                    .collect::<serde_json::Map<_, _>>()
            })),
            Command::Params { key } => Ok(json!({ "params": self.slot(&key)?.inst.params() })),
            Command::SetParam { key, id, value } => {
                self.slot(&key)?.inst.set_param(id, value)?;
                Ok(json!({}))
            }
            Command::Tempo { bpm } => {
                self.tempo.store(bpm.clamp(20.0, 400.0).to_bits(), Ordering::Relaxed);
                Ok(json!({}))
            }
            Command::RecordStart { path } => {
                self.engine.as_mut().ok_or("the FX engine is not running")?.record_start(path)?;
                Ok(json!({}))
            }
            Command::RecordStop => {
                let take = self.engine.as_mut().ok_or("the FX engine is not running")?.record_stop()?;
                Ok(json!(take))
            }
            Command::AuditionStart(args) => self.audition_start(args),
            Command::AuditionStop => {
                self.audition = None;
                Ok(json!({}))
            }
            Command::Quit => Ok(json!({})),
        }
    }

    /// Re-run the plugins' setup at `rate` (nothing may be processing).
    fn set_rate(&mut self, rate: f64) {
        if (rate - self.sample_rate).abs() <= 0.5 {
            return;
        }
        for s in &mut self.slots {
            if let Err(e) = s.inst.setup(rate) {
                event("error", json!({ "key": s.spec.key, "message": e }));
            }
        }
        self.sample_rate = rate;
    }

    fn audition_start(&mut self, args: audition::AuditionArgs) -> Result<Value, String> {
        if self.engine.is_some() {
            return Err("the live input engine is running in this plugin host — stop it before auditioning".into());
        }
        // A new audition replaces the running one (its stream stops first).
        self.audition = None;
        let prepared = audition::prepare(&args)?;
        self.set_rate(prepared.rate as f64);
        let a = audition::Audition::start(prepared, &args, self.chain.clone())?;
        let info = a.info();
        self.audition = Some(a);
        Ok(info)
    }

    fn slot(&mut self, key: &str) -> Result<&mut Slot, String> {
        self.slots
            .iter_mut()
            .find(|s| s.spec.key == key)
            .ok_or_else(|| format!("no plugin \"{key}\" in the chain"))
    }

    fn start(&mut self, args: StartArgs) -> Result<Value, String> {
        let recording = self.engine.as_ref().is_some_and(|e| e.recording());
        if recording {
            return Err("can't restart the engine while recording".into());
        }
        if self.audition.is_some() {
            return Err("an audition is playing in this plugin host — stop it before starting the input engine".into());
        }
        self.engine = None;
        let rate = engine::input_rate(args.input.as_deref())? as f64;
        // Nothing is processing (engine is down): reconfigure in place.
        self.set_rate(rate);
        let eng = Engine::start(&args, self.chain.clone())?;
        let out = json!({
            "sample_rate": eng.sample_rate,
            "buffer": eng.buffer,
            "input": eng.input_name,
            "output": eng.output_name,
        });
        self.engine = Some(eng);
        self.last_start = Some(args);
        Ok(out)
    }

    fn create(&mut self, spec: &SlotSpec) -> Result<(Instance, RtSlot, Arc<AtomicBool>), String> {
        create_slot(
            &self.host,
            &mut self.modules,
            spec,
            self.sample_rate,
            self.tempo.clone(),
            ProcessMode::Realtime,
        )
    }

    /// Diff the wanted chain against the live one: keep instances whose key +
    /// plugin match, create the rest, drop what's gone. Instantiation happens
    /// outside the audio lock; the swap itself is a few pointer moves.
    fn set_chain(&mut self, wanted: Vec<SlotSpec>) -> Value {
        let mut old: HashMap<String, Slot> =
            self.slots.drain(..).map(|s| (s.spec.key.clone(), s)).collect();
        let mut fresh: HashMap<String, RtSlot> = HashMap::new();
        let mut results = Vec::new();
        for spec in wanted {
            let reuse = old.get(&spec.key).is_some_and(|s| {
                s.spec.format == spec.format && s.spec.uid == spec.uid && s.spec.path == spec.path
            });
            if reuse {
                let mut s = old.remove(&spec.key).unwrap();
                s.bypass.store(spec.bypass, Ordering::Relaxed);
                s.spec.bypass = spec.bypass;
                s.spec.name = spec.name.clone();
                results.push(json!({ "key": spec.key, "ok": true }));
                self.slots.push(s);
                continue;
            }
            match self.create(&spec) {
                Ok((inst, rt, bypass)) => {
                    fresh.insert(spec.key.clone(), rt);
                    results.push(json!({ "key": spec.key, "ok": true }));
                    self.slots.push(Slot { spec, inst, bypass });
                }
                Err(e) => results.push(json!({ "key": spec.key, "ok": false, "error": e })),
            }
        }
        for key in old.keys() {
            self.editors.remove(key);
        }

        let removed: Vec<RtSlot>;
        {
            let mut c = self.chain.lock().unwrap();
            let mut prev: HashMap<String, RtSlot> =
                c.slots.drain(..).map(|s| (s.key.clone(), s)).collect();
            for s in &self.slots {
                if let Some(rt) = fresh.remove(&s.spec.key).or_else(|| prev.remove(&s.spec.key)) {
                    c.slots.push(rt);
                }
            }
            removed = prev.into_values().collect();
        }
        drop(removed); // audio no longer sees them …
        drop(old); // … so the UI halves can deactivate + terminate safely.

        if let Ok(mut w) = self.watched.lock() {
            *w = self.slots.iter().map(|s| (s.spec.key.clone(), s.inst.dirty())).collect();
        }
        json!({ "slots": results })
    }

    fn open_editor(&mut self, key: &str) -> Result<Value, String> {
        if let Some(e) = self.editors.get(key) {
            e.focus();
            return Ok(json!({}));
        }
        let slot = self.slots.iter().find(|s| s.spec.key == key).ok_or("no such plugin")?;
        let title = if slot.spec.name.is_empty() { key.to_string() } else { slot.spec.name.clone() };
        let ed = match &slot.inst {
            Instance::Vst3(i) => {
                let view = i.create_view().ok_or("this plugin has no editor window")?;
                editor::Editor::open_vst3(key, &title, view)?
            }
            #[cfg(target_os = "macos")]
            Instance::Au(i) => editor::Editor::open_au(key, &title, i)?,
        };
        self.editors.insert(key.to_string(), ed);
        Ok(json!({}))
    }

    /// The user closed an editor window.
    fn editor_closed(&mut self, key: &str) {
        if self.editors.remove(key).is_some() {
            event("editor_closed", json!({ "key": key }));
        }
    }
}

/// Instantiate one plugin (both halves) and restore its saved state. Shared
/// by the live chain (`set_chain`) and the offline `--render` mode.
fn create_slot(
    host: &HostCtx,
    modules: &mut HashMap<PathBuf, Arc<Module>>,
    spec: &SlotSpec,
    sample_rate: f64,
    tempo: Arc<AtomicU64>,
    mode: ProcessMode,
) -> Result<(Instance, RtSlot, Arc<AtomicBool>), String> {
    let state = match &spec.state {
        Some(s) if !s.is_empty() => Some(b64().decode(s).map_err(|e| format!("bad state: {e}"))?),
        _ => None,
    };
    let bypass = Arc::new(AtomicBool::new(spec.bypass));
    let (inst, proc): (Instance, Box<dyn chain::RtProc>) = match spec.format {
        Format::Vst3 => {
            let path = PathBuf::from(&spec.path);
            let module = match modules.get(&path) {
                Some(m) => m.clone(),
                None => {
                    let m = Module::load(&path)?;
                    modules.insert(path.clone(), m.clone());
                    m
                }
            };
            let (i, rt) = Vst3Instance::new(
                module,
                &spec.uid,
                host,
                sample_rate,
                state.as_deref(),
                tempo,
                mode,
            )?;
            (Instance::Vst3(i), Box::new(rt))
        }
        #[cfg(target_os = "macos")]
        Format::Au => {
            let (i, rt) = au::AuInstance::new(&spec.uid, sample_rate, state.as_deref(), mode, tempo)?;
            (Instance::Au(i), Box::new(rt))
        }
        #[cfg(not(target_os = "macos"))]
        Format::Au => {
            let _ = (tempo, mode);
            return Err("Audio Units are only available on macOS".into());
        }
    };
    Ok((
        inst,
        RtSlot {
            key: spec.key.clone(),
            bypass: bypass.clone(),
            proc,
        },
        bypass,
    ))
}

impl Drop for Controller {
    fn drop(&mut self) {
        self.editors.clear();
        self.audition = None;
        self.engine = None;
        self.chain.lock().unwrap().slots.clear();
        self.slots.clear();
    }
}

thread_local! {
    static CTL: RefCell<Option<Controller>> = const { RefCell::new(None) };
}

/// Runs on the main thread. Returns false when the host should exit.
fn handle_on_main(req: Request) -> bool {
    let quit = matches!(req.cmd, Command::Quit);
    let busy = CTL.with(|c| match c.try_borrow_mut() {
        Ok(mut g) => {
            let ctl = g.get_or_insert_with(Controller::new);
            let id = req.id;
            let res = ctl.handle(req.cmd);
            reply(id, res);
            if quit {
                *g = None;
            }
            None
        }
        // A plugin call spun a nested run loop and we re-entered — retry once
        // the outer command returns.
        Err(_) => Some(req),
    });
    if let Some(req) = busy {
        platform::post(req);
    }
    !quit
}

/// Called by the editor window delegate (main thread).
pub fn notify_editor_closed(key: String) {
    CTL.with(|c| {
        if let Ok(mut g) = c.try_borrow_mut() {
            if let Some(ctl) = g.as_mut() {
                ctl.editor_closed(&key);
            }
        }
    });
}

fn stdin_loop(post: impl Fn(Request)) {
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        match serde_json::from_str::<Request>(&line) {
            Ok(req) => post(req),
            Err(e) => {
                let id = serde_json::from_str::<Value>(&line)
                    .ok()
                    .and_then(|v| v.get("id").and_then(Value::as_u64))
                    .unwrap_or(0);
                reply(id, Err(format!("bad request: {e}")));
            }
        }
    }
    // Parent went away: shut down cleanly (releases the audio devices).
    post(Request { id: 0, cmd: Command::Quit });
}

#[cfg(target_os = "macos")]
mod platform {
    use super::*;
    use dispatch2::DispatchQueue;
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSApplication, NSApplicationActivationPolicy};

    pub fn post(req: Request) {
        DispatchQueue::main().exec_async(move || {
            if !handle_on_main(req) {
                std::process::exit(0);
            }
        });
    }

    pub fn run() {
        let mtm = MainThreadMarker::new().expect("main thread");
        let app = NSApplication::sharedApplication(mtm);
        // No Dock icon / menu bar — plugin windows only.
        app.setActivationPolicy(NSApplicationActivationPolicy::Accessory);
        std::thread::Builder::new()
            .name("fx-stdin".into())
            .spawn(|| stdin_loop(post))
            .expect("spawn stdin");
        app.run();
    }
}

#[cfg(not(target_os = "macos"))]
mod platform {
    use super::*;
    use std::sync::mpsc;
    use std::sync::OnceLock;

    static TX: OnceLock<Mutex<mpsc::Sender<Request>>> = OnceLock::new();

    pub fn post(req: Request) {
        if let Some(tx) = TX.get() {
            let _ = tx.lock().unwrap().send(req);
        }
    }

    pub fn run() {
        let (tx, rx) = mpsc::channel();
        let _ = TX.set(Mutex::new(tx));
        std::thread::Builder::new()
            .name("fx-stdin".into())
            .spawn(|| stdin_loop(post))
            .expect("spawn stdin");
        for req in rx {
            if !handle_on_main(req) {
                break;
            }
        }
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    // Child mode used by `scan`: load one bundle, print its classes, exit.
    // Isolated so a plugin that crashes on load can't take the host down.
    if args.get(1).map(String::as_str) == Some("--scan-vst3") {
        if let Some(p) = args.get(2) {
            scan::scan_one_child(p);
        }
        return;
    }
    // One-shot offline render of a WAV through a chain; never returns.
    if args.get(1).map(String::as_str) == Some("--render") {
        render::main(args.get(2).map(String::as_str));
    }
    event("ready", json!({ "version": env!("CARGO_PKG_VERSION") }));
    platform::run();
}

#[cfg(test)]
mod tests {
    //! Exercise the real VST3 path against a plugin bundle. Set
    //! `FXHOST_TEST_PLUGIN=/path/to/Some.vst3` (a gain effect whose param 0 is
    //! a linear gain, e.g. the `vst3` crate's `gain` example) to run; skipped
    //! otherwise.
    use super::*;

    fn plugin() -> Option<String> {
        std::env::var("FXHOST_TEST_PLUGIN").ok()
    }

    fn run(chain: &Arc<Mutex<RtChain>>, v: f32) -> f32 {
        let mut l = vec![v; 512];
        let mut r = vec![v; 512];
        chain.lock().unwrap().process(&mut l, &mut r);
        assert_eq!(l, r);
        l[511]
    }

    #[test]
    fn hosts_a_real_vst3_chain() {
        let Some(path) = plugin() else { return };
        let module = Module::load(std::path::Path::new(&path)).expect("load");
        let classes = module.classes();
        assert!(!classes.is_empty(), "no effect classes");
        let uid = classes[0].uid.clone();

        let mut ctl = Controller::new();
        let spec = |key: &str, state: Option<String>| SlotSpec {
            key: key.into(),
            format: Format::Vst3,
            path: path.clone(),
            uid: uid.clone(),
            name: "Gain".into(),
            state,
            bypass: false,
        };
        let res = ctl.set_chain(vec![spec("a", None)]);
        assert_eq!(res["slots"][0]["ok"], true, "{res}");
        assert_eq!(run(&ctl.chain, 1.0), 1.0);

        // API param edit reaches the processor through IParameterChanges.
        let params = ctl.handle(Command::Params { key: "a".into() }).unwrap();
        let id = params["params"][0]["id"].as_u64().unwrap() as u32;
        ctl.handle(Command::SetParam { key: "a".into(), id, value: 0.5 }).unwrap();
        assert_eq!(run(&ctl.chain, 1.0), 0.5);

        // Two in series, then bypass one.
        let states = ctl.handle(Command::GetStates).unwrap();
        let st = states["states"]["a"].as_str().unwrap().to_string();
        let res = ctl.set_chain(vec![spec("a", None), spec("b", Some(st))]);
        assert_eq!(res["slots"][1]["ok"], true, "{res}");
        // "a" kept its live instance (0.5); "b" restored 0.5 from state.
        assert_eq!(run(&ctl.chain, 1.0), 0.25);
        ctl.handle(Command::Bypass { key: "a".into(), on: true }).unwrap();
        assert_eq!(run(&ctl.chain, 1.0), 0.5);

        // Removal + bad plugin reported, not fatal.
        let mut bad = spec("c", None);
        bad.uid = "00".repeat(16);
        let res = ctl.set_chain(vec![spec("b", None), bad]);
        assert_eq!(res["slots"][1]["ok"], false);
        assert_eq!(ctl.slots.len(), 1);
        assert_eq!(run(&ctl.chain, 1.0), 0.5);

        // Sample-rate change re-runs setupProcessing without losing state.
        ctl.slots[0].inst.setup(44_100.0).unwrap();
        assert_eq!(run(&ctl.chain, 1.0), 0.5);
    }
}
