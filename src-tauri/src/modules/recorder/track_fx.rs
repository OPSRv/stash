//! Freezing a take-editor track's insert chain (`timeline_fx.rs`) to a file.
//!
//! For an audio track with an active chain:
//! 1. its DRY sound — clips with clip level and fades at their timeline
//!    places, 0 → programme end, pre-fader — is rendered by ffmpeg to a
//!    48 kHz stereo float WAV ([`render::track_dry_plan`]);
//! 2. `stash-fxhost --render job.json` runs it through the plugins offline
//!    (latency-compensated; the tail rings up to [`TAIL_MS`] past the end);
//! 3. the result is cached as `<recorder dir>/fxcache/<take>/<track>-<dry>-<chain>.wav`,
//!    where `<dry>` hashes everything that shapes the dry sound (clips,
//!    their sources' path + mtime + size, programme length, rate) and
//!    `<chain>` the active slots in order (format, uid, path, state hash)
//!    plus the tail cap. Same keys → the file is reused; when a new file
//!    lands, the track's older files go.
//!
//! The track then plays (preview) and renders (`render.rs`) from that file
//! from t = 0, followed by its fader / pan / mute / solo and the master. A
//! stale track previews dry — or, when only the plugin settings changed,
//! keeps playing its previous wet file until the new one lands — and the
//! final render freezes whatever is stale first, failing loudly (naming the
//! track and plugin) rather than dropping an effect.
//!
//! Plugin states live content-addressed in `<recorder dir>/fxstate/<sha256>.bin`;
//! unreferenced blobs are collected at startup (older than a day).

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use base64::Engine as _;
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager, State};

use super::commands::{self as rc, RecorderState};
use super::render::{self, Frozen, RenderJob, RenderPlan, RenderSources};
use super::timeline::{self as tl, SourceRef, Stream, Timeline, Track, TrackKind};
use super::timeline_fx::{self as tfx, TrackFxSlot};

/// Freeze status of a take's tracks; payload [`TakeFxStatus`].
pub const EVENT: &str = "recorder:trackfx";
/// Most tail rendered past the programme's end (ms).
pub const TAIL_MS: i64 = 10_000;
pub const SAMPLE_RATE: u32 = 48_000;
/// Auto-freeze waits this long after the last edit.
const AUTO_DELAY: Duration = Duration::from_millis(800);
/// Plugin state blobs younger than this survive garbage collection (an
/// open editor's undo stack may still point at them).
const STATE_GC_AGE: Duration = Duration::from_secs(24 * 3600);
const WHY: &str = "render track FX";

// -------------------- keys (pure) --------------------

fn sha_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

/// Content address of a plugin state blob.
pub fn state_hash(blob: &[u8]) -> String {
    sha_hex(blob)
}

fn short(s: &str) -> String {
    sha_hex(s.as_bytes())[..16].to_string()
}

/// Identity of a file: path + mtime + size (a rewritten file is a new key).
pub fn file_identity(path: &Path) -> String {
    match std::fs::metadata(path) {
        Ok(m) => {
            let mtime = m.modified().ok().and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok()).map_or(0, |d| d.as_nanos());
            format!("{}|{mtime}|{}", path.display(), m.len())
        }
        Err(_) => format!("{}|missing", path.display()),
    }
}

/// Key of the track's dry sound over a programme `length_ms` long;
/// `ident(source)` names a source file's identity.
pub fn dry_key(t: &Track, length_ms: i64, ident: &dyn Fn(&SourceRef) -> String) -> String {
    let mut s = format!("dry1|{SAMPLE_RATE}|{length_ms}");
    for c in t.clips.iter().filter(|c| c.stream == Stream::Audio) {
        if c.len_ms() == 0 || tl::db_to_linear(c.gain_db) <= 0.0 || c.at_ms >= length_ms {
            continue;
        }
        s.push_str(&format!(
            "|{:?}:{}@{}|{}-{}@{}|{:.4}|{}|{}",
            c.source.kind,
            c.source.id.as_deref().unwrap_or(""),
            ident(&c.source),
            c.src_in_ms,
            c.src_out_ms,
            c.at_ms,
            c.gain_db,
            c.fade_in_ms,
            c.fade_out_ms
        ));
    }
    short(&s)
}

/// Key of the track's active chain (`None` = it plays dry).
pub fn chain_key(t: &Track, tail_ms: i64) -> Option<String> {
    let active = tfx::active_slots(t);
    if active.is_empty() {
        return None;
    }
    let mut s = format!("chain1|{SAMPLE_RATE}|{tail_ms}");
    for x in active {
        s.push_str(&format!("|{}|{}|{}|{}", x.format, x.uid, x.path, x.state.as_deref().unwrap_or("-")));
    }
    Some(short(&s))
}

