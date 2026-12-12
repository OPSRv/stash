//! Insert chains on the take editor's audio tracks (VST3 / AU plugins run by
//! the `stash-fxhost` sidecar). Pure model + ops over [`Timeline`], called
//! from `timeline::apply_in` / `timeline::normalize`; the freeze pipeline
//! that bounces a chain to a file lives in `track_fx.rs`.
//!
//! Policies:
//! * **Audio tracks only**, at most [`MAX_FX_SLOTS`] slots each; a picture
//!   track's chain is dropped by `normalize`.
//! * **Order** is processing order (slot 0 first). Slot keys are stable and
//!   unique within a track, so a reorder never loses an instance or a
//!   plugin window.
//! * **State** is never inline: a slot keeps the SHA-256 (hex) of its plugin
//!   state blob, stored content-addressed beside the recorder's files
//!   (`<recorder dir>/fxstate/<hash>.bin`, see `track_fx.rs`). Plugin states
//!   can be megabytes; the document — and with it every undo snapshot —
//!   stays small, and undo restores a state by pointing back at its blob.
//! * **Post-FX mixer**: the chain sits between the assembled clips and the
//!   track fader / pan / mute / solo, like a DAW insert.

use serde::{Deserialize, Serialize};

use super::timeline::{find_track, Timeline, Track, TrackKind};

/// Most plugins one track's chain holds.
pub const MAX_FX_SLOTS: usize = 8;
const NAME_MAX: usize = 120;

/// One plugin in a track's insert chain.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TrackFxSlot {
    /// Stable id, unique within the track.
    pub key: String,
    /// `vst3` | `au`.
    pub format: String,
    /// VST3 bundle path (unused by AU).
    #[serde(default)]
    pub path: String,
    /// VST3 class id / AU `TYPE-SUBTYPE-MANUF`.
    pub uid: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub vendor: String,
    #[serde(default)]
    pub bypass: bool,
    /// SHA-256 (64 lowercase hex) of the plugin state blob; `None` = the
    /// plugin's defaults.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
}

/// A scanned plugin to add (`recorder_fx_plugins` entry).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FxPlugin {
    pub format: String,
    #[serde(default)]
    pub path: String,
    pub uid: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub vendor: String,
}

/// Whether `s` is a state reference (`sha256` hex).
pub fn is_state_hash(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn valid_key(k: &str) -> bool {
    !k.is_empty() && k.len() <= 64 && k.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn one_line(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(NAME_MAX).collect()
}

/// `normalize` for a track's chain: none on a picture track, known formats
/// only, unique valid keys, at most [`MAX_FX_SLOTS`], state references well
/// formed (anything else is dropped → the plugin's defaults).
pub fn normalize_fx(t: &mut Track) {
    if t.kind != TrackKind::Audio {
        t.fx.clear();
        t.fx_bypass = false;
        return;
    }
    let mut seen = std::collections::HashSet::new();
    t.fx.retain(|s| matches!(s.format.as_str(), "vst3" | "au") && !s.uid.trim().is_empty() && valid_key(&s.key) && seen.insert(s.key.clone()));
    t.fx.truncate(MAX_FX_SLOTS);
    for s in &mut t.fx {
        s.name = one_line(&s.name);
        s.vendor = one_line(&s.vendor);
        if s.state.as_deref().is_some_and(|h| !is_state_hash(h)) {
            s.state = None;
        }
    }
    if t.fx.is_empty() {
        t.fx_bypass = false;
    }
}

/// The slots that process sound: none when the chain is bypassed, else the
/// slots not bypassed, in order. Empty = the track plays dry.
pub fn active_slots(t: &Track) -> Vec<&TrackFxSlot> {
    if t.kind != TrackKind::Audio || t.fx_bypass {
        return Vec::new();
    }
    t.fx.iter().filter(|s| !s.bypass).collect()
}

/// Index of the slot `query` names in `t`: its key, then its 1-based
/// position, then its name (exact, then a fragment; case ignored).
pub fn find_slot(t: &Track, query: &str) -> Option<usize> {
    let q = query.trim();
    if q.is_empty() {
        return None;
    }
    if let Some(i) = t.fx.iter().position(|s| s.key == q) {
        return Some(i);
    }
    if let Ok(n) = q.parse::<usize>() {
        return (1..=t.fx.len()).contains(&n).then(|| n - 1);
    }
    let lower = q.to_lowercase();
    t.fx.iter()
        .position(|s| s.name.to_lowercase() == lower)
        .or_else(|| t.fx.iter().position(|s| s.name.to_lowercase().contains(&lower)))
}

fn audio_track<'a>(doc: &'a mut Timeline, track: &str) -> Result<&'a mut Track, String> {
    let i = find_track(doc, track).ok_or_else(|| format!("no track matching \"{track}\""))?;
    let t = &mut doc.tracks[i];
    if t.kind != TrackKind::Audio {
        return Err(format!("\"{}\" is a video track — plugins go on sound tracks", t.name));
    }
    Ok(t)
}

