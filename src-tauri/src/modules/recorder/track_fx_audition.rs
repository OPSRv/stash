//! Live audition of a take-editor track through its plugins: the track's
//! DRY sound (the freeze's cached `dry-<track>-<key>.wav`, rendered now when
//! missing) plays through the track's chain in the plugin-window host
//! (`track_fx_edit.rs`) to the default output, looping the editor's in / out
//! range, so a tweak in a plugin window is heard at once (the timeline still
//! re-renders the track once the knob settles).
//!
//! The host holds the auditioned track's whole chain in order with its own
//! bypasses; slots of other tracks whose windows are open stay loaded but
//! bypassed. Document changes follow ([`follow_doc`], from the session's
//! resync): slots added / removed / moved / bypassed re-send the chain;
//! edited clips render a fresh dry sound and restart where it was. Stopping
//! (or closing the editor, deleting the take, quitting) stops the sound.

use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};

use super::commands::RecorderState;
use super::render::{self, RenderJob};
use super::timeline::{find_track, Track, TrackKind};
use super::track_fx::{self, TakeCtx, TrackFxState};
use super::track_fx_edit::{self as edit, Loaded, Session, TrackFxEditState};

/// Payload `{recording_id, track, pos_ms, playing, peak}` (~10 Hz while
/// playing; `playing: false` once when it stops).
pub const EVENT: &str = "recorder:trackfx:audition";

const OUTDATED: &str = "the installed plugin host is too old for live audition — update it from the FX panel";

/// The running audition of a session.
pub(super) struct Audition {
    pub track: String,
    /// The track's slot keys in chain order.
    order: Vec<String>,
    chain_bypass: bool,
    dry: PathBuf,
    loop_ms: Option<(i64, i64)>,
}

impl Audition {
    /// Whether the host bypasses `l`: other tracks' slots (open windows)
    /// never touch the auditioned sound; this track's follow their own and
    /// the chain's bypass.
    pub(super) fn bypasses(&self, l: &Loaded) -> bool {
        l.track != self.track || self.chain_bypass || l.slot.bypass
    }

    /// Host chain order: this track's slots first, in chain order.
    pub(super) fn rank(&self, l: &Loaded) -> (u8, usize) {
        if l.track == self.track {
            (0, self.order.iter().position(|k| *k == l.slot.key).unwrap_or(usize::MAX))
        } else {
            (1, 0)
        }
    }

    /// Take the chain of `t` (order, bypass); load its slots missing from
    /// `loaded`, refresh the bypass of those present. Whether anything the
    /// host sees changed.
    fn adopt(&mut self, t: &Track, loaded: &mut Vec<Loaded>) -> bool {
        let order: Vec<String> = t.fx.iter().map(|s| s.key.clone()).collect();
        let mut changed = order != self.order || t.fx_bypass != self.chain_bypass;
        self.order = order;
        self.chain_bypass = t.fx_bypass;
        for s in &t.fx {
            match loaded.iter_mut().find(|l| l.track == t.id && l.slot.key == s.key) {
                Some(l) if l.slot.bypass != s.bypass => {
                    l.slot.bypass = s.bypass;
                    changed = true;
                }
                Some(_) => {}
                None => {
                    loaded.push(Loaded { track: t.id.clone(), slot: s.clone(), known: s.state.clone(), open: false });
                    changed = true;
                }
            }
        }
        changed
    }
}

