//! Track and media ops on a take's timeline (Phases 3–4 of the take editor):
//! clip level + fades, adding / removing / reordering tracks, placing a
//! source window (an imported file) and duplicating clips. Pure functions
//! over [`Timeline`], called from `timeline::apply_in` (which normalizes
//! after every op).
//!
//! Policies:
//! * **Fades** are linear (amplitude for sound, to / from black for the
//!   picture) and clamped so fade in + fade out fit the clip. A cut keeps
//!   the fade-in on the left piece and the fade-out on the right one.
//! * **Track order** is per kind: pictures first (index 0 = the top of the
//!   stack — it wins wherever it has a clip), then sound. New pictures go on
//!   top, new sound tracks at the bottom.
//! * **Removable tracks** are the ones the user added ([`is_user_track`]);
//!   the take's own, the reference and the backing tracks are re-derived
//!   from the media pool, so they stay (their clips can be deleted).
//! * **Placing** (`InsertClip`, `DuplicateClips`) overwrites, like a move.

use std::collections::HashMap;

use super::timeline::{
    clamp_db, clamp_to_zero, find_track, is_user_track, Clip, SourceKind, SourceRef, Stream, Timeline, Track, TrackKind,
};
use super::timeline_clips::{carve, clip_at, group_of, locate, relink, require, sort_track_clips, Bounds, Ids};

/// Default fades the editor's ⌘D applies (ms): a click-free edge for sound,
/// a short dip for the picture.
pub const DEFAULT_AUDIO_FADE_MS: i64 = 10;
pub const DEFAULT_VIDEO_FADE_MS: i64 = 500;

fn kind_name(k: TrackKind) -> &'static str {
    if k == TrackKind::Video { "video" } else { "audio" }
}

fn stream_of(k: TrackKind) -> Stream {
    if k == TrackKind::Video { Stream::Video } else { Stream::Audio }
}

// -------------------- clip level + fades --------------------

/// [`super::timeline::Op::SetClip`].
pub fn set_clip(
    doc: &mut Timeline,
    clip: &str,
    gain_db: Option<f64>,
    fade_in_ms: Option<i64>,
    fade_out_ms: Option<i64>,
    linked: bool,
) -> Result<(), String> {
    if gain_db.is_none() && fade_in_ms.is_none() && fade_out_ms.is_none() {
        return Err("set_clip needs gain_db, fade_in_ms and/or fade_out_ms".into());
    }
    let pos = require(doc, clip)?;
    let named = clip_at(doc, pos).clone();
    if gain_db.is_some() && named.stream == Stream::Video && !linked && fade_in_ms.is_none() && fade_out_ms.is_none() {
        return Err(format!("clip {} is a picture — it has no level (set the level of its sound clip)", named.id));
    }
    let targets = if linked { group_of(doc, pos) } else { vec![named.id.clone()] };
    for id in targets {
        let Some((ti, ci)) = locate(doc, &id) else { continue };
        let c = &mut doc.tracks[ti].clips[ci];
        if let Some(g) = gain_db {
            if c.stream == Stream::Audio {
                c.gain_db = clamp_db(g);
            }
        }
        let len = c.len_ms();
        match (fade_in_ms, fade_out_ms) {
            (Some(fi), Some(fo)) => {
                c.fade_in_ms = fi.clamp(0, len);
                c.fade_out_ms = fo.clamp(0, len - c.fade_in_ms);
            }
            (Some(fi), None) => c.fade_in_ms = fi.clamp(0, (len - c.fade_out_ms).max(0)),
            (None, Some(fo)) => c.fade_out_ms = fo.clamp(0, (len - c.fade_in_ms).max(0)),
            (None, None) => {}
        }
    }
    Ok(())
}

// -------------------- tracks --------------------

/// First free `v<n>` / `a<n>` (n ≥ 2 — `v1` / `a1` are the take's own).
pub fn fresh_track_id(doc: &Timeline, kind: TrackKind) -> String {
    let prefix = if kind == TrackKind::Video { 'v' } else { 'a' };
    (2..)
        .map(|n| format!("{prefix}{n}"))
        .find(|id| !doc.tracks.iter().any(|t| &t.id == id))
        .unwrap_or_default()
}

/// Split into (pictures, sound) keeping order.
fn by_kind(doc: &mut Timeline) -> (Vec<Track>, Vec<Track>) {
    doc.tracks.drain(..).partition(|t| t.kind == TrackKind::Video)
}

