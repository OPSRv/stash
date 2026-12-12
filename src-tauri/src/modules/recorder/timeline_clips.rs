//! Clip editing on a take's timeline (Phase 2 of the take editor): razor,
//! trim, move, delete, link. Pure functions over [`Timeline`], called from
//! `timeline::apply_in`, which normalizes after every op.
//!
//! Policies (the editor and the assistant both rely on them):
//! * **Links.** Clips sharing a `link` move, trim, split and delete
//!   together (the take's picture + its sound by default). A razor gives the
//!   right-hand pieces of one group a fresh shared link, so both halves stay
//!   linked pairs. `DeleteClips { only }` and an explicit `SetLink` are the
//!   ways to act on one member alone.
//! * **Overlap = overwrite.** A moved clip trims / splits / removes whatever
//!   it lands on (Premiere's default drag). A track never holds overlapping
//!   clips.
//! * **Trim** is clamped — never an error — to the source (`Bounds`), a
//!   minimum length of [`MIN_CLIP_MS`] and, unless rippling, the
//!   neighbours on each affected track.
//! * **Ripple** shifts the later clips of the AFFECTED tracks only (the
//!   tracks of the edited clips; for `DeleteRange` the targeted tracks —
//!   every track by default, which keeps everything in sync).
//! * **Before the timeline's start.** A clip moved before 0 loses its head
//!   (and vanishes if it ends before 0) — the same rule as a rebase.

use std::collections::{HashMap, HashSet};

use super::timeline::{
    clamp_to_zero, find_track, fresh_clip_id, Clip, Edge, SourceKind, SourceRef, TakeSpec, Timeline, TrackKind, UNBOUNDED_MS,
};

/// Shortest clip a trim leaves (ms).
pub const MIN_CLIP_MS: i64 = 20;

/// Lengths of the take's sources (ms), for clamping trims. Unknown = no
/// limit.
#[derive(Debug, Clone, Default)]
pub struct Bounds {
    pub take: Option<i64>,
    /// Whether the take has a picture (`None` = unknown, not checked).
    pub take_video: Option<bool>,
    pub reference: Option<i64>,
    pub backing: HashMap<String, i64>,
    /// Imported media of the take — an `InsertClip` of a media id not
    /// listed here is refused.
    pub media: HashMap<String, MediaBounds>,
}

/// Length and streams of one imported file.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct MediaBounds {
    pub len_ms: Option<i64>,
    pub video: bool,
    pub audio: bool,
}

impl Bounds {
    pub fn from_spec(spec: &TakeSpec) -> Self {
        let pos = |v: i64| (v > 0).then_some(v);
        Bounds {
            take: pos(spec.duration_ms),
            take_video: Some(spec.has_video),
            reference: spec.reference.as_ref().and_then(|r| r.len_ms).and_then(pos),
            backing: spec.backing.iter().filter(|b| b.duration_ms > 0).map(|b| (b.id.clone(), b.duration_ms)).collect(),
            media: spec
                .media
                .iter()
                .map(|m| (m.id.clone(), MediaBounds { len_ms: pos(m.duration_ms), video: m.has_video, audio: m.has_audio }))
                .collect(),
        }
    }

    pub fn len_of(&self, s: &SourceRef) -> i64 {
        match s.kind {
            SourceKind::Take => self.take,
            SourceKind::Reference => self.reference,
            SourceKind::Backing => s.id.as_ref().and_then(|id| self.backing.get(id).copied()),
            SourceKind::Media => s.id.as_ref().and_then(|id| self.media.get(id)).and_then(|m| m.len_ms),
        }
        .unwrap_or(UNBOUNDED_MS)
    }
}

// -------------------- lookup --------------------

/// `(track, clip)` index of the clip `query` names: its id, else
/// `<track>#<n>` — the n-th clip (1-based, in time order) of the track
/// [`find_track`] resolves (`a1#2`, `Drums#1`, `2#3`).
pub fn find_clip(doc: &Timeline, query: &str) -> Option<(usize, usize)> {
    let q = query.trim();
    for (ti, t) in doc.tracks.iter().enumerate() {
        if let Some(ci) = t.clips.iter().position(|c| c.id == q) {
            return Some((ti, ci));
        }
    }
    let (track, n) = q.rsplit_once('#')?;
    let ti = find_track(doc, track)?;
    let n: usize = n.trim().parse().ok()?;
    (1..=doc.tracks[ti].clips.len()).contains(&n).then(|| (ti, n - 1))
}

pub(super) fn require(doc: &Timeline, query: &str) -> Result<(usize, usize), String> {
    find_clip(doc, query).ok_or_else(|| format!("no clip matching \"{query}\""))
}

pub(super) fn clip_at(doc: &Timeline, (ti, ci): (usize, usize)) -> &Clip {
    &doc.tracks[ti].clips[ci]
}

pub(super) fn locate(doc: &Timeline, id: &str) -> Option<(usize, usize)> {
    doc.tracks
        .iter()
        .enumerate()
        .find_map(|(ti, t)| t.clips.iter().position(|c| c.id == id).map(|ci| (ti, ci)))
}