fn slot_of(t: &Track, slot: &str) -> Result<usize, String> {
    find_slot(t, slot).ok_or_else(|| format!("no plugin matching \"{slot}\" on \"{}\"", t.name))
}

/// First `fx<n>` key not used on `t`.
fn fresh_key(t: &Track) -> String {
    (1..).map(|n| format!("fx{n}")).find(|k| !t.fx.iter().any(|s| &s.key == k)).unwrap_or_default()
}

/// [`super::timeline::Op::AddTrackFx`]: insert at `index` (default: the end
/// of the chain). `key` (from the UI, so its optimistic copy matches) is
/// used when valid and free. Returns the slot's key.
pub fn add_fx(doc: &mut Timeline, track: &str, plugin: &FxPlugin, index: Option<usize>, key: Option<&str>) -> Result<String, String> {
    let t = audio_track(doc, track)?;
    if t.fx.len() >= MAX_FX_SLOTS {
        return Err(format!("\"{}\" already has {MAX_FX_SLOTS} plugins — remove one first", t.name));
    }
    if !matches!(plugin.format.as_str(), "vst3" | "au") || plugin.uid.trim().is_empty() {
        return Err(format!("\"{}\" is not a VST3 or AU plugin", plugin.name));
    }
    let key = key.filter(|k| valid_key(k) && !t.fx.iter().any(|s| s.key == *k)).map(str::to_string).unwrap_or_else(|| fresh_key(t));
    let slot = TrackFxSlot {
        key: key.clone(),
        format: plugin.format.clone(),
        path: plugin.path.clone(),
        uid: plugin.uid.clone(),
        name: if plugin.name.trim().is_empty() { "Plugin".into() } else { plugin.name.clone() },
        vendor: plugin.vendor.clone(),
        bypass: false,
        state: None,
    };
    let at = index.unwrap_or(t.fx.len()).min(t.fx.len());
    t.fx.insert(at, slot);
    Ok(key)
}

pub fn remove_fx(doc: &mut Timeline, track: &str, slot: &str) -> Result<(), String> {
    let t = audio_track(doc, track)?;
    let i = slot_of(t, slot)?;
    t.fx.remove(i);
    Ok(())
}

pub fn move_fx(doc: &mut Timeline, track: &str, slot: &str, to_index: usize) -> Result<(), String> {
    let t = audio_track(doc, track)?;
    let i = slot_of(t, slot)?;
    let s = t.fx.remove(i);
    let at = to_index.min(t.fx.len());
    t.fx.insert(at, s);
    Ok(())
}

pub fn set_fx(doc: &mut Timeline, track: &str, slot: &str, bypass: Option<bool>, state: Option<&str>) -> Result<(), String> {
    if bypass.is_none() && state.is_none() {
        return Err("set_track_fx needs bypass and/or state".into());
    }
    if state.is_some_and(|s| !is_state_hash(s)) {
        return Err("a plugin state is referenced by its SHA-256 (64 hex digits)".into());
    }
    let t = audio_track(doc, track)?;
    let i = slot_of(t, slot)?;
    let s = &mut t.fx[i];
    if let Some(b) = bypass {
        s.bypass = b;
    }
    if let Some(h) = state {
        s.state = Some(h.to_string());
    }
    Ok(())
}

pub fn bypass_chain(doc: &mut Timeline, track: &str, on: bool) -> Result<(), String> {
    let t = audio_track(doc, track)?;
    if t.fx.is_empty() && on {
        return Err(format!("\"{}\" has no plugins", t.name));
    }
    t.fx_bypass = on;
    Ok(())
}

/// One line per slot for the assistant (`describe`).
pub fn describe_fx(out: &mut String, t: &Track) {
    if t.fx.is_empty() {
        return;
    }
    out.push_str(&format!("\n   FX chain{}:", if t.fx_bypass { " (bypassed)" } else { "" }));
    for (i, s) in t.fx.iter().enumerate() {
        let vendor = if s.vendor.is_empty() { String::new() } else { format!(" — {}", s.vendor) };
        out.push_str(&format!(
            "\n     {}. {}{vendor} [{}, {}]{}",
            i + 1,
            s.name,
            s.key,
            s.format.to_uppercase(),
            if s.bypass { " (bypassed)" } else { "" }
        ));
    }
}

#[cfg(test)]
mod tests {
    use super::super::timeline::{apply, default_for, normalize, Op, TakeSpec};
    use super::*;

    fn doc() -> Timeline {
        default_for(&TakeSpec { has_video: true, duration_ms: 5_000, ..Default::default() })
    }

