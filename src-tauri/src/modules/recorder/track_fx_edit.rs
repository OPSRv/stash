//! Plugin windows for take-editor track FX: a SECOND long-lived
//! `stash-fxhost` (the live recorder rack keeps its own process and realtime
//! chain untouched). This one never calls `start` (no input device): it
//! hosts the instances whose windows the user opened, and opens an output
//! only while a live audition plays (below).
//!
//! Flow: `open_editor` loads the slot into the edit host (`set_chain` with
//! its saved state restored, keys `<track>|<slot>`) and opens its window.
//! The host reports GUI edits as `dirty {key}`; once the knob settles
//! ([`SETTLE`] after the last tick) the states are pulled (`get_states`),
//! stored content-addressed and written into the timeline as ONE
//! `SetTrackFx` edit (one undo step), which marks the track stale → the
//! auto-freeze re-renders it → the preview swaps the new sound in.
//!
//! Every document change resyncs the session ([`resync`]): a removed slot or
//! track unloads (its window closes); a state that changed under it (undo)
//! reloads the instance and reopens its window.
//!
//! The same host plays the LIVE audition (`track_fx_audition.rs`): it then
//! holds the auditioned track's whole chain (in order, with its bypasses —
//! other tracks' open windows are bypassed in the host) and plays the track's
//! dry sound through it to the default output, so window tweaks are heard at
//! once; the timeline still re-renders after they settle.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use base64::Engine as _;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};

use super::commands::RecorderState;
use super::fx::host::{self, HostProc};
use super::timeline::{find_track, Op};
use super::timeline_fx::{find_slot, TrackFxSlot};
use super::{timeline_store as store, track_fx};

/// GUI edits are written once the plugin has been quiet this long.
const SETTLE: Duration = Duration::from_millis(1500);
/// Open / closed plugin windows; payload `{recording_id, track, slot, open}`.
pub const EVENT: &str = "recorder:trackfx:editor";

pub(super) struct Loaded {
    pub(super) track: String,
    pub(super) slot: TrackFxSlot,
    /// State hash the instance was loaded with / last saved as.
    pub(super) known: Option<String>,
    pub(super) open: bool,
}

impl Loaded {
    pub(super) fn host_key(&self) -> String {
        format!("{}|{}", self.track, self.slot.key)
    }
}

pub(super) struct Session {
    pub(super) proc: HostProc,
    pub(super) take: String,
    pub(super) loaded: Vec<Loaded>,
    /// A live audition is playing (see `track_fx_audition.rs`).
    pub(super) audition: Option<super::track_fx_audition::Audition>,
}

#[derive(Default)]
pub struct TrackFxEditState {
    pub(super) session: Mutex<Option<Session>>,
    /// Serialises whole operations (they await the host between steps).
    pub(super) ops: tokio::sync::Mutex<()>,
    generation: AtomicU64,
    /// Bumped by every `dirty`; a capture runs once it stops moving.
    dirty: AtomicU64,
    /// Host keys reported `dirty` since the last capture.
    dirty_keys: Mutex<HashSet<String>>,
    /// The audition's last reported position (ms, f64 bits) and output peak
    /// (f32 bits).
    pub(super) audition_pos: AtomicU64,
    pub(super) audition_peak: AtomicU32,
}

/// Send `cmd` to the session's host and await the reply.
pub(super) async fn call(app: &AppHandle, cmd: Value) -> Result<Value, String> {
    let st = app.state::<TrackFxEditState>();
    let rx = {
        let mut g = st.session.lock().map_err(|e| e.to_string())?;
        let s = g.as_mut().ok_or("the plugin window host is not running")?;
        s.proc.send(cmd)?
    };
    host::wait_reply(rx, host::CALL_TIMEOUT).await
}

fn spec_of(app: &AppHandle, l: &Loaded, aud: Option<&super::track_fx_audition::Audition>) -> Result<Value, String> {
    let audio_dir = &app.state::<RecorderState>().audio_dir;
    let mut slot = l.slot.clone();
    slot.state = l.known.clone();
    Ok(json!({
        "key": l.host_key(),
        "format": slot.format,
        "path": slot.path,
        "uid": slot.uid,
        "name": slot.name,
        "state": track_fx::load_state_b64(audio_dir, &slot)?,
        "bypass": aud.is_some_and(|a| a.bypasses(l)),
    }))
}