pub(super) fn safe_id(id: &str) -> String {
    id.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' }).collect()
}

pub fn cache_name(track_id: &str, dry: &str, chain: &str) -> String {
    format!("{}-{dry}-{chain}.wav", safe_id(track_id))
}

/// The `--render` job for the host. `states[i]` = slot i's base64 state.
pub fn job_json(input: &Path, output: &Path, slots: &[&TrackFxSlot], states: &[Option<String>], tail_ms: i64) -> Value {
    json!({
        "input": input.to_string_lossy(),
        "output": output.to_string_lossy(),
        "tail_ms": tail_ms,
        "slots": slots.iter().zip(states).map(|(s, st)| json!({
            "key": s.key, "format": s.format, "path": s.path, "uid": s.uid,
            "name": s.name, "state": st, "bypass": false,
        })).collect::<Vec<_>>(),
    })
}

/// A host stderr line `progress\t<0..1>\t<phase>`.
pub fn parse_host_progress(line: &str) -> Option<(f64, String)> {
    let mut it = line.trim_end().split('\t');
    if it.next()? != "progress" {
        return None;
    }
    let f = it.next()?.parse::<f64>().ok().filter(|f| f.is_finite())?.clamp(0.0, 1.0);
    Some((f, it.next().unwrap_or("").to_string()))
}

/// What `--render` answered on stdout.
#[derive(Debug, Clone, PartialEq)]
pub enum HostResult {
    Ok { frames: u64, sample_rate: u64 },
    Failed { error: String, key: Option<String> },
}

/// The last JSON object line with `ok` / `error`.
pub fn parse_host_result(stdout: &str) -> HostResult {
    for line in stdout.lines().rev() {
        let Ok(v) = serde_json::from_str::<Value>(line.trim()) else { continue };
        if v.get("ok").and_then(Value::as_bool) == Some(true) {
            return HostResult::Ok {
                frames: v.get("frames").and_then(Value::as_u64).unwrap_or(0),
                sample_rate: v.get("sample_rate").and_then(Value::as_u64).unwrap_or(SAMPLE_RATE as u64),
            };
        }
        if let Some(e) = v.get("error").and_then(Value::as_str) {
            return HostResult::Failed { error: e.to_string(), key: v.get("key").and_then(Value::as_str).map(str::to_string) };
        }
    }
    HostResult::Failed { error: "the plugin host gave no result".into(), key: None }
}

/// Length (ms) of a PCM / float WAV from its header.
pub fn wav_len_ms(path: &Path) -> Option<i64> {
    let mut f = std::fs::File::open(path).ok()?;
    let mut head = [0u8; 12];
    f.read_exact(&mut head).ok()?;
    if &head[0..4] != b"RIFF" || &head[8..12] != b"WAVE" {
        return None;
    }
    let (mut rate, mut align) = (0u32, 0u16);
    loop {
        let mut ch = [0u8; 8];
        f.read_exact(&mut ch).ok()?;
        let size = u32::from_le_bytes([ch[4], ch[5], ch[6], ch[7]]);
        if &ch[0..4] == b"fmt " {
            let mut fmt = vec![0u8; size as usize];
            f.read_exact(&mut fmt).ok()?;
            rate = u32::from_le_bytes([fmt[4], fmt[5], fmt[6], fmt[7]]);
            align = u16::from_le_bytes([fmt[12], fmt[13]]);
        } else if &ch[0..4] == b"data" {
            if rate == 0 || align == 0 {
                return None;
            }
            return Some((size as u64 / align as u64 * 1000 / rate as u64) as i64);
        } else {
            std::io::copy(&mut (&mut f).take(size as u64 + (size as u64 & 1)), &mut std::io::sink()).ok()?;
        }
    }
}

// -------------------- state blobs --------------------

pub fn state_dir(audio_dir: &Path) -> PathBuf {
    audio_dir.join("fxstate")
}

/// Store a plugin state blob; returns its hash.
pub fn store_state(audio_dir: &Path, blob: &[u8]) -> Result<String, String> {
    let hash = state_hash(blob);
    let dir = state_dir(audio_dir);
    let path = dir.join(format!("{hash}.bin"));
    if !path.exists() {
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let tmp = dir.join(format!("{hash}.part"));
        std::fs::write(&tmp, blob).map_err(|e| e.to_string())?;
        std::fs::rename(&tmp, &path).map_err(|e| e.to_string())?;
    }
    Ok(hash)
}