    fn plugin(name: &str) -> FxPlugin {
        FxPlugin { format: "au".into(), path: String::new(), uid: format!("{name}-uid"), name: name.into(), vendor: "Apple".into() }
    }

    fn add(name: &str) -> Op {
        Op::AddTrackFx { track: "a1".into(), plugin: plugin(name), index: None, key: None }
    }

    fn a1(d: &Timeline) -> &Track {
        d.tracks.iter().find(|t| t.id == "a1").unwrap()
    }

    #[test]
    fn add_move_bypass_remove() {
        let d = apply(&doc(), &[add("AUDelay"), add("AUReverb"), add("AUPeakLimiter")]).unwrap();
        let keys: Vec<_> = a1(&d).fx.iter().map(|s| s.key.as_str()).collect();
        assert_eq!(keys, ["fx1", "fx2", "fx3"]);
        // Move by name fragment, address by 1-based index.
        let d = apply(&d, &[Op::MoveTrackFx { track: "Audio".into(), slot: "limiter".into(), to_index: 0 }]).unwrap();
        assert_eq!(a1(&d).fx[0].name, "AUPeakLimiter");
        let d = apply(&d, &[Op::SetTrackFx { track: "a1".into(), slot: "2".into(), bypass: Some(true), state: None }]).unwrap();
        assert!(a1(&d).fx[1].bypass);
        assert_eq!(active_slots(a1(&d)).len(), 2);
        let d = apply(&d, &[Op::BypassTrackFx { track: "a1".into(), on: true }]).unwrap();
        assert!(active_slots(a1(&d)).is_empty(), "a bypassed chain plays dry");
        let d = apply(&d, &[Op::RemoveTrackFx { track: "a1".into(), slot: "fx2".into() }]).unwrap();
        assert_eq!(a1(&d).fx.len(), 2);
        // A freed key is reused only when nothing holds it.
        let d = apply(&d, &[add("AUFilter")]).unwrap();
        assert_eq!(a1(&d).fx[2].key, "fx2");
    }

    #[test]
    fn client_keys_state_refs_and_limits() {
        let d = apply(&doc(), &[Op::AddTrackFx { track: "a1".into(), plugin: plugin("A"), index: Some(0), key: Some("fx-ui-1".into()) }]).unwrap();
        assert_eq!(a1(&d).fx[0].key, "fx-ui-1");
        // A taken / malformed key falls back to a fresh one.
        let d = apply(&d, &[Op::AddTrackFx { track: "a1".into(), plugin: plugin("B"), index: None, key: Some("fx-ui-1".into()) }]).unwrap();
        assert_eq!(a1(&d).fx[1].key, "fx1");
        let h = "ab".repeat(32);
        let d = apply(&d, &[Op::SetTrackFx { track: "a1".into(), slot: "fx-ui-1".into(), bypass: None, state: Some(h.clone()) }]).unwrap();
        assert_eq!(a1(&d).fx[0].state.as_deref(), Some(h.as_str()));
        assert!(apply(&d, &[Op::SetTrackFx { track: "a1".into(), slot: "1".into(), bypass: None, state: Some("base64==".into()) }]).is_err());
        assert!(apply(&d, &[Op::AddTrackFx { track: "v1".into(), plugin: plugin("C"), index: None, key: None }]).is_err(), "no FX on pictures");
        let mut full = d.clone();
        for n in 0..10 {
            if let Ok(next) = apply(&full, &[add(&format!("P{n}"))]) {
                full = next;
            }
        }
        assert_eq!(a1(&full).fx.len(), MAX_FX_SLOTS);
        assert!(apply(&full, &[add("Q")]).is_err());
    }

    #[test]
    fn normalize_strips_bad_chains() {
        let mut d = doc();
        let slot = TrackFxSlot {
            key: "k".into(),
            format: "au".into(),
            path: String::new(),
            uid: "u".into(),
            name: "N".into(),
            vendor: String::new(),
            bypass: false,
            state: Some("not-a-hash".into()),
        };
        d.tracks[0].fx.push(slot.clone()); // v1: a picture
        d.tracks[1].fx = vec![slot.clone(), slot.clone(), TrackFxSlot { format: "clap".into(), key: "z".into(), ..slot }];
        d.tracks[1].fx_bypass = true;
        let d = normalize(d);
        assert!(d.tracks[0].fx.is_empty());
        assert_eq!(d.tracks[1].fx.len(), 1, "duplicate key + unknown format dropped");
        assert_eq!(d.tracks[1].fx[0].state, None, "a malformed state ref means defaults");
        // An untouched document serialises exactly as before (no fx fields).
        let json = serde_json::to_string(&doc()).unwrap();
        assert!(!json.contains("\"fx"), "{json}");
    }
}