/// Push the loaded slots (minus `skip`) to the host — an auditioned track's
/// chain first, in its order; errors by host key.
pub(super) async fn push_chain(app: &AppHandle, skip: &[String]) -> Result<HashMap<String, String>, String> {
    let slots = {
        let st = app.state::<TrackFxEditState>();
        let g = st.session.lock().map_err(|e| e.to_string())?;
        let s = g.as_ref().ok_or("the plugin window host is not running")?;
        let aud = s.audition.as_ref();
        let mut list: Vec<&Loaded> = s.loaded.iter().filter(|l| !skip.contains(&l.host_key())).collect();
        if let Some(a) = aud {
            list.sort_by_key(|l| a.rank(l));
        }
        list.into_iter().map(|l| spec_of(app, l, aud)).collect::<Result<Vec<_>, _>>()?
    };
    let res = call(app, json!({ "cmd": "set_chain", "slots": slots })).await?;
    let mut errors = HashMap::new();
    for r in res.get("slots").and_then(Value::as_array).into_iter().flatten() {
        if r.get("ok").and_then(Value::as_bool) == Some(false) {
            let key = r.get("key").and_then(Value::as_str).unwrap_or_default().to_string();
            errors.insert(key, r.get("error").and_then(Value::as_str).unwrap_or("failed to load").to_string());
        }
    }
    Ok(errors)
}

fn notify(app: &AppHandle, take: &str, track: &str, slot: &str, open: bool) {
    let _ = app.emit(EVENT, json!({ "recording_id": take, "track": track, "slot": slot, "open": open }));
}

/// Spawn the edit host for `take` (a session of another take is saved and
/// closed first).
pub(super) async fn ensure_session(app: &AppHandle, take: &str) -> Result<(), String> {
    let st = app.state::<TrackFxEditState>();
    let other = st.session.lock().map_err(|e| e.to_string())?.as_ref().map(|s| s.take.clone()).filter(|t| t != take);
    if other.is_some() {
        capture_locked(app).await;
        drop(st.session.lock().map_err(|e| e.to_string())?.take());
    }
    if st.session.lock().map_err(|e| e.to_string())?.is_some() {
        return Ok(());
    }
    // Windows don't need `--render`: any installed host will do.
    let bin = super::fx::host::resolve_bin(&app.state::<super::fx::FxState>().dir)
        .ok_or("the plugin host isn't installed yet — install it from the FX panel")?;
    let generation = st.generation.fetch_add(1, Ordering::SeqCst) + 1;
    let (app_ev, app_exit) = (app.clone(), app.clone());
    let proc = HostProc::spawn(
        &bin,
        generation,
        move |name, msg| on_event(&app_ev, name, msg),
        move || {
            let st = app_exit.state::<TrackFxEditState>();
            let gone = st.session.lock().ok().and_then(|mut g| {
                if g.as_ref().is_some_and(|s| s.proc.generation == generation) {
                    g.take()
                } else {
                    None
                }
            });
            if let Some(s) = gone {
                for l in s.loaded.iter().filter(|l| l.open) {
                    notify(&app_exit, &s.take, &l.track, &l.slot.key, false);
                }
                if let Some(a) = &s.audition {
                    super::track_fx_audition::notify_stopped(&app_exit, &s.take, &a.track);
                }
                // The host process already exited; dropping just reaps it.
                std::thread::spawn(move || drop(s));
            }
        },
    )?;
    *st.session.lock().map_err(|e| e.to_string())? = Some(Session { proc, take: take.to_string(), loaded: Vec::new(), audition: None });
    Ok(())
}

/// Open the plugin window of `slot` on `track` of `take`.
pub async fn open_editor(app: &AppHandle, take: &str, track: &str, slot: &str) -> Result<(), String> {
    let st = app.state::<TrackFxEditState>();
    let _op = st.ops.lock().await;
    let rs = app.state::<RecorderState>();
    let ctx = track_fx::take_ctx(&rs, take)?.ok_or("this take has no plugins")?;
    let ti = find_track(&ctx.doc, track).ok_or_else(|| format!("no track matching \"{track}\""))?;
    let t = &ctx.doc.tracks[ti];
    let si = find_slot(t, slot).ok_or_else(|| format!("no plugin matching \"{slot}\" on \"{}\"", t.name))?;
    let s = t.fx[si].clone();
    let host_key = format!("{}|{}", t.id, s.key);
    ensure_session(app, take).await?;
    {
        let mut g = st.session.lock().map_err(|e| e.to_string())?;
        let sess = g.as_mut().ok_or("the plugin window host is not running")?;
        if !sess.loaded.iter().any(|l| l.host_key() == host_key) {
            sess.loaded.push(Loaded { track: t.id.clone(), known: s.state.clone(), slot: s.clone(), open: false });
        }
    }
    let errors = push_chain(app, &[]).await?;
    if let Some(e) = errors.get(&host_key) {
        if let Ok(mut g) = st.session.lock() {
            if let Some(sess) = g.as_mut() {
                sess.loaded.retain(|l| l.host_key() != host_key);
            }
        }
        return Err(format!("plugin \"{}\" could not load: {e}", s.name));
    }
    call(app, json!({ "cmd": "open_editor", "key": host_key })).await?;
    if let Ok(mut g) = st.session.lock() {
        if let Some(l) = g.as_mut().and_then(|sess| sess.loaded.iter_mut().find(|l| l.host_key() == host_key)) {
            l.open = true;
        }
    }
    notify(app, take, &t.id, &s.key, true);
    Ok(())
}