/// The track's dry sound as a WAV: the freeze's cached copy, else rendered
/// now (ffmpeg, a second or two) and cached.
async fn ensure_dry(app: &AppHandle, ctx: &TakeCtx, t: &Track) -> Result<PathBuf, String> {
    let audio_dir = app.state::<RecorderState>().audio_dir.clone();
    let key = track_fx::track_dry_key(ctx, t);
    let path = dry_cache_path(&audio_dir, &ctx.id, &t.id, &key);
    if path.is_file() {
        return Ok(path);
    }
    let plan = render::track_dry_plan(&ctx.doc, &t.id, &ctx.sources, ctx.take_len_ms)?;
    if let Some(p) = plan.inputs.iter().find(|p| !p.path.exists()) {
        return Err(format!("\"{}\": source file {} is missing — delete its clips", t.name, p.path.display()));
    }
    let ffmpeg = super::fx::mux::ffmpeg_dir("audition track FX")?.join("ffmpeg");
    let (out, track_id) = (path.clone(), t.id.clone());
    tauri::async_runtime::spawn_blocking(move || {
        std::fs::create_dir_all(out.parent().ok_or("bad cache path")?).map_err(|e| e.to_string())?;
        // `.part` leftovers are swept at start-up.
        let part = PathBuf::from(format!("{}.part", out.display()));
        let res = render::run_with_progress(&ffmpeg, &render::dry_args(&plan, &part), plan.length_ms, &RenderJob::default(), |_| {})
            .and_then(|_| std::fs::rename(&part, &out).map_err(|e| e.to_string()));
        if res.is_err() {
            let _ = std::fs::remove_file(&part);
        }
        res?;
        prune_dry(&out, &track_id);
        Ok::<_, String>(())
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok(path)
}

/// Where a track's dry render is cached: `dry-<track>-<dry key>.wav` beside
/// its wet files (the wet files' `<track>-` prefix never matches it).
pub fn dry_cache_path(audio_dir: &Path, take: &str, track_id: &str, dry: &str) -> PathBuf {
    track_fx::cache_dir(audio_dir, take).join(format!("dry-{}-{dry}.wav", track_fx::safe_id(track_id)))
}

/// Keep `keep` as the track's only cached dry render.
pub fn prune_dry(keep: &Path, track_id: &str) {
    let Some(dir) = keep.parent() else { return };
    let prefix = format!("dry-{}-", track_fx::safe_id(track_id));
    for p in std::fs::read_dir(dir).into_iter().flatten().flatten().map(|e| e.path()) {
        let n = p.file_name().and_then(|n| n.to_str()).unwrap_or_default().to_string();
        if p != keep && n.starts_with(&prefix) && n.ends_with(".wav") {
            let _ = std::fs::remove_file(&p);
        }
    }
}

fn emit(app: &AppHandle, take: &str, track: &str, pos_ms: f64, playing: bool, peak: f32) {
    let _ = app.emit(EVENT, json!({ "recording_id": take, "track": track, "pos_ms": pos_ms, "playing": playing, "peak": peak }));
}

/// The audition of `take` / `track` stopped (or its host went away).
pub fn notify_stopped(app: &AppHandle, take: &str, track: &str) {
    let pos = app.try_state::<TrackFxEditState>().map_or(0.0, |s| f64::from_bits(s.audition_pos.load(Ordering::Relaxed)));
    emit(app, take, track, pos, false, 0.0);
}

/// Host events of the edit session (`audition`, `meter`).
pub fn on_event(app: &AppHandle, name: &str, msg: &Value) {
    let st = app.state::<TrackFxEditState>();
    if name == "meter" {
        let out = msg.get("out").and_then(Value::as_array);
        let peak = out.into_iter().flatten().filter_map(Value::as_f64).fold(0.0f64, f64::max) as f32;
        st.audition_peak.store(peak.to_bits(), Ordering::Relaxed);
        return;
    }
    // `playing: false` comes from a stop or a replaced audition — both
    // report on their own.
    if msg.get("playing").and_then(Value::as_bool) != Some(true) {
        return;
    }
    let pos = msg.get("pos_ms").and_then(Value::as_f64).unwrap_or(0.0);
    st.audition_pos.store(pos.to_bits(), Ordering::Relaxed);
    let who = st.session.lock().ok().and_then(|g| g.as_ref().and_then(|s| s.audition.as_ref().map(|a| (s.take.clone(), a.track.clone()))));
    if let Some((take, track)) = who {
        emit(app, &take, &track, pos, true, f32::from_bits(st.audition_peak.load(Ordering::Relaxed)));
    }
}

/// Ask the host to play `dry` from `from_ms` (looping `loop_ms`).
async fn play(app: &AppHandle, dry: &std::path::Path, from_ms: Option<f64>, loop_ms: Option<(i64, i64)>) -> Result<Value, String> {
    let mut cmd = json!({ "cmd": "audition_start", "path": dry.to_string_lossy() });
    if let Some(t) = from_ms {
        cmd["start_ms"] = json!(t.max(0.0));
    }
    if let Some((a, b)) = loop_ms {
        cmd["loop_from_ms"] = json!(a);
        cmd["loop_to_ms"] = json!(b);
    }
    edit::call(app, cmd).await.map_err(|e| if e.contains("bad request") { OUTDATED.to_string() } else { e })
}

/// Start auditioning `track` of `take` from `from_ms`, looping
/// `[loop_from_ms, loop_to_ms)` (else the whole track). Replaces a running
/// audition.
pub async fn start(app: &AppHandle, take: &str, track: &str, from_ms: Option<i64>, loop_ms: Option<(i64, i64)>) -> Result<Value, String> {
    if super::fx::host::resolve_bin(&app.state::<super::fx::FxState>().dir).is_none() {
        return Err("the plugin host isn't installed yet — install it from the FX panel".into());
    }
    let ok = {
        let app = app.clone();
        tauri::async_runtime::spawn_blocking(move || app.state::<TrackFxState>().can_audition()).await.unwrap_or(false)
    };
    if !ok {
        return Err(OUTDATED.into());
    }
    let st = app.state::<TrackFxEditState>();
    let _op = st.ops.lock().await;
    let rs = app.state::<RecorderState>();
    let ctx = track_fx::take_ctx(&rs, take)?.ok_or("this take has no plugins")?;
    let ti = find_track(&ctx.doc, track).ok_or_else(|| format!("no track matching \"{track}\""))?;
    let t = ctx.doc.tracks[ti].clone();
    if t.kind != TrackKind::Audio {
        return Err(format!("\"{}\" is a picture track — only sound tracks have plugins", t.name));
    }
    if t.fx.is_empty() {
        return Err(format!("\"{}\" has no plugins to audition — add one first", t.name));
    }
    let loop_ms = loop_ms.filter(|(a, b)| b > a);
    let dry = ensure_dry(app, &ctx, &t).await?;
    edit::ensure_session(app, take).await?;
    {
        let mut g = st.session.lock().map_err(|e| e.to_string())?;
        let s = g.as_mut().ok_or("the plugin window host is not running")?;
        if s.audition.as_ref().is_some_and(|a| a.track != t.id) {
            // Another track was playing: its window-less slots go.
            let old = s.audition.take().map(|a| a.track).unwrap_or_default();
            s.loaded.retain(|l| l.track != old || l.open);
        }
        let mut a = s.audition.take().unwrap_or(Audition { track: t.id.clone(), order: Vec::new(), chain_bypass: false, dry: dry.clone(), loop_ms });
        a.adopt(&t, &mut s.loaded);
        a.dry = dry.clone();
        a.loop_ms = loop_ms;
        s.audition = Some(a);
    }
    let errors = edit::push_chain(app, &[]).await?;
    let prefix = format!("{}|", t.id);
    if let Some((key, e)) = errors.iter().find(|(k, _)| k.starts_with(&prefix)) {
        let name = t.fx.iter().find(|s| format!("{prefix}{}", s.key) == *key).map_or(key.as_str(), |s| s.name.as_str()).to_string();
        stop_locked(app, Some(take), false).await;
        return Err(format!("plugin \"{name}\" on \"{}\" could not load: {e} — install it, or bypass / remove it", t.name));
    }
    match play(app, &dry, from_ms.map(|v| v as f64), loop_ms).await {
        Ok(v) => {
            let pos = v.get("pos_ms").and_then(Value::as_f64).unwrap_or(0.0);
            st.audition_pos.store(pos.to_bits(), Ordering::Relaxed);
            emit(app, take, &t.id, pos, true, 0.0);
            Ok(v)
        }
        Err(e) => {
            stop_locked(app, Some(take), false).await;
            Err(e)
        }
    }
}

/// Stop the audition of `take` (any when `None`).
pub async fn stop(app: &AppHandle, take: Option<&str>) {
    let st = app.state::<TrackFxEditState>();
    let _op = st.ops.lock().await;
    stop_locked(app, take, true).await;
}

/// [`stop`] with the session's op lock held. `tell_host`: the host may still
/// be playing.
async fn stop_locked(app: &AppHandle, take: Option<&str>, tell_host: bool) {
    let st = app.state::<TrackFxEditState>();
    let gone = st.session.lock().ok().and_then(|mut g| {
        let s = g.as_mut()?;
        if take.is_some_and(|t| t != s.take) {
            return None;
        }
        s.audition.take().map(|a| (s.take.clone(), a.track))
    });
    let Some((take, track)) = gone else { return };
    if tell_host {
        let _ = edit::call(app, json!({ "cmd": "audition_stop" })).await;
    }
    // Save what an open window changed, then drop the window-less slots.
    edit::capture_locked(app).await;
    let empty = st.session.lock().ok().is_some_and(|mut g| {
        g.as_mut().is_some_and(|s| {
            s.loaded.retain(|l| l.track != track || l.open);
            s.loaded.is_empty()
        })
    });
    if empty {
        let s = st.session.lock().ok().and_then(|mut g| g.take());
        if let Some(s) = s {
            let _ = tauri::async_runtime::spawn_blocking(move || drop::<Session>(s)).await;
        }
    } else {
        let _ = edit::push_chain(app, &[]).await;
    }
    notify_stopped(app, &take, &track);
}

/// The document of the session's take changed (op lock held): keep the
/// auditioned chain in step, restart on a new dry sound, stop when the
/// track or its plugins are gone. Whether the host's chain must be re-sent.
pub async fn follow_doc(app: &AppHandle, ctx: &TakeCtx) -> bool {
    let st = app.state::<TrackFxEditState>();
    let Some(track) = st.session.lock().ok().and_then(|g| g.as_ref().and_then(|s| s.audition.as_ref().map(|a| a.track.clone()))) else {
        return false;
    };
    let Some(t) = ctx.doc.tracks.iter().find(|t| t.id == track && !t.fx.is_empty()).cloned() else {
        stop_locked(app, Some(&ctx.id), true).await;
        return true;
    };
    let changed = st
        .session
        .lock()
        .ok()
        .and_then(|mut g| {
            let s = g.as_mut()?;
            let mut a = s.audition.take()?;
            let c = a.adopt(&t, &mut s.loaded);
            s.audition = Some(a);
            Some(c)
        })
        .unwrap_or(false);
    // Edited clips: a new dry sound, played on from where it was.
    let audio_dir = app.state::<RecorderState>().audio_dir.clone();
    let want = dry_cache_path(&audio_dir, &ctx.id, &t.id, &track_fx::track_dry_key(ctx, &t));
    let current = st.session.lock().ok().and_then(|g| g.as_ref().and_then(|s| s.audition.as_ref().map(|a| (a.dry.clone(), a.loop_ms))));
    if let Some((_, loop_ms)) = current.filter(|(d, _)| *d != want) {
        match ensure_dry(app, ctx, &t).await {
            Ok(path) => {
                if let Ok(mut g) = st.session.lock() {
                    if let Some(a) = g.as_mut().and_then(|s| s.audition.as_mut()) {
                        a.dry = path.clone();
                    }
                }
                let pos = f64::from_bits(st.audition_pos.load(Ordering::Relaxed));
                if play(app, &path, Some(pos), loop_ms).await.is_err() {
                    stop_locked(app, Some(&ctx.id), true).await;
                }
            }
            Err(e) => {
                tracing::debug!("audition: re-rendering the dry sound failed: {e}");
                stop_locked(app, Some(&ctx.id), true).await;
            }
        }
    }
    changed
}

// -------------------- Tauri commands --------------------

/// Play `track` through its plugins live (see the module docs).
#[tauri::command]
pub async fn recorder_track_fx_audition_start(
    app: AppHandle,
    take_id: String,
    track: String,
    from_ms: Option<i64>,
    loop_from_ms: Option<i64>,
    loop_to_ms: Option<i64>,
) -> Result<Value, String> {
    start(&app, &take_id, &track, from_ms, loop_from_ms.zip(loop_to_ms)).await
}

#[tauri::command]
pub async fn recorder_track_fx_audition_stop(app: AppHandle, take_id: String) -> Result<(), String> {
    stop(&app, Some(&take_id)).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::modules::recorder::timeline::{apply, default_for, Op, TakeSpec};
    use crate::modules::recorder::timeline_fx::FxPlugin;

    fn plugin(name: &str) -> FxPlugin {
        FxPlugin { format: "au".into(), path: String::new(), uid: format!("61756678-{name}-6170706C"), name: name.into(), vendor: "Apple".into() }
    }

    #[test]
    fn audition_chain_order_bypass_and_follow() {
        let base = default_for(&TakeSpec { has_video: false, duration_ms: 1_000, ..Default::default() });
        let add = |p: &str| Op::AddTrackFx { track: "a1".into(), plugin: plugin(p), index: None, key: None };
        let d = apply(&base, &[add("one"), add("two")]).unwrap();
        let a1 = d.tracks.iter().find(|t| t.id == "a1").unwrap().clone();
        // An open window of another track is loaded already.
        let other = Loaded { track: "ref".into(), slot: a1.fx[0].clone(), known: None, open: true };
        let mut loaded = vec![other];
        let mut a = Audition { track: "a1".into(), order: Vec::new(), chain_bypass: false, dry: PathBuf::new(), loop_ms: None };
        assert!(a.adopt(&a1, &mut loaded), "first adoption loads the chain");
        assert_eq!(loaded.len(), 3);
        assert!(!loaded[1].open && !loaded[2].open);
        // Other tracks' slots are bypassed and sort after this chain.
        assert!(a.bypasses(&loaded[0]) && !a.bypasses(&loaded[1]));
        let mut order: Vec<&Loaded> = loaded.iter().collect();
        order.sort_by_key(|l| a.rank(l));
        assert_eq!(order.iter().map(|l| (l.track.as_str(), l.slot.name.as_str())).collect::<Vec<_>>(), [("a1", "one"), ("a1", "two"), ("ref", "one")]);
        assert!(!a.adopt(&a1, &mut loaded), "nothing changed");
        // Bypass one slot, move it first, then bypass the chain.
        let k2 = a1.fx[1].key.clone();
        let d = apply(&d, &[Op::SetTrackFx { track: "a1".into(), slot: k2.clone(), bypass: Some(true), state: None }, Op::MoveTrackFx { track: "a1".into(), slot: k2.clone(), to_index: 0 }]).unwrap();
        let t = d.tracks.iter().find(|t| t.id == "a1").unwrap();
        assert!(a.adopt(t, &mut loaded));
        assert_eq!(a.order[0], k2);
        assert!(loaded.iter().any(|l| l.slot.key == k2 && l.track == "a1" && a.bypasses(l)));
        let d = apply(&d, &[Op::BypassTrackFx { track: "a1".into(), on: true }]).unwrap();
        assert!(a.adopt(d.tracks.iter().find(|t| t.id == "a1").unwrap(), &mut loaded));
        assert!(loaded.iter().filter(|l| l.track == "a1").all(|l| a.bypasses(l)), "a bypassed chain plays dry");
    }
}
