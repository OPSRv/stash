//! The take editor's clip-level, track and media actions of `record_edit`
//! / `/record edit` (Phases 3–4): clip level + fades, adding / removing /
//! reordering tracks, placing a source, duplicating clips and importing /
//! removing media. Kept beside `agent.rs`, which dispatches here.

use serde_json::{json, Value};

use super::timeline::{Op, SourceKind, SourceRef, TrackKind};
use super::timeline_tracks::{DEFAULT_AUDIO_FADE_MS, DEFAULT_VIDEO_FADE_MS};

/// Actions handled by [`op_for`].
pub const OP_ACTIONS: &[&str] = &["slip_clip", "set_clip", "default_fades", "add_track", "remove_track", "move_track", "place_track", "insert_clip", "duplicate_clips"];

/// A `*_ms` argument (ms, or a clock string) via `parse`.
type Ms<'a> = &'a dyn Fn(&Value, &str) -> Result<Option<i64>, String>;

fn s(args: &Value, k: &str) -> Option<String> {
    args.get(k)
        .and_then(|v| v.as_str().map(str::to_string).or_else(|| v.as_u64().map(|n| n.to_string())))
        .filter(|v| !v.trim().is_empty())
}

/// A signed `*_ms` argument: a leading `+` / `-` applies to the whole time
/// (`"-0:01.5"` = −1.5 s).
fn signed_ms(args: &Value, k: &str, ms: Ms<'_>) -> Result<Option<i64>, String> {
    if let Some(Value::String(t)) = args.get(k) {
        let t = t.trim();
        for (sign, f) in [('-', -1), ('+', 1)] {
            if let Some(rest) = t.strip_prefix(sign) {
                return ms(&json!({ k: rest }), k).map(|o| o.map(|v| v * f));
            }
        }
    }
    ms(args, k)
}

fn kind_of(args: &Value) -> Result<TrackKind, String> {
    match args.get("kind").and_then(Value::as_str) {
        Some("video") => Ok(TrackKind::Video),
        Some("audio") => Ok(TrackKind::Audio),
        _ => Err("`kind` must be \"audio\" or \"video\"".into()),
    }
}

/// A source argument: `take`, `reference`, `backing:<lane id>`,
/// `media:<id>` (an object `{kind,id}` works too).
fn source_of(args: &Value) -> Result<SourceRef, String> {
    let v = args.get("source").ok_or("`insert_clip` needs `source`")?;
    if let Ok(r) = serde_json::from_value::<SourceRef>(v.clone()) {
        return Ok(r);
    }
    let t = v.as_str().ok_or("`source` must be a string like \"media:<id>\"")?.trim();
    let (kind, id) = t.split_once(':').map(|(k, i)| (k, Some(i.trim()))).unwrap_or((t, None));
    Ok(match (kind.to_ascii_lowercase().as_str(), id) {
        ("take", _) => SourceRef::take(),
        ("reference" | "ref", _) => SourceRef { kind: SourceKind::Reference, id: None },
        ("backing", Some(id)) => SourceRef::backing(id),
        ("media", Some(id)) => SourceRef::media(id),
        _ => return Err(format!("unknown source \"{t}\" — use take, reference, backing:<lane id> or media:<id>")),
    })
}