/// The base64 state a slot restores (`None` = the plugin's defaults).
pub fn load_state_b64(audio_dir: &Path, slot: &TrackFxSlot) -> Result<Option<String>, String> {
    let Some(h) = &slot.state else { return Ok(None) };
    let blob = std::fs::read(state_dir(audio_dir).join(format!("{h}.bin")))
        .map_err(|e| format!("the saved settings of \"{}\" are missing ({e})", slot.name))?;
    Ok(Some(base64::engine::general_purpose::STANDARD.encode(blob)))
}

/// Delete state blobs no stored document references (and older than a day).
pub fn gc_states(audio_dir: &Path, docs: &[String]) -> usize {
    let mut keep = std::collections::HashSet::new();
    for d in docs {
        if let Ok(doc) = serde_json::from_str::<Timeline>(d) {
            keep.extend(doc.tracks.iter().flat_map(|t| &t.fx).filter_map(|s| s.state.clone()));
        }
    }
    let Ok(rd) = std::fs::read_dir(state_dir(audio_dir)) else { return 0 };
    let mut n = 0;
    for e in rd.flatten() {
        let p = e.path();
        let Some(stem) = p.file_stem().and_then(|s| s.to_str()) else { continue };
        let old = e.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_some_and(|a| a > STATE_GC_AGE);
        if !keep.contains(stem) && old && std::fs::remove_file(&p).is_ok() {
            n += 1;
        }
    }
    n
}

pub fn cache_dir(audio_dir: &Path, take: &str) -> PathBuf {
    audio_dir.join("fxcache").join(safe_id(take))
}

/// Take `take` is gone: drop its frozen renders.
pub fn purge_take(audio_dir: &Path, take: &str) {
    let _ = std::fs::remove_dir_all(cache_dir(audio_dir, take));
}


pub use super::track_fx_host::HostState;
use super::track_fx_host::{probe_host, Probe};

// -------------------- state --------------------

pub(super) struct Running {
    name: String,
    pub(super) job: Arc<RenderJob>,
    progress: Arc<AtomicU64>,
}

struct Failed {
    name: String,
    error: String,
    slot: Option<String>,
}

type TrackKey = (String, String);

pub struct TrackFxState {
    audio_dir: PathBuf,
    fxhost_dir: PathBuf,
    pub(super) running: Mutex<HashMap<TrackKey, Running>>,
    failed: Mutex<HashMap<TrackKey, Failed>>,
    debounce: Mutex<HashMap<String, u64>>,
    probe: Mutex<Option<(String, Probe)>>,
}

impl TrackFxState {
    pub fn new(audio_dir: PathBuf, fxhost_dir: PathBuf) -> Self {
        Self {
            audio_dir,
            fxhost_dir,
            running: Mutex::default(),
            failed: Mutex::default(),
            debounce: Mutex::default(),
            probe: Mutex::default(),
        }
    }

    /// The host binary and whether it can render (probed once per binary).
    pub fn host(&self) -> (HostState, Option<PathBuf>) {
        let Some(bin) = super::fx::host::resolve_bin(&self.fxhost_dir) else { return (HostState::Missing, None) };
        let ok = self.probed(&bin).render;
        (if ok { HostState::Ready } else { HostState::Outdated }, Some(bin))
    }

    fn probed(&self, bin: &Path) -> Probe {
        let id = file_identity(bin);
        let cached = self.probe.lock().ok().and_then(|p| p.as_ref().filter(|(k, _)| *k == id).map(|(_, ok)| *ok));
        cached.unwrap_or_else(|| {
            let ok = probe_host(bin);
            if let Ok(mut p) = self.probe.lock() {
                *p = Some((id, ok));
            }
            ok
        })
    }

    /// Whether the installed host can play a live audition (probes once per
    /// binary).
    pub fn can_audition(&self) -> bool {
        super::fx::host::resolve_bin(&self.fxhost_dir).is_some_and(|bin| self.probed(&bin).audition)
    }

    /// [`Self::can_audition`] without probing a binary not probed yet (`true`
    /// then — the audition itself checks).
    fn audition_cached(&self) -> bool {
        let Some(bin) = super::fx::host::resolve_bin(&self.fxhost_dir) else { return false };
        let id = file_identity(&bin);
        self.probe.lock().ok().and_then(|p| p.as_ref().filter(|(k, _)| *k == id).map(|(_, ok)| ok.audition)).unwrap_or(true)
    }
}

// -------------------- per-take context --------------------

/// What freezing a take's tracks needs.
#[derive(Clone)]
pub struct TakeCtx {
    pub id: String,
    pub doc: Timeline,
    pub sources: RenderSources,
    pub take_len_ms: i64,
}