/// Ids of the clip at `pos` and of every clip linked to it.
pub fn group_of(doc: &Timeline, pos: (usize, usize)) -> Vec<String> {
    let c = clip_at(doc, pos);
    match &c.link {
        None => vec![c.id.clone()],
        Some(l) => doc.tracks.iter().flat_map(|t| &t.clips).filter(|x| x.link.as_ref() == Some(l)).map(|x| x.id.clone()).collect(),
    }
}

fn track_indices(doc: &Timeline, tracks: Option<&[String]>) -> Result<Vec<usize>, String> {
    match tracks {
        None => Ok((0..doc.tracks.len()).collect()),
        Some(list) if list.is_empty() => Ok((0..doc.tracks.len()).collect()),
        Some(list) => {
            let mut out = Vec::new();
            for q in list {
                let i = find_track(doc, q).ok_or_else(|| format!("no track matching \"{q}\""))?;
                if !out.contains(&i) {
                    out.push(i);
                }
            }
            Ok(out)
        }
    }
}

/// Fresh clip ids / link names for one op.
pub(super) struct Ids {
    clips: HashSet<String>,
    links: HashSet<String>,
}

impl Ids {
    pub(super) fn new(doc: &Timeline) -> Self {
        let all = || doc.tracks.iter().flat_map(|t| &t.clips);
        Ids { clips: all().map(|c| c.id.clone()).collect(), links: all().filter_map(|c| c.link.clone()).collect() }
    }
    pub(super) fn clip(&mut self, track_id: &str) -> String {
        let id = fresh_clip_id(&self.clips, track_id);
        self.clips.insert(id.clone());
        id
    }
    pub(super) fn link(&mut self, base: &str) -> String {
        let base = base.split('~').next().unwrap_or(base);
        let id = (1..).map(|n| format!("{base}~{n}")).find(|l| !self.links.contains(l)).unwrap_or_default();
        self.links.insert(id.clone());
        id
    }
}

/// The right-hand pieces a cut made (`id`, the link of the clip it was cut
/// from) get one fresh link per original link — or none when only one
/// piece of that group was cut.
pub(super) fn relink(doc: &mut Timeline, pieces: &[(String, Option<String>)], ids: &mut Ids) {
    let mut by_link: HashMap<&str, Vec<&str>> = HashMap::new();
    for (id, link) in pieces {
        if let Some(l) = link {
            by_link.entry(l.as_str()).or_default().push(id.as_str());
        }
    }
    let mut assign: HashMap<String, Option<String>> = pieces.iter().map(|(id, _)| (id.clone(), None)).collect();
    let mut groups: Vec<_> = by_link.into_iter().collect();
    groups.sort();
    for (old, members) in groups {
        let fresh = (members.len() >= 2).then(|| ids.link(old));
        for m in members {
            assign.insert(m.to_string(), fresh.clone());
        }
    }
    for c in doc.tracks.iter_mut().flat_map(|t| t.clips.iter_mut()) {
        if let Some(l) = assign.get(&c.id) {
            c.link = l.clone();
        }
    }
}

/// Cut the clip at `pos` at timeline `at` (strictly inside it). Returns the
/// id of the new right-hand piece (it keeps the old link for [`relink`]).
fn split_clip(doc: &mut Timeline, pos: (usize, usize), at: i64, ids: &mut Ids) -> Option<String> {
    let c = clip_at(doc, pos).clone();
    if at <= c.at_ms || at >= c.end_ms() {
        return None;
    }
    let track_id = doc.tracks[pos.0].id.clone();
    let cut = c.src_in_ms + (at - c.at_ms);
    let mut right = c.clone();
    right.id = ids.clip(&track_id);
    right.src_in_ms = cut;
    right.at_ms = at;
    right.fade_in_ms = 0;
    let left = &mut doc.tracks[pos.0].clips[pos.1];
    left.src_out_ms = cut;
    left.fade_out_ms = 0;
    let id = right.id.clone();
    doc.tracks[pos.0].clips.insert(pos.1 + 1, right);
    Some(id)
}

/// Remove `[from, to)` from `clips` (a track's), splitting / trimming what
/// straddles the edges. Returns the right-hand pieces of clips cut in two.
pub(super) fn carve(clips: &mut Vec<Clip>, from: i64, to: i64, track_id: &str, ids: &mut Ids) -> Vec<(String, Option<String>)> {
    let mut pieces = Vec::new();
    let mut out = Vec::with_capacity(clips.len() + 1);
    for o in clips.drain(..) {
        if o.end_ms() <= from || o.at_ms >= to {
            out.push(o);
            continue;
        }
        if o.at_ms < from {
            let mut left = o.clone();
            left.src_out_ms = o.src_in_ms + (from - o.at_ms);
            left.fade_out_ms = 0;
            out.push(left);
        }
        if o.end_ms() > to {
            let mut right = o.clone();
            right.src_in_ms = o.src_in_ms + (to - o.at_ms);
            right.at_ms = to;
            right.fade_in_ms = 0;
            if o.at_ms < from {
                right.id = ids.clip(track_id);
                pieces.push((right.id.clone(), o.link.clone()));
            }
            out.push(right);
        }
    }
    *clips = out;
    pieces
}