/// `record_edit` args → the ops of `action` (one of [`OP_ACTIONS`]).
/// `default_fades` needs the clip's stream, so it resolves against `doc`.
pub fn op_for(action: &str, args: &Value, ms: Ms<'_>, doc: &super::timeline::Timeline) -> Result<Vec<Op>, String> {
    let need = |k: &str| s(args, k).ok_or_else(|| format!("`{action}` needs `{k}`"));
    let need_ms = |k: &str| ms(args, k)?.ok_or_else(|| format!("`{action}` needs `{k}`"));
    let linked = args.get("linked").and_then(Value::as_bool);
    Ok(vec![match action {
        "slip_clip" => Op::SlipClip {
            clip: need("clip")?,
            delta_ms: signed_ms(args, "delta_ms", ms)?.ok_or("`slip_clip` needs `delta_ms` (+ = show later material)")?,
        },
        "set_clip" => {
            let gain_db = args.get("gain_db").and_then(Value::as_f64);
            let (fade_in_ms, fade_out_ms) = (ms(args, "fade_in_ms")?, ms(args, "fade_out_ms")?);
            Op::SetClip { clip: need("clip")?, gain_db, fade_in_ms, fade_out_ms, linked: linked.unwrap_or(false) }
        }
        "default_fades" => {
            let clip = need("clip")?;
            let pos = super::timeline_clips::require(doc, &clip)?;
            let video = super::timeline_clips::clip_at(doc, pos).stream == super::timeline::Stream::Video;
            let d = if video { DEFAULT_VIDEO_FADE_MS } else { DEFAULT_AUDIO_FADE_MS };
            Op::SetClip { clip, gain_db: None, fade_in_ms: Some(d), fade_out_ms: Some(d), linked: linked.unwrap_or(false) }
        }
        "add_track" => Op::AddTrack {
            kind: kind_of(args)?,
            name: s(args, "name"),
            index: args.get("index").and_then(Value::as_u64).map(|n| n as usize),
        },
        "remove_track" => Op::RemoveTrack { track: need("track")? },
        "move_track" => Op::MoveTrack {
            track: need("track")?,
            to_index: args.get("index").and_then(Value::as_u64).ok_or("`move_track` needs `index` (0 = top)")? as usize,
        },
        "place_track" => Op::PlaceTrack { track: need("track")?, offset_ms: need_ms("offset_ms")? },
        "insert_clip" => Op::InsertClip {
            track: need("track")?,
            source: source_of(args)?,
            at_ms: need_ms("at_ms")?,
            src_in_ms: ms(args, "src_in_ms")?,
            src_out_ms: ms(args, "src_out_ms")?,
            linked_track: s(args, "linked_track"),
        },
        "duplicate_clips" => Op::DuplicateClips {
            clips: super::agent::arg_list(args, "clips").filter(|l| !l.is_empty()).ok_or("`duplicate_clips` needs `clips`")?,
            at_ms: need_ms("at_ms")?,
            track: s(args, "track"),
            only: args.get("only").and_then(Value::as_bool).unwrap_or(false),
        },
        other => return Err(format!("unknown action `{other}`")),
    }])
}