/// The take's stored document and sources (no probing). `None` = no stored
/// document, so no insert chains.
pub fn take_ctx(state: &RecorderState, id: &str) -> Result<Option<TakeCtx>, String> {
    let row = rc::load_row(state, id)?;
    let doc = {
        let repo = state.repo.lock().map_err(|e| e.to_string())?;
        super::timeline_store::stored_doc(&repo, &row)
    };
    let Some(doc) = doc else { return Ok(None) };
    let sources = render::sources_of(state, &row)?;
    Ok(Some(TakeCtx { id: id.to_string(), doc, sources, take_len_ms: row.duration_ms }))
}

/// One track's freeze: its keys, the file it lands in, its active slots.
#[derive(Clone)]
pub struct TrackJob {
    pub track_id: String,
    pub track_name: String,
    pub dry: String,
    pub name: String,
    pub out: PathBuf,
    /// The cached dry render (kept for live audition, see
    /// `track_fx_audition.rs`).
    pub dry_path: PathBuf,
    pub slots: Vec<TrackFxSlot>,
}

/// `None` when the track plays dry (no / bypassed chain).
pub fn plan_track(audio_dir: &Path, ctx: &TakeCtx, t: &Track) -> Option<TrackJob> {
    let chain = chain_key(t, TAIL_MS)?;
    let dry = track_dry_key(ctx, t);
    let name = cache_name(&t.id, &dry, &chain);
    Some(TrackJob {
        track_id: t.id.clone(),
        track_name: t.name.clone(),
        out: cache_dir(audio_dir, &ctx.id).join(&name),
        dry_path: dry_cache_path(audio_dir, &ctx.id, &t.id, &dry),
        dry,
        name,
        slots: tfx::active_slots(t).into_iter().cloned().collect(),
    })
}

/// [`dry_key`] of track `t` in `ctx`.
pub fn track_dry_key(ctx: &TakeCtx, t: &Track) -> String {
    let length = tl::programme_end_ms(&ctx.doc, ctx.take_len_ms);
    let ident = |s: &SourceRef| render::source_path(&ctx.sources, s).map(|p| file_identity(&p)).unwrap_or_else(|_| "missing".into());
    dry_key(t, length, &ident)
}

pub use super::track_fx_audition::{dry_cache_path, prune_dry};

/// A frozen file of the same dry sound under older plugin settings.
fn previous_wet(dir: &Path, tj: &TrackJob) -> Option<PathBuf> {
    let prefix = format!("{}-{}-", safe_id(&tj.track_id), tj.dry);
    std::fs::read_dir(dir)
        .ok()?
        .flatten()
        .map(|e| e.path())
        .find(|p| p.extension().is_some_and(|x| x == "wav") && p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with(&prefix)))
}

// -------------------- status --------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum FxPhase {
    /// No active chain: the track plays dry.
    None,
    Stale,
    Rendering,
    Ready,
    Error,
}