pub(super) fn sort_track_clips(doc: &mut Timeline) {
    for t in &mut doc.tracks {
        t.clips.sort_by_key(|c| c.at_ms);
    }
}

// -------------------- ops --------------------

pub fn split_at(doc: &mut Timeline, at: i64, tracks: Option<&[String]>, clip: Option<&str>) -> Result<(), String> {
    let mut ids = Ids::new(doc);
    let targets: Vec<String> = match clip {
        Some(q) => {
            let pos = require(doc, q)?;
            let c = clip_at(doc, pos);
            if at < c.at_ms || at > c.end_ms() {
                return Err(format!("clip {} runs {}–{} ms; {at} ms is outside it", c.id, c.at_ms, c.end_ms()));
            }
            group_of(doc, pos)
        }
        None => track_indices(doc, tracks)?
            .into_iter()
            .flat_map(|ti| doc.tracks[ti].clips.iter().map(|c| c.id.clone()).collect::<Vec<_>>())
            .collect(),
    };
    let mut pieces = Vec::new();
    for id in targets {
        let Some(pos) = locate(doc, &id) else { continue };
        let link = clip_at(doc, pos).link.clone();
        if let Some(right) = split_clip(doc, pos, at, &mut ids) {
            pieces.push((right, link));
        }
    }
    relink(doc, &pieces, &mut ids);
    Ok(())
}

pub fn trim_clip(doc: &mut Timeline, clip: &str, edge: Edge, to: i64, ripple: bool, bounds: &Bounds) -> Result<(), String> {
    let pos = require(doc, clip)?;
    let named = clip_at(doc, pos).clone();
    let group = group_of(doc, pos);
    let want = match edge {
        Edge::Start => to - named.at_ms,
        Edge::End => to - named.end_ms(),
    };
    // The delta every member can take.
    let (mut lo, mut hi) = (i64::MIN / 4, i64::MAX / 4);
    for id in &group {
        let Some((ti, ci)) = locate(doc, id) else { continue };
        let clips = &doc.tracks[ti].clips;
        let x = &clips[ci];
        let others = || clips.iter().filter(|o| !group.contains(&o.id));
        match edge {
            Edge::Start => {
                lo = lo.max(-x.src_in_ms);
                hi = hi.min(x.len_ms() - MIN_CLIP_MS);
                if !ripple {
                    lo = lo.max(-x.at_ms);
                    if let Some(prev) = others().filter(|o| o.end_ms() <= x.at_ms).map(Clip::end_ms).max() {
                        lo = lo.max(prev - x.at_ms);
                    }
                }
            }
            Edge::End => {
                lo = lo.max(MIN_CLIP_MS - x.len_ms());
                hi = hi.min(bounds.len_of(&x.source) - x.src_out_ms);
                if !ripple {
                    if let Some(next) = others().filter(|o| o.at_ms >= x.end_ms()).map(|o| o.at_ms).min() {
                        hi = hi.min(next - x.end_ms());
                    }
                }
            }
        }
    }
    if lo > hi {
        return Ok(());
    }
    let d = want.clamp(lo, hi);
    if d == 0 {
        return Ok(());
    }
    // Per affected track: where the later clips start and how far they go.
    let mut shifts: HashMap<usize, i64> = HashMap::new();
    for id in &group {
        let Some((ti, ci)) = locate(doc, id) else { continue };
        let x = &mut doc.tracks[ti].clips[ci];
        let old_end = x.end_ms();
        match edge {
            Edge::Start if ripple => x.src_in_ms += d,
            Edge::Start => {
                x.at_ms += d;
                x.src_in_ms += d;
            }
            Edge::End => x.src_out_ms += d,
        }
        if ripple {
            let e = shifts.entry(ti).or_insert(old_end);
            *e = (*e).min(old_end);
        }
    }
    let delta = if edge == Edge::Start { -d } else { d };
    for (ti, from) in shifts {
        for o in doc.tracks[ti].clips.iter_mut().filter(|o| !group.contains(&o.id) && o.at_ms >= from) {
            o.at_ms += delta;
        }
    }
    sort_track_clips(doc);
    Ok(())
}

/// Slip: shift the source window of `clip` (and of its linked clips, by the
/// same delta) under a fixed timeline window — `src_in` / `src_out` move
/// together, `at_ms` and the length stay. The delta is clamped to the
/// tightest source bound across the group (never an error; a clamp to 0 is
/// a no-op).
pub fn slip_clip(doc: &mut Timeline, clip: &str, delta_ms: i64, bounds: &Bounds) -> Result<(), String> {
    let pos = require(doc, clip)?;
    let group = group_of(doc, pos);
    let (mut lo, mut hi) = (i64::MIN / 4, i64::MAX / 4);
    for id in &group {
        let Some(p) = locate(doc, id) else { continue };
        let x = clip_at(doc, p);
        lo = lo.max(-x.src_in_ms);
        hi = hi.min(bounds.len_of(&x.source) - x.src_out_ms);
    }
    if lo > hi {
        return Ok(());
    }
    let d = delta_ms.clamp(lo, hi);
    if d == 0 {
        return Ok(());
    }
    for id in &group {
        let Some((ti, ci)) = locate(doc, id) else { continue };
        let x = &mut doc.tracks[ti].clips[ci];
        x.src_in_ms += d;
        x.src_out_ms += d;
    }
    Ok(())
}