/// [`super::timeline::Op::AddTrack`]; returns the new track's id.
pub fn add_track(doc: &mut Timeline, kind: TrackKind, name: Option<&str>, index: Option<usize>) -> String {
    let id = fresh_track_id(doc, kind);
    let n = id[1..].to_string();
    let fallback = format!("{} {n}", if kind == TrackKind::Video { "Video" } else { "Audio" });
    let name = name.map(str::trim).filter(|s| !s.is_empty()).map(str::to_string).unwrap_or(fallback);
    let track = Track { id: id.clone(), kind, name, gain_db: 0.0, pan: 0.0, muted: false, solo: false, clips: Vec::new(), fx: Vec::new(), fx_bypass: false };
    let (mut video, mut audio) = by_kind(doc);
    let list = if kind == TrackKind::Video { &mut video } else { &mut audio };
    let at = index.unwrap_or(if kind == TrackKind::Video { 0 } else { list.len() }).min(list.len());
    list.insert(at, track);
    doc.tracks = video.into_iter().chain(audio).collect();
    id
}

pub fn remove_track(doc: &mut Timeline, track: &str) -> Result<(), String> {
    let i = find_track(doc, track).ok_or_else(|| format!("no track matching \"{track}\""))?;
    let t = &doc.tracks[i];
    if !is_user_track(&t.id) {
        return Err(format!(
            "\"{}\" belongs to the take — only tracks you added can be removed (mute it or delete its clips instead)",
            t.name
        ));
    }
    doc.tracks.remove(i);
    Ok(())
}

pub fn move_track(doc: &mut Timeline, track: &str, to_index: usize) -> Result<(), String> {
    let i = find_track(doc, track).ok_or_else(|| format!("no track matching \"{track}\""))?;
    let id = doc.tracks[i].id.clone();
    let kind = doc.tracks[i].kind;
    let (mut video, mut audio) = by_kind(doc);
    let list = if kind == TrackKind::Video { &mut video } else { &mut audio };
    if let Some(from) = list.iter().position(|t| t.id == id) {
        let t = list.remove(from);
        let at = to_index.min(list.len());
        list.insert(at, t);
    }
    doc.tracks = video.into_iter().chain(audio).collect();
    Ok(())
}

// -------------------- placing sources --------------------

/// Whether `source` has `stream` (as far as `bounds` knows).
fn check_stream(source: &SourceRef, stream: Stream, bounds: &Bounds) -> Result<(), String> {
    let what = if stream == Stream::Video { "a picture" } else { "sound" };
    let ok = match source.kind {
        SourceKind::Take => stream == Stream::Audio || bounds.take_video != Some(false),
        SourceKind::Reference | SourceKind::Backing => stream == Stream::Audio,
        SourceKind::Media => {
            let id = source.id.as_deref().unwrap_or_default();
            let m = bounds.media.get(id).ok_or_else(|| format!("no imported media \"{id}\" in this take"))?;
            if stream == Stream::Video { m.video } else { m.audio }
        }
    };
    if ok {
        Ok(())
    } else {
        Err(format!("that source has no {what}"))
    }
}

/// Where an [`super::timeline::Op::InsertClip`] goes.
pub struct Placement<'a> {
    pub track: &'a str,
    pub source: &'a SourceRef,
    pub at_ms: i64,
    pub src_in_ms: Option<i64>,
    pub src_out_ms: Option<i64>,
    pub linked_track: Option<&'a str>,
}