fn on_event(app: &AppHandle, name: &str, msg: &Value) {
    let st = app.state::<TrackFxEditState>();
    match name {
        "dirty" => {
            if let (Some(k), Ok(mut d)) = (msg.get("key").and_then(Value::as_str), st.dirty_keys.lock()) {
                d.insert(k.to_string());
            }
            let gen = st.dirty.fetch_add(1, Ordering::SeqCst) + 1;
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(SETTLE).await;
                if app.state::<TrackFxEditState>().dirty.load(Ordering::SeqCst) == gen {
                    capture(&app).await;
                }
            });
        }
        "audition" | "meter" => super::track_fx_audition::on_event(app, name, msg),
        "editor_closed" => {
            let Some(key) = msg.get("key").and_then(Value::as_str).map(str::to_string) else { return };
            let app = app.clone();
            tauri::async_runtime::spawn(async move { unload(&app, &key).await });
        }
        _ => {}
    }
}

/// The user closed a window: save its state, unload the instance.
async fn unload(app: &AppHandle, host_key: &str) {
    let st = app.state::<TrackFxEditState>();
    let _op = st.ops.lock().await;
    capture_locked(app).await;
    let gone = st.session.lock().ok().and_then(|mut g| {
        let s = g.as_mut()?;
        let i = s.loaded.iter().position(|l| l.host_key() == host_key)?;
        // The auditioned chain stays loaded (it is playing); only its window closed.
        if s.audition.as_ref().is_some_and(|a| a.track == s.loaded[i].track) {
            s.loaded[i].open = false;
            let l = &s.loaded[i];
            return Some((s.take.clone(), l.track.clone(), l.slot.key.clone(), false));
        }
        let l = s.loaded.remove(i);
        Some((s.take.clone(), l.track, l.slot.key, s.loaded.is_empty() && s.audition.is_none()))
    });
    let Some((take, track, slot, empty)) = gone else { return };
    notify(app, &take, &track, &slot, false);
    if empty {
        drop(st.session.lock().ok().and_then(|mut g| g.take()));
    } else {
        let _ = push_chain(app, &[]).await;
    }
}

/// Pull the instances' states and write the changed ones into the timeline
/// as one edit.
pub async fn capture(app: &AppHandle) {
    let st = app.state::<TrackFxEditState>();
    let _op = st.ops.lock().await;
    capture_locked(app).await;
}

pub(super) async fn capture_locked(app: &AppHandle) {
    let st = app.state::<TrackFxEditState>();
    let Ok(res) = call(app, json!({ "cmd": "get_states" })).await else { return };
    let Some(states) = res.get("states").and_then(Value::as_object) else { return };
    let audio_dir = app.state::<RecorderState>().audio_dir.clone();
    let mut ops = Vec::new();
    let mut take = String::new();
    // Only instances a window could have changed: open ones and those the
    // host reported dirty (an auditioned slot without a window keeps its
    // stored state — re-saving it would only re-render the same sound).
    let dirty: HashSet<String> = st.dirty_keys.lock().map(|mut d| std::mem::take(&mut *d)).unwrap_or_default();
    if let Ok(mut g) = st.session.lock() {
        let Some(s) = g.as_mut() else { return };
        take = s.take.clone();
        for l in s.loaded.iter_mut().filter(|l| l.open || dirty.contains(&l.host_key())) {
            let Some(b64) = states.get(&l.host_key()).and_then(Value::as_str).filter(|b| !b.is_empty()) else { continue };
            let Ok(blob) = base64::engine::general_purpose::STANDARD.decode(b64) else { continue };
            let Ok(hash) = track_fx::store_state(&audio_dir, &blob) else { continue };
            if l.known.as_deref() != Some(hash.as_str()) {
                l.known = Some(hash.clone());
                ops.push(Op::SetTrackFx { track: l.track.clone(), slot: l.slot.key.clone(), bypass: None, state: Some(hash) });
            }
        }
    }
    if ops.is_empty() {
        return;
    }
    let rs = app.state::<RecorderState>();
    if store::apply(Some(app), &rs, &take, &ops, None).await.is_err() {
        // A slot went away meanwhile: write what still applies.
        for op in ops {
            let _ = store::apply(Some(app), &rs, &take, std::slice::from_ref(&op), None).await;
        }
    }
}

