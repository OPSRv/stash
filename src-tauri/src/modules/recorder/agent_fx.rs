//! Track insert chains (VST3 / AU) through `record_edit` / `/record edit fx`:
//! list a track's chain and its freeze state, add a plugin by name, remove /
//! move / bypass slots, open a plugin's window and re-render. Kept beside
//! `agent.rs`, which dispatches here. Every chain edit is a timeline op
//! (undoable in the editor, nothing on disk is deleted).

use serde_json::{json, Value};
use tauri::AppHandle;

use super::commands::RecorderState;
use super::fx::commands as fx;
use super::timeline::{Op, Timeline};
use super::timeline_fx::FxPlugin;
use super::timeline_store::{self as store, TimelineView};
use super::track_fx::{self, FxPhase, HostState, TakeFxStatus};

/// `record_edit` actions handled by [`run`].
pub const FX_ACTIONS: &[&str] = &["fx_list", "fx_add", "fx_remove", "fx_move", "fx_bypass", "fx_open", "fx_audition", "fx_freeze"];

fn s(args: &Value, k: &str) -> Option<String> {
    args.get(k)
        .and_then(|v| v.as_str().map(str::to_string).or_else(|| v.as_u64().map(|n| n.to_string())))
        .filter(|v| !v.trim().is_empty())
}

/// Lines describing each chain's freeze state (for `get_timeline`).
pub fn describe_status(st: &TakeFxStatus, doc: &Timeline) -> String {
    if st.tracks.is_empty() {
        return String::new();
    }
    let mut out = String::from("\nTrack FX renders:");
    if st.host != HostState::Ready {
        out.push_str(if st.host == HostState::Missing {
            "\n ⚠️ the plugin host isn't installed — install it from the FX panel"
        } else {
            "\n ⚠️ the installed plugin host is too old to render track FX — update it from the FX panel"
        });
    }
    for t in &st.tracks {
        let name = doc.tracks.iter().find(|x| x.id == t.track_id).map_or(t.track_id.as_str(), |x| x.name.as_str());
        let what = match t.state {
            FxPhase::None => "bypassed — plays dry".to_string(),
            FxPhase::Ready => "ready (plays through the plugins)".to_string(),
            FxPhase::Stale => "out of date — re-renders automatically (previews dry meanwhile)".to_string(),
            FxPhase::Rendering => format!("rendering {:.0}%", t.progress.unwrap_or(0.0) * 100.0),
            FxPhase::Error => format!("failed: {}", t.error.as_deref().unwrap_or("unknown error")),
        };
        out.push_str(&format!("\n • {name} [{}]: {what}", t.track_id));
    }
    out
}