pub fn insert_clip(doc: &mut Timeline, p: &Placement<'_>, bounds: &Bounds) -> Result<(), String> {
    let ti = find_track(doc, p.track).ok_or_else(|| format!("no track matching \"{}\"", p.track))?;
    let kind = doc.tracks[ti].kind;
    let mut targets = vec![(ti, stream_of(kind))];
    if let Some(q) = p.linked_track {
        let li = find_track(doc, q).ok_or_else(|| format!("no track matching \"{q}\""))?;
        if doc.tracks[li].kind == kind {
            return Err(format!(
                "`linked_track` must be a {} track — it gets the source's other stream",
                kind_name(if kind == TrackKind::Video { TrackKind::Audio } else { TrackKind::Video })
            ));
        }
        targets.push((li, stream_of(doc.tracks[li].kind)));
    }
    for (_, stream) in &targets {
        check_stream(p.source, *stream, bounds)?;
    }
    let len = bounds.len_of(p.source);
    let src_in = p.src_in_ms.unwrap_or(0).clamp(0, (len - 1).max(0));
    let src_out = p.src_out_ms.unwrap_or(len).clamp(src_in + 1, len.max(src_in + 1));
    let mut ids = Ids::new(doc);
    let link = (targets.len() > 1).then(|| ids.link("ins"));
    let mut pieces = Vec::new();
    for (t, stream) in targets {
        let track_id = doc.tracks[t].id.clone();
        let mut c = Clip {
            id: ids.clip(&track_id),
            source: p.source.clone(),
            stream,
            src_in_ms: src_in,
            src_out_ms: src_out,
            at_ms: p.at_ms,
            gain_db: 0.0,
            fade_in_ms: 0,
            fade_out_ms: 0,
            link: link.clone(),
        };
        clamp_to_zero(&mut c);
        if c.len_ms() == 0 {
            continue;
        }
        pieces.extend(carve(&mut doc.tracks[t].clips, c.at_ms, c.end_ms(), &track_id, &mut ids));
        doc.tracks[t].clips.push(c);
    }
    let lone: Vec<_> = pieces.into_iter().map(|(id, _)| (id, None)).collect();
    relink(doc, &lone, &mut ids);
    sort_track_clips(doc);
    Ok(())
}