/// Bring the session in line with `take`'s document: unload slots that are
/// gone, reload (and reopen) ones whose state changed under them (undo).
pub async fn resync(app: &AppHandle, take: &str) {
    let Some(st) = app.try_state::<TrackFxEditState>() else { return };
    if !st.session.lock().ok().is_some_and(|g| g.as_ref().is_some_and(|s| s.take == take)) {
        return;
    }
    let _op = st.ops.lock().await;
    let rs = app.state::<RecorderState>();
    let Ok(Some(ctx)) = track_fx::take_ctx(&rs, take) else {
        drop(st.session.lock().ok().and_then(|mut g| g.take()));
        return;
    };
    // The auditioned track's chain follows the document (slots added /
    // removed / moved / bypassed; the clips changed → a fresh dry sound).
    let audition_changed = super::track_fx_audition::follow_doc(app, &ctx).await;
    let mut reload: Vec<(String, bool)> = Vec::new();
    let mut removed = Vec::new();
    if let Ok(mut g) = st.session.lock() {
        let Some(s) = g.as_mut() else { return };
        s.loaded.retain(|l| {
            let now = ctx.doc.tracks.iter().find(|t| t.id == l.track).and_then(|t| t.fx.iter().find(|x| x.key == l.slot.key));
            if now.is_none() {
                removed.push((l.track.clone(), l.slot.key.clone(), l.open));
            }
            now.is_some()
        });
        for l in &mut s.loaded {
            let Some(now) = ctx.doc.tracks.iter().find(|t| t.id == l.track).and_then(|t| t.fx.iter().find(|x| x.key == l.slot.key)) else { continue };
            let changed_plugin = now.uid != l.slot.uid || now.format != l.slot.format || now.path != l.slot.path;
            if now.state != l.known || changed_plugin {
                l.known = now.state.clone();
                l.slot = now.clone();
                reload.push((l.host_key(), l.open));
            }
        }
    }
    for (track, slot, open) in &removed {
        if *open {
            notify(app, take, track, slot, false);
        }
    }
    let empty = st.session.lock().ok().is_some_and(|g| g.as_ref().is_some_and(|s| s.loaded.is_empty() && s.audition.is_none()));
    if empty {
        drop(st.session.lock().ok().and_then(|mut g| g.take()));
        return;
    }
    if removed.is_empty() && reload.is_empty() && !audition_changed {
        return;
    }
    let skip: Vec<String> = reload.iter().map(|(k, _)| k.clone()).collect();
    if !skip.is_empty() {
        let _ = push_chain(app, &skip).await;
    }
    let _ = push_chain(app, &[]).await;
    for (key, open) in reload {
        if open {
            let _ = call(app, json!({ "cmd": "open_editor", "key": key })).await;
        }
    }
}

/// Stop the edit host of `take` (any take when `None`) WITHOUT saving — the
/// take is being deleted. Dropping waits for the host on its own thread.
pub fn discard(app: &AppHandle, take: Option<&str>) {
    let Some(st) = app.try_state::<TrackFxEditState>() else { return };
    let gone = st.session.lock().ok().and_then(|mut g| if g.as_ref().is_some_and(|s| take.is_none_or(|t| t == s.take)) { g.take() } else { None });
    if let Some(s) = gone {
        std::thread::spawn(move || drop(s));
    }
}

/// Save and close every plugin window (of `take`, or any) and stop the edit
/// host.
pub async fn close(app: &AppHandle, take: Option<&str>) {
    let st = app.state::<TrackFxEditState>();
    let _op = st.ops.lock().await;
    let ours = st.session.lock().ok().is_some_and(|g| g.as_ref().is_some_and(|s| take.is_none_or(|t| t == s.take)));
    if !ours {
        return;
    }
    capture_locked(app).await;
    let gone = st.session.lock().ok().and_then(|mut g| g.take());
    if let Some(s) = gone {
        for l in s.loaded.iter().filter(|l| l.open) {
            notify(app, &s.take, &l.track, &l.slot.key, false);
        }
        // Dropping waits up to 1.5 s for the host to quit — off the runtime.
        let _ = tauri::async_runtime::spawn_blocking(move || drop(s)).await;
    }
}