#[derive(Debug, Clone, Serialize)]
pub struct TrackFxStatus {
    pub track_id: String,
    pub state: FxPhase,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub progress: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// The slot that failed (its key).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_slot: Option<String>,
    /// The wet file the preview plays (absolute): the current render when
    /// `ready`, else a render of the same clips under older plugin settings.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_path: Option<String>,
    /// `file_path` is the current render.
    pub fresh: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wet_len_ms: Option<i64>,
    pub tail_ms: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct TakeFxStatus {
    pub recording_id: String,
    pub host: HostState,
    /// Tracks with a chain (bypassed ones as `none`).
    pub tracks: Vec<TrackFxStatus>,
    /// Only the listed tracks changed (progress ticks).
    pub partial: bool,
    /// The host can play a live audition (false = an older host: update it).
    pub audition: bool,
}

fn host_error(h: HostState, track: &str) -> String {
    match h {
        HostState::Missing => format!("\"{track}\" has plugins but the plugin host isn't installed — install it from the FX panel"),
        _ => format!("the installed plugin host is too old to render track FX (\"{track}\") — update it from the FX panel"),
    }
}

fn track_status(st: &TrackFxState, take: &str, tj: &TrackJob) -> TrackFxStatus {
    let key = (take.to_string(), tj.track_id.clone());
    let ready = tj.out.is_file();
    let prev = if ready { Some(tj.out.clone()) } else { previous_wet(&cache_dir(&st.audio_dir, take), tj) };
    let mut s = TrackFxStatus {
        track_id: tj.track_id.clone(),
        state: if ready { FxPhase::Ready } else { FxPhase::Stale },
        progress: None,
        error: None,
        error_slot: None,
        wet_len_ms: prev.as_deref().and_then(wav_len_ms),
        file_path: prev.map(|p| p.display().to_string()),
        fresh: ready,
        tail_ms: TAIL_MS,
    };
    if ready {
        return s;
    }
    if let Some(r) = st.running.lock().ok().and_then(|m| m.get(&key).filter(|r| r.name == tj.name).map(|r| r.progress.load(Ordering::Relaxed))) {
        s.state = FxPhase::Rendering;
        s.progress = Some(f64::from_bits(r));
    } else if let Some((e, slot)) = st.failed.lock().ok().and_then(|m| m.get(&key).filter(|f| f.name == tj.name).map(|f| (f.error.clone(), f.slot.clone()))) {
        s.state = FxPhase::Error;
        s.error = Some(e);
        s.error_slot = slot;
    }
    s
}

/// Status of every track of `take` that has a chain.
pub fn status(app: &AppHandle, take: &str) -> Result<TakeFxStatus, String> {
    let rs = app.state::<RecorderState>();
    let st = app.state::<TrackFxState>();
    let ctx = take_ctx(&rs, take)?;
    let mut tracks = Vec::new();
    let mut any = false;
    if let Some(ctx) = &ctx {
        for t in ctx.doc.tracks.iter().filter(|t| t.kind == TrackKind::Audio && !t.fx.is_empty()) {
            match plan_track(&st.audio_dir, ctx, t) {
                Some(tj) => {
                    any = true;
                    tracks.push(track_status(&st, take, &tj));
                }
                None => tracks.push(TrackFxStatus {
                    track_id: t.id.clone(),
                    state: FxPhase::None,
                    progress: None,
                    error: None,
                    error_slot: None,
                    file_path: None,
                    fresh: false,
                    wet_len_ms: None,
                    tail_ms: TAIL_MS,
                }),
            }
        }
    }
    let host = if any { st.host().0 } else { st.host_cached() };
    Ok(TakeFxStatus { recording_id: take.to_string(), host, tracks, partial: false, audition: st.audition_cached() })
}

impl TrackFxState {
    /// Host state without probing a binary not probed yet (`ready` then).
    fn host_cached(&self) -> HostState {
        match super::fx::host::resolve_bin(&self.fxhost_dir) {
            None => HostState::Missing,
            Some(bin) => {
                let id = file_identity(&bin);
                match self.probe.lock().ok().and_then(|p| p.as_ref().filter(|(k, _)| *k == id).map(|(_, ok)| ok.render)) {
                    Some(false) => HostState::Outdated,
                    _ => HostState::Ready,
                }
            }
        }
    }
}

fn emit_status(app: &AppHandle, take: &str) {
    match status(app, take) {
        Ok(s) => {
            let _ = app.emit(EVENT, &s);
        }
        Err(e) => tracing::debug!("trackfx status of {take}: {e}"),
    }
}

// -------------------- freezing --------------------

/// Run `--render` on `job_path`, feeding `progress` (0..1). Blocking.
fn run_host(bin: &Path, job_path: &Path, job: &RenderJob, mut progress: impl FnMut(f64)) -> Result<HostResult, String> {
    let mut child = Command::new(bin)
        .arg("--render")
        .arg(job_path)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("start plugin host: {e}"))?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    *job.child.lock().map_err(|e| e.to_string())? = Some(child);
    if job.is_cancelled() {
        job.cancel();
    }
    let out_thread = std::thread::spawn(move || {
        let mut s = String::new();
        if let Some(mut o) = stdout {
            let _ = o.read_to_string(&mut s);
        }
        s
    });
    if let Some(err) = stderr {
        for line in BufReader::new(err).lines().map_while(Result::ok) {
            if let Some((f, _)) = parse_host_progress(&line) {
                progress(f);
            }
        }
    }
    loop {
        let mut guard = job.child.lock().map_err(|e| e.to_string())?;
        let Some(c) = guard.as_mut() else { break };
        if let Ok(Some(_)) | Err(_) = c.try_wait() {
            *guard = None;
            break;
        }
        drop(guard);
        std::thread::sleep(Duration::from_millis(20));
    }
    let out = out_thread.join().unwrap_or_default();
    if job.is_cancelled() {
        return Err(render::CANCELLED.into());
    }
    Ok(parse_host_result(&out))
}