/// `/record edit …` words for the actions here → `record_edit` args (into
/// `v`). `None` = not one of them. `clock` reads a time in seconds / m:ss.
pub fn parse_words(head: &str, words: &[&str], v: &mut Value, clock: &dyn Fn(&str) -> Option<i64>) -> Option<Result<(), String>> {
    let need_clip = |what: &str| words.get(1).map(|c| c.to_string()).ok_or_else(|| format!("`{what}` needs a clip (`a1#2` or an id)"));
    let r = (|| -> Result<(), String> {
        match head {
            // fade <clip> in|out <seconds>  ·  fade <clip> default
            "fade" | "fades" => {
                let clip = need_clip("fade")?;
                v["clip"] = json!(clip);
                match words.get(2).map(|w| w.to_ascii_lowercase()).as_deref() {
                    Some("default" | "auto") | None => v["action"] = json!("default_fades"),
                    Some(side @ ("in" | "out")) => {
                        let t = words.get(3).and_then(|w| clock(w)).ok_or("the fade needs a length, e.g. `fade a1#1 in 0.5`")?;
                        v["action"] = json!("set_clip");
                        v[if side == "in" { "fade_in_ms" } else { "fade_out_ms" }] = json!(t);
                    }
                    Some(o) => return Err(format!("`fade` takes in, out or default — not `{o}`")),
                }
            }
            // level <clip> <dB>
            "level" | "clipgain" => {
                let clip = need_clip("level")?;
                let db = words
                    .get(2)
                    .and_then(|w| w.trim_end_matches("dB").trim_end_matches("db").parse::<f64>().ok())
                    .ok_or("`level` needs dB, e.g. `level a1#2 -3`")?;
                v["action"] = json!("set_clip");
                v["clip"] = json!(clip);
                v["gain_db"] = json!(db);
            }
            // slip <clip> <±time> — the content moves under a fixed clip
            "slip" => {
                let clip = need_clip("slip")?;
                let t = words.get(2).and_then(|w| match (w.strip_prefix('-'), w.strip_prefix('+')) {
                    (Some(rest), _) => clock(rest).map(|t| -t),
                    (_, Some(rest)) => clock(rest),
                    _ => clock(w),
                });
                v["action"] = json!("slip_clip");
                v["clip"] = json!(clip);
                v["delta_ms"] = json!(t.ok_or("`slip` needs a signed time, e.g. `slip a1#2 +0.5` or `slip a1#2 -1:02`")?);
            }
            // dup <clip> <time> [track]
            "dup" | "duplicate" | "copy" => {
                let clip = need_clip("dup")?;
                let at = words.get(2).and_then(|w| clock(w)).ok_or("`dup` needs a time, e.g. `dup a1#1 1:30`")?;
                v["action"] = json!("duplicate_clips");
                v["clips"] = json!([clip]);
                v["at_ms"] = json!(at);
                if let Some(t) = words.get(3) {
                    v["track"] = json!(t);
                }
            }
            // import <path …> [at <time>]
            "import" => {
                let at = words.iter().rposition(|w| w.eq_ignore_ascii_case("at"));
                let (path, rest) = match at {
                    Some(i) if i > 1 => (words[1..i].join(" "), &words[i + 1..]),
                    _ => (words[1..].join(" "), &words[words.len()..]),
                };
                if path.trim().is_empty() {
                    return Err("`import` needs a file path".into());
                }
                v["action"] = json!("import_media");
                v["path"] = json!(path);
                if let Some(t) = rest.first() {
                    v["at_ms"] = json!(clock(t).ok_or("`at` needs a time")?);
                }
            }
            // track add audio|video [name] · track remove <t> · track move <t> <n>
            "track" => {
                let verb = words.get(1).map(|w| w.to_ascii_lowercase()).unwrap_or_default();
                match verb.as_str() {
                    "add" | "new" => {
                        v["action"] = json!("add_track");
                        v["kind"] = json!(match words.get(2).map(|w| w.to_ascii_lowercase()).as_deref() {
                            Some("video" | "picture") => "video",
                            Some("audio" | "sound") | None => "audio",
                            Some(o) => return Err(format!("`track add` takes audio or video — not `{o}`")),
                        });
                        if words.len() > 3 {
                            v["name"] = json!(words[3..].join(" "));
                        }
                    }
                    "remove" | "delete" => {
                        if words.len() < 3 {
                            return Err("`track remove` needs a track".into());
                        }
                        v["action"] = json!("remove_track");
                        v["track"] = json!(words[2..].join(" "));
                    }
                    "move" => {
                        let n = words.last().and_then(|w| w.parse::<u64>().ok()).filter(|_| words.len() > 3);
                        let n = n.ok_or("`track move` needs a track and a position, e.g. `track move a2 1` (1 = top)")?;
                        v["action"] = json!("move_track");
                        v["track"] = json!(words[2..words.len() - 1].join(" "));
                        v["index"] = json!(n.saturating_sub(1));
                    }
                    _ => return Err(String::new()),
                }
            }
            // trim <clip> start|end <time> [ripple]
            "trim" => {
                let clip = need_clip("trim")?;
                let edge = match words.get(2).map(|w| w.to_ascii_lowercase()).as_deref() {
                    Some(e @ ("start" | "end")) => e.to_string(),
                    _ => return Err("`trim` needs an edge: `trim a1#2 end 1:30`".into()),
                };
                let to = words.get(3).and_then(|w| clock(w)).ok_or("`trim` needs a time after the edge")?;
                v["action"] = json!("trim_clip");
                v["clip"] = json!(clip);
                v["edge"] = json!(edge);
                v["to_ms"] = json!(to);
                if words.get(4).is_some_and(|w| w.eq_ignore_ascii_case("ripple")) {
                    v["ripple"] = json!(true);
                }
            }
            // place <track …> <time> — the track's source t = 0 at <time>
            // (`-0:01.5` = starts part-way in).
            "place" | "offset" => {
                let at = words.last().filter(|_| words.len() > 2).and_then(|w| match w.strip_prefix('-') {
                    Some(rest) => clock(rest).map(|t| -t),
                    None => clock(w),
                });
                let at = at.ok_or("`place` needs a track and a time, e.g. `place Drums 0:02.5`")?;
                v["action"] = json!("place_track");
                v["track"] = json!(words[1..words.len() - 1].join(" "));
                v["offset_ms"] = json!(at);
            }
            // insert <track> <source> <time>
            "insert" | "put" => {
                let (Some(track), Some(source), Some(at)) = (words.get(1), words.get(2), words.get(3).and_then(|w| clock(w))) else {
                    return Err("`insert` needs a track, a source and a time, e.g. `insert a2 media:md-1 0:10`".into());
                };
                v["action"] = json!("insert_clip");
                v["track"] = json!(track);
                v["source"] = json!(source);
                v["at_ms"] = json!(at);
            }
            "unimport" => {
                v["action"] = json!("remove_media");
                v["media_id"] = json!(words.get(1).ok_or("`unimport` needs a media id")?);
            }
            _ => return Err(String::new()),
        }
        Ok(())
    })();
    match r {
        Err(e) if e.is_empty() => None,
        r => Some(r),
    }
}