/// One action; returns the headline and the document after an edit.
pub async fn run(app: &AppHandle, st: &RecorderState, id: &str, action: &str, args: &Value) -> Result<(String, Option<TimelineView>), String> {
    let track = || s(args, "track").ok_or_else(|| format!("`{action}` needs `track` (id, 1-based number or name)"));
    let slot = || s(args, "slot").ok_or_else(|| format!("`{action}` needs `slot` (plugin key, 1-based position or name)"));
    let position = args.get("position").and_then(Value::as_u64).map(|p| (p as usize).saturating_sub(1));
    let edit = |op: Op, head: String| async move {
        let v = store::apply(Some(app), st, id, std::slice::from_ref(&op), None).await?;
        Ok::<_, String>((head, Some(v)))
    };
    match action {
        "fx_list" => {
            let v = store::get(st, id).await?;
            let status = track_fx::status(app, id)?;
            let mut text = String::new();
            for t in v.doc.tracks.iter().filter(|t| s(args, "track").is_none_or(|q| super::timeline::find_track(&v.doc, &q).is_some_and(|i| v.doc.tracks[i].id == t.id))) {
                super::timeline_fx::describe_fx(&mut text, t);
                if !t.fx.is_empty() {
                    text = text.replacen("\n   FX chain", &format!("\n{} [{}] FX chain", t.name, t.id), 1);
                }
            }
            if text.is_empty() {
                text = "\nNo plugins on these tracks.".into();
            }
            Ok((format!("Track FX:{text}{}", describe_status(&status, &v.doc)), None))
        }
        "fx_add" => {
            let q = s(args, "plugin").ok_or("`fx_add` needs `plugin` (a name fragment, e.g. \"valhalla room\")")?;
            let track = track()?;
            let mut list = fx::list_plugins(app, false).await?;
            let mut found = fx::find_plugin(&list, &q);
            if found.is_none() {
                list = fx::list_plugins(app, true).await?;
                found = fx::find_plugin(&list, &q);
            }
            let p = found.ok_or_else(|| format!("no installed effect plugin matches \"{q}\""))?;
            let plugin = FxPlugin { format: p.format, path: p.path, uid: p.uid, name: p.name.clone(), vendor: p.vendor };
            let head = format!("Added \"{}\" to \"{track}\" — the track re-renders through it automatically.", p.name);
            edit(Op::AddTrackFx { track, plugin, index: position, key: None }, head).await
        }
        "fx_remove" => {
            let (track, slot) = (track()?, slot()?);
            edit(Op::RemoveTrackFx { track: track.clone(), slot: slot.clone() }, format!("Removed plugin \"{slot}\" from \"{track}\" (undoable in the editor).")).await
        }
        "fx_move" => {
            let (track, slot) = (track()?, slot()?);
            let to = position.ok_or("`fx_move` needs `position` (1 = first in the chain)")?;
            edit(Op::MoveTrackFx { track: track.clone(), slot: slot.clone(), to_index: to }, format!("Moved \"{slot}\" to #{} on \"{track}\".", to + 1)).await
        }
        "fx_bypass" => {
            let track = track()?;
            let on = args.get("on").and_then(Value::as_bool).unwrap_or(true);
            let word = if on { "Bypassed" } else { "Re-enabled" };
            match s(args, "slot") {
                Some(slot) => {
                    edit(Op::SetTrackFx { track: track.clone(), slot: slot.clone(), bypass: Some(on), state: None }, format!("{word} \"{slot}\" on \"{track}\".")).await
                }
                None => edit(Op::BypassTrackFx { track: track.clone(), on }, format!("{word} the whole FX chain of \"{track}\".")).await,
            }
        }
        "fx_open" => {
            let (track, slot) = (track()?, slot()?);
            super::track_fx_edit::open_editor(app, id, &track, &slot).await?;
            Ok((
                format!(
                    "Opened the window of \"{slot}\" on \"{track}\" on the Mac. Changes are saved when the knobs settle and \
                     the track re-renders a second or two later; to hear tweaks live, audition the track (fx_audition)."
                ),
                None,
            ))
        }
        "fx_audition" => {
            if args.get("stop").and_then(Value::as_bool).unwrap_or(false) {
                super::track_fx_audition::stop(app, Some(id)).await;
                return Ok(("Stopped the live audition.".into(), None));
            }
            let track = track()?;
            let from = super::agent::arg_ms(args, "at_ms")?;
            let range = super::agent::arg_ms(args, "from_ms")?.zip(super::agent::arg_ms(args, "to_ms")?);
            let v = super::track_fx_audition::start(app, id, &track, from, range).await?;
            let out = v.get("output").and_then(Value::as_str).unwrap_or("the default output");
            let looped = match range {
                Some((a, b)) => format!("looping {:.2}–{:.2} s", a as f64 / 1000.0, b as f64 / 1000.0),
                None => "looping the whole track".into(),
            };
            Ok((
                format!(
                    "Auditioning \"{track}\" through its plugins live on {out} ({looped}) — tweaks in an open plugin window are heard \
                     at once. Stop with fx_audition stop."
                ),
                None,
            ))
        }
        "fx_freeze" => {
            let force = args.get("force").and_then(Value::as_bool).unwrap_or(false);
            let status = track_fx::freeze(app, id, s(args, "track").as_deref(), true, force).await?;
            let doc = store::get(st, id).await?.doc;
            Ok((format!("Rendering track FX started.{}", describe_status(&status, &doc)), None))
        }
        other => Err(format!("unknown action `{other}`")),
    }
}