/// Dry render + plugin render of one track into `tj.out`. Blocking.
fn freeze_blocking(
    ffmpeg: &Path,
    bin: &Path,
    audio_dir: &Path,
    plan: &RenderPlan,
    tj: &TrackJob,
    job: &RenderJob,
    progress: &dyn Fn(f64),
) -> Result<(), (String, Option<String>)> {
    let dir = tj.out.parent().ok_or(("bad cache path".to_string(), None))?;
    let nonce = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map_or(0, |d| d.as_nanos());
    let work = dir.join(format!(".work-{}-{nonce:x}", safe_id(&tj.track_id)));
    std::fs::create_dir_all(&work).map_err(|e| (e.to_string(), None))?;
    let res = (|| {
        let dry = work.join("dry.wav");
        render::run_with_progress(ffmpeg, &render::dry_args(plan, &dry), plan.length_ms, job, |f| progress(0.25 * f)).map_err(|e| (e, None))?;
        let states = tj.slots.iter().map(|s| load_state_b64(audio_dir, s)).collect::<Result<Vec<_>, _>>().map_err(|e| (e, None))?;
        let slots: Vec<&TrackFxSlot> = tj.slots.iter().collect();
        let job_path = work.join("job.json");
        std::fs::write(&job_path, job_json(&dry, &tj.out, &slots, &states, TAIL_MS).to_string()).map_err(|e| (e.to_string(), None))?;
        match run_host(bin, &job_path, job, |f| progress(0.25 + 0.75 * f)).map_err(|e| (e, None))? {
            HostResult::Ok { .. } if tj.out.is_file() => {
                // The dry sound stays for live audition.
                if std::fs::rename(&dry, &tj.dry_path).is_ok() {
                    prune_dry(&tj.dry_path, &tj.track_id);
                }
                Ok(())
            }
            HostResult::Ok { .. } => Err(("the plugin host wrote no file".to_string(), None)),
            HostResult::Failed { error, key } => Err((error, key)),
        }
    })();
    let _ = std::fs::remove_dir_all(&work);
    let _ = std::fs::remove_file(format!("{}.part", tj.out.display()));
    res
}

/// The message a failed freeze shows (names the track and plugin).
fn failure_message(tj: &TrackJob, error: &str, key: Option<&str>) -> String {
    match key.and_then(|k| tj.slots.iter().find(|s| s.key == k)) {
        Some(s) => format!(
            "plugin \"{}\" on \"{}\" could not run: {error} — install it, or bypass / remove it",
            s.name, tj.track_name
        ),
        None => format!("the plugins on \"{}\" could not render: {error}", tj.track_name),
    }
}