pub fn duplicate_clips(doc: &mut Timeline, clips: &[String], at_ms: i64, track: Option<&str>, only: bool) -> Result<(), String> {
    if clips.is_empty() {
        return Err("no clips given".into());
    }
    let first = require(doc, &clips[0])?;
    let mut wanted: Vec<String> = Vec::new();
    for q in clips {
        let pos = require(doc, q)?;
        let ids = if only { vec![clip_at(doc, pos).id.clone()] } else { group_of(doc, pos) };
        for id in ids {
            if !wanted.contains(&id) {
                wanted.push(id);
            }
        }
    }
    let dest = match track {
        None => None,
        Some(q) => {
            let di = find_track(doc, q).ok_or_else(|| format!("no track matching \"{q}\""))?;
            if doc.tracks[di].kind != doc.tracks[first.0].kind {
                return Err(format!(
                    "\"{}\" is a {} track — copies only go to a track of their own kind",
                    doc.tracks[di].name,
                    kind_name(doc.tracks[di].kind)
                ));
            }
            Some(di)
        }
    };
    let originals: Vec<(usize, Clip)> = wanted.iter().filter_map(|id| locate(doc, id).map(|p| (p.0, clip_at(doc, p).clone()))).collect();
    let base = originals.iter().map(|(_, c)| c.at_ms).min().unwrap_or(0);
    let delta = at_ms - base;
    let mut ids = Ids::new(doc);
    // Copied link groups get one fresh link each (when ≥ 2 copies share it).
    let mut count: HashMap<String, usize> = HashMap::new();
    for (_, c) in &originals {
        if let Some(l) = &c.link {
            *count.entry(l.clone()).or_default() += 1;
        }
    }
    let mut fresh: HashMap<String, String> = HashMap::new();
    let mut copies: Vec<(usize, Clip)> = Vec::new();
    for (ti, c) in &originals {
        let t = if *ti == first.0 { dest.unwrap_or(*ti) } else { *ti };
        let track_id = doc.tracks[t].id.clone();
        let mut x = c.clone();
        x.id = ids.clip(&track_id);
        x.at_ms += delta;
        x.link = c.link.as_ref().filter(|l| count.get(*l).copied().unwrap_or(0) >= 2).map(|l| {
            fresh.entry(l.clone()).or_insert_with(|| ids.link(l)).clone()
        });
        clamp_to_zero(&mut x);
        if x.len_ms() > 0 {
            copies.push((t, x));
        }
    }
    let mut pieces = Vec::new();
    for (t, x) in &copies {
        let track_id = doc.tracks[*t].id.clone();
        pieces.extend(carve(&mut doc.tracks[*t].clips, x.at_ms, x.end_ms(), &track_id, &mut ids));
    }
    for (t, x) in copies {
        doc.tracks[t].clips.push(x);
    }
    let lone: Vec<_> = pieces.into_iter().map(|(id, _)| (id, None)).collect();
    relink(doc, &lone, &mut ids);
    sort_track_clips(doc);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::super::timeline::{apply_in, default_for, describe, layout_edited, normalize, programme_end_ms, BackingSpec, MediaSpec, Op, TakeSpec};
    use super::super::timeline_clips::MediaBounds;
    use super::*;

    fn spec() -> TakeSpec {
        TakeSpec {
            has_video: true,
            duration_ms: 10_000,
            reference: None,
            backing: vec![BackingSpec { id: "bk1".into(), name: "Guitar".into(), offset_ms: 0, gain: 1.0, muted: false, duration_ms: 10_000 }],
            media: vec![
                MediaSpec { id: "m1".into(), duration_ms: 4_000, has_video: true, has_audio: true },
                MediaSpec { id: "m2".into(), duration_ms: 3_000, has_video: false, has_audio: true },
            ],
        }
    }

    fn run(d: &Timeline, ops: &[Op]) -> Result<Timeline, String> {
        apply_in(d, ops, &Bounds::from_spec(&spec()))
    }

    fn ok(d: &Timeline, ops: &[Op]) -> Timeline {
        run(d, ops).unwrap()
    }

    fn track<'a>(d: &'a Timeline, id: &str) -> &'a Track {
        d.tracks.iter().find(|t| t.id == id).unwrap()
    }

    fn set(clip: &str, gain: Option<f64>, fi: Option<i64>, fo: Option<i64>, linked: bool) -> Op {
        Op::SetClip { clip: clip.into(), gain_db: gain, fade_in_ms: fi, fade_out_ms: fo, linked }
    }

    #[test]
    fn set_clip_gain_and_fades_are_clamped() {
        let d = ok(&default_for(&spec()), &[set("a1:c", Some(-4.0), Some(500), Some(3_000), false)]);
        let c = &track(&d, "a1").clips[0];
        assert_eq!((c.gain_db, c.fade_in_ms, c.fade_out_ms), (-4.0, 500, 3_000));
        assert_eq!(track(&d, "v1").clips[0].fade_in_ms, 0, "only the named clip");
        // A fade-in longer than what the fade-out leaves is cut to fit.
        let e = ok(&d, &[set("a1:c", None, Some(9_000), None, false)]);
        let c = &track(&e, "a1").clips[0];
        assert_eq!((c.fade_in_ms, c.fade_out_ms), (7_000, 3_000));
        // Linked: fades on the picture too, level only on the sound.
        let l = ok(&default_for(&spec()), &[set("v1:c", Some(-99.0), Some(200), None, true)]);
        assert_eq!((track(&l, "v1").clips[0].fade_in_ms, track(&l, "v1").clips[0].gain_db), (200, 0.0));
        assert_eq!((track(&l, "a1").clips[0].fade_in_ms, track(&l, "a1").clips[0].gain_db), (200, -60.0));
        assert!(run(&default_for(&spec()), &[set("v1:c", Some(-3.0), None, None, false)]).is_err(), "a picture has no level");
        assert!(run(&default_for(&spec()), &[set("a1:c", None, None, None, false)]).is_err());
        // A cut keeps fade-in left, fade-out right; trimming re-clamps.
        let s = ok(&d, &[Op::SplitAt { at_ms: 5_000, tracks: Some(vec!["a1".into()]), clip: None }]);
        let a = &track(&s, "a1").clips;
        assert_eq!((a[0].fade_in_ms, a[0].fade_out_ms, a[1].fade_in_ms, a[1].fade_out_ms), (500, 0, 0, 3_000));
        let t = ok(&s, &[Op::TrimClip { clip: a[1].id.clone(), edge: super::super::timeline::Edge::End, to_ms: 7_000, ripple: false }]);
        assert_eq!(track(&t, "a1").clips[1].fade_out_ms, 2_000, "re-clamped to the shorter clip");
        assert!(describe(&d).contains("gain -4.0 dB, fade in 0.500s, fade out 3.000s"), "{}", describe(&d));
    }

    #[test]
    fn stored_clips_without_level_fields_load() {
        let mut v = serde_json::to_value(default_for(&spec())).unwrap();
        for t in v["tracks"].as_array_mut().unwrap() {
            for c in t["clips"].as_array_mut().unwrap() {
                let o = c.as_object_mut().unwrap();
                o.remove("gain_db");
                o.remove("fade_in_ms");
                o.remove("fade_out_ms");
            }
        }
        let back: Timeline = serde_json::from_value(v).unwrap();
        assert_eq!(normalize(back), default_for(&spec()));
    }

    #[test]
    fn tracks_add_move_remove() {
        let d = ok(
            &default_for(&spec()),
            &[
                Op::AddTrack { kind: TrackKind::Video, name: None, index: None },
                Op::AddTrack { kind: TrackKind::Audio, name: Some("Keys".into()), index: None },
                Op::AddTrack { kind: TrackKind::Audio, name: None, index: Some(0) },
            ],
        );
        let ids: Vec<_> = d.tracks.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(ids, ["v2", "v1", "a3", "a1", "b:bk1", "a2"], "pictures first, new picture on top");
        assert_eq!((track(&d, "v2").name.as_str(), track(&d, "a2").name.as_str()), ("Video 2", "Keys"));
        let m = ok(&d, &[Op::MoveTrack { track: "v2".into(), to_index: 9 }, Op::MoveTrack { track: "Keys".into(), to_index: 0 }]);
        let ids: Vec<_> = m.tracks.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(ids, ["v1", "v2", "a2", "a3", "a1", "b:bk1"]);
        let r = ok(&m, &[Op::RemoveTrack { track: "v2".into() }]);
        assert!(r.tracks.iter().all(|t| t.id != "v2"));
        for own in ["v1", "a1", "b:bk1"] {
            assert!(run(&m, &[Op::RemoveTrack { track: own.into() }]).is_err(), "{own} stays");
        }
        // The freed id is reused.
        assert_eq!(ok(&r, &[Op::AddTrack { kind: TrackKind::Video, name: None, index: None }]).tracks[0].id, "v2");
        assert!(layout_edited(&d, &spec()));
    }

    #[test]
    fn insert_media_with_linked_sound_overwrites() {
        let d = ok(
            &default_for(&spec()),
            &[
                Op::AddTrack { kind: TrackKind::Video, name: None, index: None },
                Op::AddTrack { kind: TrackKind::Audio, name: None, index: None },
                Op::InsertClip {
                    track: "v2".into(),
                    source: SourceRef::media("m1"),
                    at_ms: 2_000,
                    src_in_ms: None,
                    src_out_ms: None,
                    linked_track: Some("a2".into()),
                },
            ],
        );
        let v = &track(&d, "v2").clips[0];
        let a = &track(&d, "a2").clips[0];
        assert_eq!((v.at_ms, v.src_in_ms, v.src_out_ms, v.stream), (2_000, 0, 4_000, Stream::Video));
        assert_eq!((a.at_ms, a.src_out_ms, a.stream), (2_000, 4_000, Stream::Audio));
        assert!(v.link.is_some() && v.link == a.link);
        assert_eq!(programme_end_ms(&d, 10_000), 10_000);
        // Placed past the take's end, imported media extends the programme.
        let late = ok(&d, &[Op::MoveClip { clip: v.id.clone(), to_ms: 9_000, track: None }]);
        assert_eq!(programme_end_ms(&late, 10_000), 13_000);
        // Overwrite: a sound file dropped on the take's audio cuts it.
        let o = ok(
            &default_for(&spec()),
            &[Op::InsertClip { track: "a1".into(), source: SourceRef::media("m2"), at_ms: 1_000, src_in_ms: Some(500), src_out_ms: Some(2_500), linked_track: None }],
        );
        let spans: Vec<_> = track(&o, "a1").clips.iter().map(|c| (c.at_ms, c.end_ms(), c.source.kind)).collect();
        assert_eq!(spans, [(0, 1_000, SourceKind::Take), (1_000, 3_000, SourceKind::Media), (3_000, 10_000, SourceKind::Take)]);
        // Refusals: no picture in a sound file, unknown media, kinds.
        let place = |track: &str, src: SourceRef, linked: Option<&str>| Op::InsertClip {
            track: track.into(),
            source: src,
            at_ms: 0,
            src_in_ms: None,
            src_out_ms: None,
            linked_track: linked.map(str::to_string),
        };
        assert!(run(&d, &[place("v2", SourceRef::media("m2"), None)]).is_err());
        assert!(run(&d, &[place("a2", SourceRef::media("nope"), None)]).is_err());
        assert!(run(&d, &[place("v2", SourceRef::media("m1"), Some("v1"))]).is_err());
        assert!(run(&d, &[place("v2", SourceRef::backing("bk1"), None)]).is_err());
        let audio_take = TakeSpec { has_video: false, ..spec() };
        let b = Bounds::from_spec(&audio_take);
        assert!(apply_in(&default_for(&audio_take), &[Op::AddTrack { kind: TrackKind::Video, name: None, index: None }, place("v2", SourceRef::take(), None)], &b).is_err());
        assert_eq!(b.media.get("m1"), Some(&MediaBounds { len_ms: Some(4_000), video: true, audio: true }));
    }

    #[test]
    fn duplicate_copies_groups_with_fresh_links() {
        let d = ok(
            &default_for(&spec()),
            &[Op::SplitAt { at_ms: 2_000, tracks: None, clip: None }, set("a1:c", Some(-3.0), Some(100), None, false)],
        );
        let dup = ok(&d, &[Op::DuplicateClips { clips: vec!["a1:c".into()], at_ms: 6_000, track: None, only: false }]);
        let v = &track(&dup, "v1").clips;
        let a = &track(&dup, "a1").clips;
        let spans = |cs: &Vec<Clip>| cs.iter().map(|c| (c.at_ms, c.end_ms(), c.src_in_ms)).collect::<Vec<_>>();
        assert_eq!(spans(a), [(0, 2_000, 0), (2_000, 6_000, 2_000), (6_000, 8_000, 0), (8_000, 10_000, 8_000)]);
        assert_eq!(spans(v), spans(a), "the linked picture is copied too");
        let copy = &a[2];
        assert_eq!((copy.gain_db, copy.fade_in_ms), (-3.0, 100), "level and fades travel");
        assert!(copy.link.is_some() && copy.link == v[2].link && copy.link != a[0].link, "a fresh link");
        // `only` + another track of the same kind.
        let one = ok(
            &dup,
            &[
                Op::AddTrack { kind: TrackKind::Audio, name: None, index: None },
                Op::DuplicateClips { clips: vec!["a1:c".into()], at_ms: 500, track: Some("a2".into()), only: true },
            ],
        );
        assert_eq!(track(&one, "a2").clips.len(), 1);
        assert_eq!(track(&one, "a2").clips[0].link, None);
        assert!(run(&d, &[Op::DuplicateClips { clips: vec!["a1:c".into()], at_ms: 0, track: Some("v1".into()), only: true }]).is_err());
        assert!(run(&d, &[Op::DuplicateClips { clips: vec![], at_ms: 0, track: None, only: false }]).is_err());
    }

    #[test]
    fn layout_edited_tracks_the_take_clips() {
        let s = spec();
        let d = default_for(&s);
        assert!(!layout_edited(&d, &s));
        let moved_backing = ok(&d, &[Op::PlaceTrack { track: "b:bk1".into(), offset_ms: 700 }, set("a1:c", Some(-2.0), None, None, false)]);
        assert!(!layout_edited(&moved_backing, &s), "lanes and levels don't move the take's clock");
        assert!(layout_edited(&ok(&d, &[Op::SplitAt { at_ms: 4_000, tracks: Some(vec!["a1".into()]), clip: None }]), &s));
        assert!(layout_edited(&ok(&d, &[Op::MoveClip { clip: "a1:c".into(), to_ms: 100, track: None }]), &s));
        assert!(layout_edited(&ok(&d, &[Op::DeleteClips { clips: vec!["v1:c".into()], ripple: false, only: true }]), &s));
        let audio = TakeSpec { has_video: false, ..spec() };
        assert!(!layout_edited(&default_for(&audio), &audio));
    }

    #[test]
    fn new_ops_parse_from_json() {
        let ops: Vec<Op> = serde_json::from_str(
            r#"[{"op":"set_clip","clip":"a1#1","gain_db":-4,"fade_out_ms":3000},
                {"op":"add_track","kind":"video"},{"op":"remove_track","track":"v2"},
                {"op":"move_track","track":"a2","to_index":0},
                {"op":"insert_clip","track":"a2","source":{"kind":"media","id":"m2"},"at_ms":10000},
                {"op":"duplicate_clips","clips":["a1:c"],"at_ms":0}]"#,
        )
        .unwrap();
        assert_eq!(ops.len(), 6);
        assert!(matches!(&ops[0], Op::SetClip { fade_out_ms: Some(3_000), linked: false, .. }));
        assert!(matches!(&ops[4], Op::InsertClip { source: SourceRef { kind: SourceKind::Media, .. }, .. }));
    }
}