pub fn move_clip(doc: &mut Timeline, clip: &str, to: i64, track: Option<&str>) -> Result<(), String> {
    let pos = require(doc, clip)?;
    let named = clip_at(doc, pos).clone();
    let dest = match track {
        None => None,
        Some(q) => {
            let di = find_track(doc, q).ok_or_else(|| format!("no track matching \"{q}\""))?;
            if doc.tracks[di].kind != doc.tracks[pos.0].kind {
                let kind = if doc.tracks[di].kind == TrackKind::Video { "video" } else { "audio" };
                return Err(format!("\"{}\" is a {kind} track — a clip only moves to a track of its own kind", doc.tracks[di].name));
            }
            Some(di)
        }
    };
    let delta = to - named.at_ms;
    if delta == 0 && dest.is_none_or(|d| d == pos.0) {
        return Ok(());
    }
    let mut ids = Ids::new(doc);
    let group = group_of(doc, pos);
    let mut moved: Vec<(usize, Clip)> = Vec::new();
    for id in &group {
        let Some((ti, ci)) = locate(doc, id) else { continue };
        let mut x = doc.tracks[ti].clips.remove(ci);
        x.at_ms += delta;
        clamp_to_zero(&mut x);
        if x.len_ms() == 0 {
            continue;
        }
        let t = if *id == named.id { dest.unwrap_or(ti) } else { ti };
        moved.push((t, x));
    }
    // Overwrite: the moved clips cut what they land on.
    let mut pieces = Vec::new();
    for (t, m) in &moved {
        let track_id = doc.tracks[*t].id.clone();
        pieces.extend(carve(&mut doc.tracks[*t].clips, m.at_ms, m.end_ms(), &track_id, &mut ids));
    }
    for (t, m) in moved {
        doc.tracks[t].clips.push(m);
    }
    // A clip cut in two by a landing clip: its right piece stands alone.
    let lone: Vec<_> = pieces.into_iter().map(|(id, _)| (id, None)).collect();
    relink(doc, &lone, &mut ids);
    sort_track_clips(doc);
    Ok(())
}

pub fn delete_clips(doc: &mut Timeline, clips: &[String], ripple: bool, only: bool) -> Result<(), String> {
    if clips.is_empty() {
        return Err("no clips given".into());
    }
    let mut gone: HashSet<String> = HashSet::new();
    for q in clips {
        let pos = require(doc, q)?;
        if only {
            gone.insert(clip_at(doc, pos).id.clone());
        } else {
            gone.extend(group_of(doc, pos));
        }
    }
    for t in &mut doc.tracks {
        let removed: Vec<(i64, i64)> = t.clips.iter().filter(|c| gone.contains(&c.id)).map(|c| (c.at_ms, c.len_ms())).collect();
        t.clips.retain(|c| !gone.contains(&c.id));
        if ripple && !removed.is_empty() {
            for c in &mut t.clips {
                let shift: i64 = removed.iter().filter(|(at, _)| *at < c.at_ms).map(|(_, len)| len).sum();
                c.at_ms -= shift;
            }
        }
    }
    Ok(())
}

pub fn delete_range(doc: &mut Timeline, from: i64, to: i64, tracks: Option<&[String]>, ripple: bool) -> Result<(), String> {
    let from = from.max(0);
    if to <= from {
        return Err(format!("empty range {from}–{to} ms"));
    }
    let mut ids = Ids::new(doc);
    let mut pieces = Vec::new();
    for ti in track_indices(doc, tracks)? {
        let track_id = doc.tracks[ti].id.clone();
        pieces.extend(carve(&mut doc.tracks[ti].clips, from, to, &track_id, &mut ids));
        if ripple {
            for c in doc.tracks[ti].clips.iter_mut().filter(|c| c.at_ms >= to) {
                c.at_ms -= to - from;
            }
        }
    }
    relink(doc, &pieces, &mut ids);
    Ok(())
}