/// Lines of the take's imported media for `get_timeline`.
pub fn describe_media(media: &[super::timeline_store::MediaItem]) -> String {
    let list: Vec<String> = media
        .iter()
        .filter(|m| m.kind == SourceKind::Media)
        .map(|m| {
            let what = match (m.has_video, m.has_audio) {
                (true, true) => "video + sound",
                (true, false) => "video",
                _ => "sound",
            };
            let len = m.duration_ms.map(|d| format!(", {:.3}s", d as f64 / 1000.0)).unwrap_or_default();
            format!("\n • media:{} \"{}\" ({what}{len})", m.id.as_deref().unwrap_or_default(), m.name)
        })
        .collect();
    if list.is_empty() {
        String::new()
    } else {
        format!("\nImported media:{}", list.concat())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(line: &str) -> Value {
        let words: Vec<&str> = line.split_whitespace().collect();
        let mut v = json!({});
        let clock = |w: &str| w.parse::<f64>().ok().map(|s| (s * 1000.0) as i64);
        parse_words(&words[0].to_ascii_lowercase(), &words, &mut v, &clock).unwrap().unwrap();
        v
    }

    #[test]
    fn slash_words() {
        assert_eq!(parse("fade a1#1 in 0.5"), json!({"action":"set_clip","clip":"a1#1","fade_in_ms":500}));
        assert_eq!(parse("slip a1#2 -1.5"), json!({"action":"slip_clip","clip":"a1#2","delta_ms":-1500}));
        assert_eq!(parse("slip a1#2 +2"), json!({"action":"slip_clip","clip":"a1#2","delta_ms":2000}));
        assert_eq!(parse("fade v1#2"), json!({"action":"default_fades","clip":"v1#2"}));
        assert_eq!(parse("level a1#2 -3dB"), json!({"action":"set_clip","clip":"a1#2","gain_db":-3.0}));
        assert_eq!(parse("dup a1#1 30 a2"), json!({"action":"duplicate_clips","clips":["a1#1"],"at_ms":30000,"track":"a2"}));
        assert_eq!(parse("import /tmp/My Loop.wav at 12"), json!({"action":"import_media","path":"/tmp/My Loop.wav","at_ms":12000}));
        assert_eq!(parse("track add video B roll"), json!({"action":"add_track","kind":"video","name":"B roll"}));
        assert_eq!(parse("track move Keys 1"), json!({"action":"move_track","track":"Keys","index":0}));
        assert_eq!(parse("track remove Audio 2"), json!({"action":"remove_track","track":"Audio 2"}));
        assert_eq!(parse("trim a1#2 end 12 ripple"), json!({"action":"trim_clip","clip":"a1#2","edge":"end","to_ms":12000,"ripple":true}));
        assert_eq!(parse("place Drum loop -1.5"), json!({"action":"place_track","track":"Drum loop","offset_ms":-1500}));
        assert_eq!(parse("insert a2 media:md-1 10"), json!({"action":"insert_clip","track":"a2","source":"media:md-1","at_ms":10000}));
        let mut v = json!({});
        assert!(parse_words("track", &["track", "Guitar", "gain", "3"], &mut v, &|_| None).is_none(), "mixer verbs fall through");
        assert!(parse_words("split", &["split"], &mut v, &|_| None).is_none());
    }

    #[test]
    fn ops_from_tool_args() {
        let doc = super::super::timeline::default_for(&super::super::timeline::TakeSpec { has_video: true, duration_ms: 5_000, ..Default::default() });
        let ms = |a: &Value, k: &str| Ok(a.get(k).and_then(Value::as_i64));
        let one = |action: &str, args: Value| op_for(action, &args, &ms, &doc).map(|mut v| v.remove(0));
        assert!(matches!(one("default_fades", json!({"clip":"v1#1"})).unwrap(), Op::SetClip { fade_in_ms: Some(500), .. }));
        assert!(matches!(one("default_fades", json!({"clip":"a1#1"})).unwrap(), Op::SetClip { fade_out_ms: Some(10), .. }));
        assert!(matches!(
            one("insert_clip", json!({"track":"a1","source":"media:md-1","at_ms":0})).unwrap(),
            Op::InsertClip { source: SourceRef { kind: SourceKind::Media, .. }, .. }
        ));
        assert!(one("insert_clip", json!({"track":"a1","source":"nope","at_ms":0})).is_err());
        assert!(matches!(one("add_track", json!({"kind":"video"})).unwrap(), Op::AddTrack { kind: TrackKind::Video, .. }));
        assert!(one("add_track", json!({})).is_err());
        assert!(one("move_track", json!({"track":"a2"})).is_err());
        assert!(matches!(one("place_track", json!({"track":"ref","offset_ms":-120})).unwrap(), Op::PlaceTrack { offset_ms: -120, .. }));
        assert!(one("place_track", json!({"track":"ref"})).is_err());
        let full = |a: &Value, k: &str| super::super::agent::arg_ms(a, k);
        let slip = |args: Value| op_for("slip_clip", &args, &full, &doc).map(|mut v| v.remove(0));
        assert_eq!(slip(json!({"clip":"a1#1","delta_ms":"-0:01.5"})).unwrap(), Op::SlipClip { clip: "a1#1".into(), delta_ms: -1_500 });
        assert_eq!(slip(json!({"clip":"a1#1","delta_ms":250})).unwrap(), Op::SlipClip { clip: "a1#1".into(), delta_ms: 250 });
        assert!(slip(json!({"clip":"a1#1"})).is_err());
    }
}