/// `/record edit fx …` words (after `fx`) → `record_edit` args in `v`.
/// `fx [list] [track]` · `fx add <track> <plugin…>` · `fx remove <track> <slot>` ·
/// `fx move <track> <slot> <position>` · `fx bypass|enable <track> [slot]` ·
/// `fx open <track> <slot>` · `fx audition <track> [stop]` · `fx render [track]`. Tracks / slots are one
/// word each (an id, a 1-based number or a one-word name).
pub fn parse_words(words: &[&str], v: &mut Value) -> Result<(), String> {
    let verb = words.first().map(|w| w.to_ascii_lowercase()).unwrap_or_else(|| "list".into());
    let arg = |i: usize, what: &str| words.get(i).map(|w| w.to_string()).ok_or_else(|| format!("`fx {verb}` needs {what}"));
    match verb.as_str() {
        "list" | "ls" | "show" => {
            v["action"] = json!("fx_list");
            if let Some(t) = words.get(1) {
                v["track"] = json!(t);
            }
        }
        "add" => {
            v["action"] = json!("fx_add");
            v["track"] = json!(arg(1, "a track and a plugin, e.g. `fx add a1 valhalla room`")?);
            if words.len() < 3 {
                return Err("`fx add` needs a plugin name after the track".into());
            }
            v["plugin"] = json!(words[2..].join(" "));
        }
        "remove" | "delete" | "rm" => {
            v["action"] = json!("fx_remove");
            v["track"] = json!(arg(1, "a track and a slot, e.g. `fx remove a1 2`")?);
            v["slot"] = json!(arg(2, "a slot (key, number or name)")?);
        }
        "move" => {
            v["action"] = json!("fx_move");
            v["track"] = json!(arg(1, "a track, a slot and a position")?);
            v["slot"] = json!(arg(2, "a slot")?);
            let p = words.get(3).and_then(|w| w.parse::<u64>().ok()).ok_or("`fx move` needs a position (1 = first)")?;
            v["position"] = json!(p);
        }
        "bypass" | "enable" | "on" | "off" => {
            v["action"] = json!("fx_bypass");
            v["track"] = json!(arg(1, "a track")?);
            v["on"] = json!(matches!(verb.as_str(), "bypass" | "off"));
            if let Some(sl) = words.get(2) {
                v["slot"] = json!(sl);
            }
        }
        "open" | "window" | "edit" => {
            v["action"] = json!("fx_open");
            v["track"] = json!(arg(1, "a track and a slot")?);
            v["slot"] = json!(arg(2, "a slot")?);
        }
        "audition" | "listen" | "play" => {
            v["action"] = json!("fx_audition");
            match words.get(1).map(|w| w.to_ascii_lowercase()).as_deref() {
                Some("stop") | Some("off") => v["stop"] = json!(true),
                Some(_) => {
                    v["track"] = json!(words[1]);
                    if words.get(2).is_some_and(|w| w.eq_ignore_ascii_case("stop") || w.eq_ignore_ascii_case("off")) {
                        v["stop"] = json!(true);
                    }
                }
                None => return Err("`fx audition` needs a track, e.g. `fx audition a1` (or `fx audition stop`)".into()),
            }
        }
        "render" | "freeze" => {
            v["action"] = json!("fx_freeze");
            if let Some(t) = words.get(1) {
                v["track"] = json!(t);
            }
        }
        o => return Err(format!("unknown `fx` verb `{o}` — list, add, remove, move, bypass, enable, open, audition or render")),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(line: &str) -> Value {
        let words: Vec<&str> = line.split_whitespace().collect();
        let mut v = json!({});
        parse_words(&words, &mut v).unwrap();
        v
    }

    #[test]
    fn slash_words() {
        assert_eq!(parse(""), json!({"action":"fx_list"}));
        assert_eq!(parse("list a1"), json!({"action":"fx_list","track":"a1"}));
        assert_eq!(parse("add a1 Valhalla Room"), json!({"action":"fx_add","track":"a1","plugin":"Valhalla Room"}));
        assert_eq!(parse("remove Guitar 2"), json!({"action":"fx_remove","track":"Guitar","slot":"2"}));
        assert_eq!(parse("move a1 fx2 1"), json!({"action":"fx_move","track":"a1","slot":"fx2","position":1}));
        assert_eq!(parse("bypass a1"), json!({"action":"fx_bypass","track":"a1","on":true}));
        assert_eq!(parse("enable a1 delay"), json!({"action":"fx_bypass","track":"a1","on":false,"slot":"delay"}));
        assert_eq!(parse("open a1 1"), json!({"action":"fx_open","track":"a1","slot":"1"}));
        assert_eq!(parse("render"), json!({"action":"fx_freeze"}));
        assert_eq!(parse("audition a1"), json!({"action":"fx_audition","track":"a1"}));
        assert_eq!(parse("audition Guitar stop"), json!({"action":"fx_audition","track":"Guitar","stop":true}));
        assert_eq!(parse("audition stop"), json!({"action":"fx_audition","stop":true}));
        assert!(parse_words(&["audition"], &mut json!({})).is_err());
        let mut v = json!({});
        assert!(parse_words(&["add", "a1"], &mut v).is_err());
        assert!(parse_words(&["move", "a1", "2"], &mut v).is_err());
        assert!(parse_words(&["zap"], &mut v).is_err());
    }
}