pub fn set_link(doc: &mut Timeline, clips: &[String], linked: bool) -> Result<(), String> {
    let mut targets = Vec::new();
    for q in clips {
        let id = clip_at(doc, require(doc, q)?).id.clone();
        if !targets.contains(&id) {
            targets.push(id);
        }
    }
    let link = if linked {
        if targets.len() < 2 {
            return Err("linking needs at least two clips".into());
        }
        Some(Ids::new(doc).link("link"))
    } else {
        None
    };
    for c in doc.tracks.iter_mut().flat_map(|t| t.clips.iter_mut()) {
        if targets.contains(&c.id) {
            c.link = link.clone();
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::super::timeline::{apply, apply_in, default_for, describe, normalize, programme_end_ms, BackingSpec, Op, RefSpec};
    use super::*;

    fn spec() -> TakeSpec {
        TakeSpec {
            has_video: true,
            duration_ms: 10_000,
            reference: Some(RefSpec { at_ms: 0, len_ms: Some(10_000), camera: true }),
            backing: vec![BackingSpec { id: "bk1".into(), name: "Guitar".into(), offset_ms: 0, gain: 1.0, muted: false, duration_ms: 10_000 }],
            media: vec![],
        }
    }

    fn doc() -> Timeline {
        default_for(&spec())
    }

    /// `(at, end, src_in)` of every clip of track `t`.
    fn spans(d: &Timeline, t: &str) -> Vec<(i64, i64, i64)> {
        d.tracks.iter().find(|x| x.id == t).unwrap().clips.iter().map(|c| (c.at_ms, c.end_ms(), c.src_in_ms)).collect()
    }

    fn ids(d: &Timeline, t: &str) -> Vec<String> {
        d.tracks.iter().find(|x| x.id == t).unwrap().clips.iter().map(|c| c.id.clone()).collect()
    }

    fn links(d: &Timeline, t: &str) -> Vec<Option<String>> {
        d.tracks.iter().find(|x| x.id == t).unwrap().clips.iter().map(|c| c.link.clone()).collect()
    }

    fn run(d: &Timeline, ops: &[Op]) -> Timeline {
        apply_in(d, ops, &Bounds::from_spec(&spec())).unwrap()
    }

    fn split(at: i64) -> Op {
        Op::SplitAt { at_ms: at, tracks: None, clip: None }
    }

    #[test]
    fn split_every_track_keeps_linked_pairs() {
        let d = run(&doc(), &[split(4_000)]);
        for t in ["v1", "a1", "ref", "b:bk1"] {
            assert_eq!(spans(&d, t), [(0, 4_000, 0), (4_000, 10_000, 4_000)], "{t}");
        }
        // Left halves keep the take link, right halves share a fresh one.
        assert_eq!(links(&d, "v1"), links(&d, "a1"));
        let l = links(&d, "a1");
        assert_eq!(l[0].as_deref(), Some("take"));
        assert!(l[1].is_some() && l[1] != l[0]);
        assert_eq!(links(&d, "ref"), [None, None], "unlinked clips stay unlinked");
        // Ids are unique and the originals keep theirs.
        assert_eq!(ids(&d, "a1")[0], "a1:c");
        let all: HashSet<_> = d.tracks.iter().flat_map(|t| &t.clips).map(|c| c.id.clone()).collect();
        assert_eq!(all.len(), 8);
    }

    #[test]
    fn split_on_an_edge_or_outside_is_a_no_op() {
        let d = doc();
        assert_eq!(run(&d, &[split(0)]), normalize(d.clone()));
        assert_eq!(run(&d, &[split(10_000)]), normalize(d.clone()));
        let twice = run(&d, &[split(4_000), split(4_000)]);
        assert_eq!(spans(&twice, "a1").len(), 2);
        // A named clip: its link group only; a time outside it is an error.
        let one = run(&d, &[Op::SplitAt { at_ms: 3_000, tracks: None, clip: Some("a1:c".into()) }]);
        assert_eq!((spans(&one, "a1").len(), spans(&one, "v1").len(), spans(&one, "ref").len()), (2, 2, 1));
        let half = run(&d, &[split(5_000)]);
        let left = ids(&half, "a1")[0].clone();
        assert!(apply(&half, &[Op::SplitAt { at_ms: 7_000, tracks: None, clip: Some(left.clone()) }]).is_err());
        assert_eq!(run(&half, &[Op::SplitAt { at_ms: 5_000, tracks: None, clip: Some(left) }]), half, "edge of a named clip");
        // Tracks form: only the named tracks.
        let t = run(&d, &[Op::SplitAt { at_ms: 2_000, tracks: Some(vec!["Guitar".into()]), clip: None }]);
        assert_eq!((spans(&t, "b:bk1").len(), spans(&t, "a1").len()), (2, 1));
    }

    #[test]
    fn trim_clamps_to_neighbours_source_and_min_length() {
        let d = run(&doc(), &[split(4_000), split(6_000)]);
        let mid = ids(&d, "b:bk1")[1].clone();
        // Lift the middle out of the way on the guitar only, then extend.
        let d = run(&d, &[Op::TrimClip { clip: mid.clone(), edge: Edge::End, to_ms: 5_000, ripple: false }]);
        assert_eq!(spans(&d, "b:bk1")[1], (4_000, 5_000, 4_000));
        // Past the right neighbour → stops at it.
        let e = run(&d, &[Op::TrimClip { clip: mid.clone(), edge: Edge::End, to_ms: 9_000, ripple: false }]);
        assert_eq!(spans(&e, "b:bk1")[1], (4_000, 6_000, 4_000));
        // Start edge past the left neighbour → stops at it.
        let s = run(&d, &[Op::TrimClip { clip: mid.clone(), edge: Edge::Start, to_ms: 1_000, ripple: false }]);
        assert_eq!(spans(&s, "b:bk1")[1], (4_000, 5_000, 4_000), "the left neighbour ends at 4 s");
        // Never below the minimum length.
        let m = run(&d, &[Op::TrimClip { clip: mid.clone(), edge: Edge::End, to_ms: 0, ripple: false }]);
        assert_eq!(spans(&m, "b:bk1")[1], (4_000, 4_000 + MIN_CLIP_MS, 4_000));
        // The source ends at 10 s: the last clip can't grow past it.
        let last = ids(&d, "b:bk1")[2].clone();
        let x = run(&d, &[Op::TrimClip { clip: last, edge: Edge::End, to_ms: 60_000, ripple: false }]);
        assert_eq!(spans(&x, "b:bk1")[2], (6_000, 10_000, 6_000));
        // Unknown clip.
        assert!(apply(&d, &[Op::TrimClip { clip: "nope".into(), edge: Edge::End, to_ms: 1, ripple: false }]).is_err());
    }

    #[test]
    fn trim_moves_linked_clips_and_ripples_their_tracks() {
        let d = run(&doc(), &[split(4_000)]);
        let left = ids(&d, "a1")[0].clone();
        // Ripple-trim the end of the linked left half back to 3 s: video and
        // audio both lose a second, their later halves follow, the guitar
        // (not linked) stays.
        let r = run(&d, &[Op::TrimClip { clip: left.clone(), edge: Edge::End, to_ms: 3_000, ripple: true }]);
        for t in ["v1", "a1"] {
            assert_eq!(spans(&r, t), [(0, 3_000, 0), (3_000, 9_000, 4_000)], "{t}");
        }
        assert_eq!(spans(&r, "b:bk1"), [(0, 4_000, 0), (4_000, 10_000, 4_000)]);
        // Ripple-trim the start of the right half in by 1 s: it stays at
        // 3 s, its content starts 1 s later, nothing after it to move.
        let right = ids(&r, "a1")[1].clone();
        let s = run(&r, &[Op::TrimClip { clip: right, edge: Edge::Start, to_ms: 4_000, ripple: true }]);
        assert_eq!(spans(&s, "a1"), [(0, 3_000, 0), (3_000, 8_000, 5_000)]);
        assert_eq!(spans(&s, "v1"), spans(&s, "a1"));
        // Without ripple, a start trim leaves a gap.
        let g = run(&d, &[Op::TrimClip { clip: ids(&d, "a1")[1].clone(), edge: Edge::Start, to_ms: 5_000, ripple: false }]);
        assert_eq!(spans(&g, "a1"), [(0, 4_000, 0), (5_000, 10_000, 5_000)]);
    }

    #[test]
    fn move_overwrites_what_it_lands_on() {
        let d = run(&doc(), &[split(2_000), split(4_000)]);
        // The guitar's middle clip [2, 4) → 7 s: it cuts [7, 9) out of the
        // last clip, which splits around it.
        let mid = ids(&d, "b:bk1")[1].clone();
        let m = run(&d, &[Op::MoveClip { clip: mid.clone(), to_ms: 7_000, track: None }]);
        assert_eq!(spans(&m, "b:bk1"), [(0, 2_000, 0), (4_000, 7_000, 4_000), (7_000, 9_000, 2_000), (9_000, 10_000, 9_000)]);
        // Onto another audio track; covering a whole clip removes it.
        let r = run(&d, &[Op::MoveClip { clip: mid.clone(), to_ms: 0, track: Some("ref".into()) }]);
        assert_eq!(spans(&r, "ref"), [(0, 2_000, 2_000), (2_000, 4_000, 2_000), (4_000, 10_000, 4_000)]);
        assert_eq!(spans(&r, "b:bk1"), [(0, 2_000, 0), (4_000, 10_000, 4_000)]);
        // Not onto the picture.
        assert!(apply(&d, &[Op::MoveClip { clip: mid, to_ms: 0, track: Some("v1".into()) }]).is_err());
        // Linked clips move together; before 0 the heads are cut.
        let v = run(&d, &[Op::MoveClip { clip: ids(&d, "a1")[1].clone(), to_ms: 8_500, track: None }]);
        assert_eq!(spans(&v, "a1"), [(0, 2_000, 0), (4_000, 8_500, 4_000), (8_500, 10_500, 2_000)]);
        assert_eq!(spans(&v, "v1"), spans(&v, "a1"));
        let early = run(&d, &[Op::MoveClip { clip: ids(&d, "a1")[2].clone(), to_ms: -1_000, track: None }]);
        assert_eq!(spans(&early, "a1")[0], (0, 5_000, 5_000), "head cut, then the rest overwritten");
    }

    #[test]
    fn slip_shifts_the_source_under_a_fixed_window() {
        let d = run(&doc(), &[split(2_000), split(6_000)]);
        let mid = ids(&d, "a1")[1].clone();
        // [2, 6) shows src 2–6 s; slip by +1.5 s → src 3.5–7.5 s, same frame.
        let s = run(&d, &[Op::SlipClip { clip: mid.clone(), delta_ms: 1_500 }]);
        assert_eq!(spans(&s, "a1")[1], (2_000, 6_000, 3_500));
        assert_eq!(spans(&s, "v1"), spans(&s, "a1"), "the linked picture slips too");
        assert_eq!(spans(&s, "b:bk1"), spans(&d, "b:bk1"), "unlinked tracks untouched");
        // Clamped to the source: the take is 10 s → at most +4 s, at least -2 s.
        let far = run(&d, &[Op::SlipClip { clip: mid.clone(), delta_ms: 60_000 }]);
        assert_eq!(spans(&far, "a1")[1], (2_000, 6_000, 6_000));
        let back = run(&d, &[Op::SlipClip { clip: mid.clone(), delta_ms: -60_000 }]);
        assert_eq!(spans(&back, "a1")[1], (2_000, 6_000, 0));
        // A clip already showing the end of its source can't slip later.
        let g = ids(&d, "b:bk1")[2].clone();
        let gs = run(&d, &[Op::SlipClip { clip: g, delta_ms: 1_000 }]);
        assert_eq!(spans(&gs, "b:bk1")[2], (6_000, 10_000, 6_000), "already at the source's end");
        // Zero / unknown.
        assert_eq!(run(&d, &[Op::SlipClip { clip: mid, delta_ms: 0 }]), d);
        assert!(apply(&d, &[Op::SlipClip { clip: "nope".into(), delta_ms: 5 }]).is_err());
        // Without known bounds, only the source's start limits a slip.
        let u = apply(&d, &[Op::SlipClip { clip: ids(&d, "a1")[0].clone(), delta_ms: -500 }]).unwrap();
        assert_eq!(spans(&u, "a1")[0], (0, 2_000, 0));
    }

    #[test]
    fn slip_clamps_to_the_tightest_member() {
        // Reference only 8 s long, linked to the take's sound (10 s).
        let mut s = spec();
        s.reference = Some(RefSpec { at_ms: 0, len_ms: Some(8_000), camera: true });
        let d0 = default_for(&s);
        let b = Bounds::from_spec(&s);
        let d = apply_in(&d0, &[Op::TrimClip { clip: "ref#1".into(), edge: Edge::End, to_ms: 4_000, ripple: false }], &b).unwrap();
        let d = apply_in(&d, &[Op::TrimClip { clip: "a1:c".into(), edge: Edge::End, to_ms: 4_000, ripple: false }], &b).unwrap();
        let r = ids(&d, "ref")[0].clone();
        let d = apply_in(&d, &[Op::SetLink { clips: vec![r.clone(), "a1:c".into()], linked: true }], &b).unwrap();
        let out = apply_in(&d, &[Op::SlipClip { clip: "a1:c".into(), delta_ms: 9_000 }], &b).unwrap();
        // ref: src 0–4 in an 8 s file → +4 s max; the take would allow +6 s.
        assert_eq!(spans(&out, "ref")[0], (0, 4_000, 4_000));
        assert_eq!(spans(&out, "a1")[0], (0, 4_000, 4_000));
    }

    #[test]
    fn unlink_then_move_only_moves_one() {
        let d = run(&doc(), &[Op::SetLink { clips: vec!["a1:c".into()], linked: false }]);
        assert_eq!(links(&d, "a1"), [None]);
        assert_eq!(links(&d, "v1"), [None], "a lone link is dropped");
        let m = run(&d, &[Op::MoveClip { clip: "a1:c".into(), to_ms: 500, track: None }]);
        assert_eq!(spans(&m, "a1"), [(500, 10_500, 0)]);
        assert_eq!(spans(&m, "v1"), [(0, 10_000, 0)]);
        // Re-link: they move together again.
        let l = run(&m, &[Op::SetLink { clips: vec!["a1:c".into(), "v1:c".into()], linked: true }]);
        let n = run(&l, &[Op::MoveClip { clip: "v1:c".into(), to_ms: 1_000, track: None }]);
        assert_eq!((spans(&n, "v1")[0].0, spans(&n, "a1")[0].0), (1_000, 1_500));
        assert!(apply(&d, &[Op::SetLink { clips: vec!["a1:c".into()], linked: true }]).is_err());
    }

    #[test]
    fn delete_lift_and_ripple() {
        let d = run(&doc(), &[split(3_000), split(5_000)]);
        let mid = ids(&d, "a1")[1].clone();
        let lift = run(&d, &[Op::DeleteClips { clips: vec![mid.clone()], ripple: false, only: false }]);
        assert_eq!(spans(&lift, "a1"), [(0, 3_000, 0), (5_000, 10_000, 5_000)]);
        assert_eq!(spans(&lift, "v1"), spans(&lift, "a1"), "the linked picture goes too");
        assert_eq!(spans(&lift, "b:bk1").len(), 3, "other tracks untouched");
        let rip = run(&d, &[Op::DeleteClips { clips: vec![mid.clone()], ripple: true, only: false }]);
        assert_eq!(spans(&rip, "a1"), [(0, 3_000, 0), (3_000, 8_000, 5_000)]);
        assert_eq!(spans(&rip, "v1"), spans(&rip, "a1"));
        assert_eq!(spans(&rip, "b:bk1")[2], (5_000, 10_000, 5_000), "unaffected track keeps its place");
        let only = run(&d, &[Op::DeleteClips { clips: vec![mid], ripple: false, only: true }]);
        assert_eq!((spans(&only, "a1").len(), spans(&only, "v1").len()), (2, 3));
        assert!(apply(&d, &[Op::DeleteClips { clips: vec!["x".into()], ripple: false, only: false }]).is_err());
        // `<track>#<n>` addressing.
        let n = run(&d, &[Op::DeleteClips { clips: vec!["Guitar#3".into()], ripple: false, only: false }]);
        assert_eq!(spans(&n, "b:bk1").len(), 2);
    }

    #[test]
    fn delete_range_spanning_several_clips() {
        let d = run(&doc(), &[split(2_000), split(4_000), split(6_000)]);
        // Cut 3–7 s out of everything and close the gap.
        let r = run(&d, &[Op::DeleteRange { from_ms: 3_000, to_ms: 7_000, tracks: None, ripple: true }]);
        for t in ["v1", "a1", "ref", "b:bk1"] {
            assert_eq!(spans(&r, t), [(0, 2_000, 0), (2_000, 3_000, 2_000), (3_000, 6_000, 7_000)], "{t}");
        }
        assert_eq!(links(&r, "v1"), links(&r, "a1"), "picture and sound stay paired");
        assert_eq!(programme_end_ms(&r, 10_000), 6_000);
        // A lift on one track only leaves the gap and the rest alone.
        let l = run(&doc(), &[Op::DeleteRange { from_ms: 1_000, to_ms: 2_500, tracks: Some(vec!["a1".into()]), ripple: false }]);
        assert_eq!(spans(&l, "a1"), [(0, 1_000, 0), (2_500, 10_000, 2_500)]);
        assert_eq!(spans(&l, "v1"), [(0, 10_000, 0)]);
        assert_eq!(links(&l, "a1"), [Some("take".to_string()), None], "the right piece stands alone");
        assert!(apply(&doc(), &[Op::DeleteRange { from_ms: 5, to_ms: 5, tracks: None, ripple: false }]).is_err());
    }

    #[test]
    fn place_track_shifts_every_clip() {
        let d = run(&doc(), &[split(4_000)]);
        let p = run(&d, &[Op::PlaceTrack { track: "Guitar".into(), offset_ms: 1_000 }]);
        assert_eq!(spans(&p, "b:bk1"), [(1_000, 5_000, 0), (5_000, 11_000, 4_000)]);
        let n = run(&p, &[Op::PlaceTrack { track: "Guitar".into(), offset_ms: -5_000 }]);
        assert_eq!(spans(&n, "b:bk1"), [(0, 5_000, 5_000)], "first clip gone, second lost its head");
    }

    #[test]
    fn legacy_doc_without_ids_and_overlaps_is_repaired() {
        let mut v = serde_json::to_value(doc()).unwrap();
        for t in v["tracks"].as_array_mut().unwrap() {
            for c in t["clips"].as_array_mut().unwrap() {
                c.as_object_mut().unwrap().remove("id");
            }
        }
        let back: Timeline = serde_json::from_value(v).unwrap();
        let n = normalize(back);
        assert_eq!(ids(&n, "a1"), ["a1:c1"]);
        assert_eq!(ids(&n, "b:bk1"), ["b:bk1:c1"]);
        // Overlapping clips on a track: the later one loses its head.
        let mut o = doc();
        let mut extra = o.tracks[1].clips[0].clone();
        extra.id = "a1:c".into(); // duplicate id too
        extra.at_ms = 9_000;
        extra.src_in_ms = 0;
        extra.src_out_ms = 3_000;
        o.tracks[1].clips.push(extra);
        let n = normalize(o);
        assert_eq!(spans(&n, "a1"), [(0, 10_000, 0), (10_000, 12_000, 1_000)]);
        assert_eq!(ids(&n, "a1"), ["a1:c", "a1:c1"]);
        assert_eq!(n.tracks[0].kind, TrackKind::Video);
    }

    #[test]
    fn ops_parse_from_json_and_find_clips() {
        let ops: Vec<Op> = serde_json::from_str(
            r#"[{"op":"split_at","at_ms":100},{"op":"trim_clip","clip":"a1:c","edge":"end","to_ms":50,"ripple":true},
                {"op":"move_clip","clip":"a1#1","to_ms":0,"track":"a1"},{"op":"delete_clips","clips":["a1#2"]},
                {"op":"delete_range","from_ms":10,"to_ms":20},{"op":"set_link","clips":["a1:c","v1:c"],"linked":true}]"#,
        )
        .unwrap();
        assert_eq!(ops.len(), 6);
        assert!(matches!(ops[1], Op::TrimClip { edge: Edge::End, ripple: true, .. }));
        let d = doc();
        assert_eq!(find_clip(&d, "a1:c"), Some((1, 0)));
        assert_eq!(find_clip(&d, "Guitar#1"), Some((3, 0)));
        assert_eq!(find_clip(&d, "a1#2"), None);
        let s = describe(&run(&d, &[split(4_000)]));
        assert!(s.contains("#2 [a1:c1] 4.000s–10.000s ← src 4.000s–10.000s, linked (take~1)"), "{s}");
    }

    #[test]
    fn reconcile_keeps_an_emptied_backing_track() {
        let d = run(&doc(), &[Op::DeleteClips { clips: vec!["Guitar#1".into()], ripple: false, only: false }]);
        let mut r = d.clone();
        assert!(!super::super::timeline::reconcile(&mut r, &spec()), "nothing re-added");
        assert!(spans(&r, "b:bk1").is_empty());
    }
}