/// Freeze one track (the newest request for a track wins: an older running
/// freeze of it is cancelled). `parent`: a render whose cancel stops this
/// too; `on_progress` gets 0..1.
async fn run_freeze(
    app: &AppHandle,
    ctx: &TakeCtx,
    tj: TrackJob,
    parent: Option<Arc<RenderJob>>,
    on_progress: Option<Arc<dyn Fn(f64) + Send + Sync>>,
) -> Result<Frozen, String> {
    let st = app.state::<TrackFxState>();
    let key = (ctx.id.clone(), tj.track_id.clone());
    let fail = |msg: String, slot: Option<String>| {
        if let Ok(mut f) = st.failed.lock() {
            f.insert(key.clone(), Failed { name: tj.name.clone(), error: msg.clone(), slot });
        }
        emit_status(app, &ctx.id);
        Err(msg)
    };
    let (host, bin) = st.host();
    let Some(bin) = bin.filter(|_| host == HostState::Ready) else { return fail(host_error(host, &tj.track_name), None) };
    let plan = match render::track_dry_plan(&ctx.doc, &tj.track_id, &ctx.sources, ctx.take_len_ms) {
        Ok(p) => p,
        Err(e) => return fail(format!("\"{}\": {e}", tj.track_name), None),
    };
    if let Some(p) = plan.inputs.iter().find(|p| !p.path.exists()) {
        return fail(format!("\"{}\": source file {} is missing — delete its clips", tj.track_name, p.path.display()), None);
    }
    let ffmpeg = match super::fx::mux::ffmpeg_dir(WHY) {
        Ok(d) => d.join("ffmpeg"),
        Err(e) => return fail(e, None),
    };
    let job = Arc::new(RenderJob::default());
    if let Some(p) = &parent {
        // The render's Cancel kills this freeze's child right away.
        p.link(&job);
    }
    let progress = Arc::new(AtomicU64::new(0f64.to_bits()));
    {
        let mut running = st.running.lock().map_err(|e| e.to_string())?;
        if let Some(old) = running.insert(key.clone(), Running { name: tj.name.clone(), job: job.clone(), progress: progress.clone() }) {
            old.job.cancel();
        }
    }
    if let Ok(mut f) = st.failed.lock() {
        f.remove(&key);
    }
    emit_status(app, &ctx.id);

    let (app2, take, track) = (app.clone(), ctx.id.clone(), tj.track_id.clone());
    let (job2, audio_dir, tj2) = (job.clone(), st.audio_dir.clone(), tj.clone());
    let from_render = parent.is_some();
    let ran = tauri::async_runtime::spawn_blocking(move || {
        let _ = std::fs::create_dir_all(tj2.out.parent().unwrap_or(Path::new(".")));
        let last = Mutex::new((-1.0f64, std::time::Instant::now()));
        let tick = |f: f64| {
            if parent.as_ref().is_some_and(|p| p.is_cancelled()) {
                job2.cancel();
            }
            progress.store(f.to_bits(), Ordering::Relaxed);
            if let Some(cb) = &on_progress {
                cb(f);
            }
            let Ok(mut l) = last.lock() else { return };
            if f - l.0 >= 0.02 && l.1.elapsed() >= Duration::from_millis(100) {
                *l = (f, std::time::Instant::now());
                let s = TrackFxStatus {
                    track_id: track.clone(),
                    state: FxPhase::Rendering,
                    progress: Some(f),
                    error: None,
                    error_slot: None,
                    file_path: None,
                    fresh: false,
                    wet_len_ms: None,
                    tail_ms: TAIL_MS,
                };
                let host = HostState::Ready;
                let _ = app2.emit(EVENT, TakeFxStatus { recording_id: take.clone(), host, tracks: vec![s], partial: true, audition: true });
            }
        };
        freeze_blocking(&ffmpeg, &bin, &audio_dir, &plan, &tj2, &job2, &tick)
    })
    .await
    .map_err(|e| (e.to_string(), None))
    .and_then(|r| r);
    let ours = {
        let mut running = st.running.lock().map_err(|e| e.to_string())?;
        let ours = running.get(&key).is_some_and(|r| Arc::ptr_eq(&r.job, &job));
        if ours {
            running.remove(&key);
        }
        ours
    };
    match ran {
        Ok(()) => {
            // The track's older renders go (this one is current).
            if let Ok(rd) = std::fs::read_dir(cache_dir(&st.audio_dir, &ctx.id)) {
                let prefix = format!("{}-", safe_id(&tj.track_id));
                for p in rd.flatten().map(|e| e.path()) {
                    let n = p.file_name().and_then(|n| n.to_str()).unwrap_or_default().to_string();
                    if p != tj.out && n.starts_with(&prefix) && n.ends_with(".wav") {
                        let _ = std::fs::remove_file(&p);
                    }
                }
            }
            emit_status(app, &ctx.id);
            Ok(Frozen { len_ms: wav_len_ms(&tj.out).unwrap_or(0), path: tj.out })
        }
        Err((e, _)) if e == render::CANCELLED || job.is_cancelled() => {
            if ours {
                emit_status(app, &ctx.id);
            }
            Err(if from_render { render::CANCELLED.into() } else { e })
        }
        Err((e, slot)) => fail(failure_message(&tj, &e, slot.as_deref()), slot),
    }
}

/// Start background freezes of `take`'s stale tracks (`only`: one track).
/// `retry`: also tracks whose last freeze of the same content failed, and
/// re-render ready ones too when `force`.
pub async fn freeze(app: &AppHandle, take: &str, only: Option<&str>, retry: bool, force: bool) -> Result<TakeFxStatus, String> {
    let rs = app.state::<RecorderState>();
    let st = app.state::<TrackFxState>();
    let Some(ctx) = take_ctx(&rs, take)? else { return status(app, take) };
    let only_idx = match only {
        Some(q) => Some(tl::find_track(&ctx.doc, q).ok_or_else(|| format!("no track matching \"{q}\""))?),
        None => None,
    };
    let ctx = Arc::new(ctx);
    for (i, t) in ctx.doc.tracks.iter().enumerate() {
        if only_idx.is_some_and(|o| o != i) {
            continue;
        }
        let Some(tj) = plan_track(&st.audio_dir, &ctx, t) else { continue };
        let key = (take.to_string(), tj.track_id.clone());
        if force && tj.out.is_file() {
            let _ = std::fs::remove_file(&tj.out);
        }
        let running = st.running.lock().ok().is_some_and(|m| m.get(&key).is_some_and(|r| r.name == tj.name));
        let failed = st.failed.lock().ok().is_some_and(|m| m.get(&key).is_some_and(|f| f.name == tj.name));
        if tj.out.is_file() || running || (failed && !retry) {
            continue;
        }
        let (app2, ctx2) = (app.clone(), ctx.clone());
        tauri::async_runtime::spawn(async move {
            let _ = run_freeze(&app2, &ctx2, tj, None, None).await;
        });
    }
    // Let the jobs register before reporting.
    tokio::task::yield_now().await;
    status(app, take)
}

/// For the final render: every audible track with an active chain frozen
/// and fresh (freezing what is stale now), by track id. Fails with the
/// first track that can't be frozen — a render never drops an effect.
/// `on_progress` (0..1 over the freezes) is called only when work is done.
pub async fn ensure_frozen(
    app: Option<&AppHandle>,
    ctx: &TakeCtx,
    parent: Arc<RenderJob>,
    on_progress: Arc<dyn Fn(f64) + Send + Sync>,
) -> Result<HashMap<String, Frozen>, String> {
    let solo = tl::any_solo(&ctx.doc);
    let audible: Vec<&Track> = ctx
        .doc
        .tracks
        .iter()
        .filter(|t| t.kind == TrackKind::Audio && tl::effective_gain(t, solo, &tl::Master::UNITY) > 0.0 && chain_key(t, TAIL_MS).is_some())
        .collect();
    if audible.is_empty() {
        return Ok(HashMap::new());
    }
    let app = app.ok_or("track FX need the app running")?;
    let st = app.state::<TrackFxState>();
    let jobs: Vec<TrackJob> = audible.iter().filter_map(|t| plan_track(&st.audio_dir, ctx, t)).collect();
    let stale: Vec<&TrackJob> = jobs.iter().filter(|j| !j.out.is_file()).collect();
    let n = stale.len().max(1) as f64;
    let mut out = HashMap::new();
    for (i, tj) in stale.iter().enumerate() {
        let cb = on_progress.clone();
        let scaled: Arc<dyn Fn(f64) + Send + Sync> = Arc::new(move |f| cb((i as f64 + f) / n));
        let f = run_freeze(app, ctx, (*tj).clone(), Some(parent.clone()), Some(scaled)).await?;
        out.insert(tj.track_id.clone(), f);
    }
    for tj in &jobs {
        out.entry(tj.track_id.clone()).or_insert_with(|| Frozen { path: tj.out.clone(), len_ms: wav_len_ms(&tj.out).unwrap_or(0) });
    }
    Ok(out)
}

/// A take's document changed: report the new status at once, resync an open
/// plugin-edit session, then (debounced) freeze what went stale.
pub fn on_timeline_changed(app: &AppHandle, take: &str) {
    let Some(st) = app.try_state::<TrackFxState>() else { return };
    let gen = {
        let Ok(mut d) = st.debounce.lock() else { return };
        let g = d.entry(take.to_string()).or_default();
        *g += 1;
        *g
    };
    let (app, take) = (app.clone(), take.to_string());
    tauri::async_runtime::spawn(async move {
        emit_status(&app, &take);
        super::track_fx_edit::resync(&app, &take).await;
        tokio::time::sleep(AUTO_DELAY).await;
        let st = app.state::<TrackFxState>();
        if st.debounce.lock().ok().and_then(|d| d.get(&take).copied()) != Some(gen) {
            return;
        }
        let _ = freeze(&app, &take, None, false, false).await;
    });
}

// -------------------- Tauri commands --------------------

#[tauri::command]
pub fn recorder_track_fx_status(app: AppHandle, take_id: String) -> Result<TakeFxStatus, String> {
    status(&app, &take_id)
}

/// Freeze `track` (or every stale track): retries failed ones; `force`
/// re-renders a ready one too.
#[tauri::command]
pub async fn recorder_track_fx_freeze(
    app: AppHandle,
    take_id: String,
    track: Option<String>,
    force: Option<bool>,
) -> Result<TakeFxStatus, String> {
    freeze(&app, &take_id, track.as_deref(), true, force.unwrap_or(false)).await
}

/// Plugin windows of a track slot (see `track_fx_edit.rs`).
#[tauri::command]
pub async fn recorder_track_fx_open_editor(
    app: AppHandle,
    _state: State<'_, RecorderState>,
    take_id: String,
    track: String,
    slot: String,
) -> Result<(), String> {
    super::track_fx_edit::open_editor(&app, &take_id, &track, &slot).await
}

/// The editor closed: save what the plugin windows changed, close them.
#[tauri::command]
pub async fn recorder_track_fx_close_editors(app: AppHandle, take_id: String) -> Result<(), String> {
    super::track_fx_edit::close(&app, Some(&take_id)).await;
    Ok(())
}

#[cfg(test)]
#[path = "track_fx_tests.rs"]
mod tests;
