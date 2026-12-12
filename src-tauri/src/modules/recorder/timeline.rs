//! Non-destructive timeline of a take — the document behind the take editor.
//!
//! One versioned JSON document per take (`recording_timelines` in
//! `recorder.sqlite`): tracks of clips that point into the take's media pool
//! (the take file itself, its reference-mic sidecar, its backing lanes in
//! `recording_tracks`), plus a mixer (gain in dB, pan, mute, solo per track and
//! a master). Nothing here ever touches a media file; "Render" turns the
//! document into a NEW take through ffmpeg (see `render.rs`).
//!
//! No migration: a take without a stored row gets [`default_for`] built on the
//! fly — it opens looking and sounding exactly like the old player (take audio
//! at unity, reference muted, backing lanes at their gain / mute / offset). A
//! row is written only on the first edit.
//!
//! One source of truth for the backing lanes (`recording_tracks`):
//! * while no row exists the lanes ARE the mix — the default is derived from
//!   them on every read;
//! * once a row exists the document is authoritative for level, mute, name and
//!   position. Every write mirrors those fields back into the lane rows
//!   ([`mirror_into_rows`]; gain clamped to the rows' 0..1 range) so readers
//!   that only know the rows (crop copies, the session strip) stay close, and
//!   every lane read overlays the exact values from the document
//!   ([`overlay_backing`]); lane edits from the old surfaces
//!   (`recorder_track_update`, the `record_tracks` tool) are routed into the
//!   document ([`ops_for_lane_patch`]);
//! * destructive file edits that move the take's clock (trim, A/V shift)
//!   rebase the stored document ([`retrim_source`], [`rebase_source`]) in the
//!   same step that already shifts the lane rows and `ref_offset_ms`;
//! * lanes added / removed after the document was written are picked up on
//!   read by [`reconcile`].
//!
//! Phase 2 (clip editing): a track holds any number of clips with gaps
//! between them — split, trim, move, delete, link (`timeline_clips.rs`).
//! Invariants [`normalize`] guarantees per track: clips sorted by `at_ms`, no
//! two overlapping, every clip at least 1 ms long, clip ids unique across the
//! document, a link shared by at least two clips (a lone link is dropped).

use serde::{Deserialize, Serialize};

/// Document format version.
pub const VERSION: u32 = 1;
/// Fader range, dB. The bottom of the range is −∞ (silence), like a DAW fader.
pub const GAIN_DB_MIN: f64 = -60.0;
pub const GAIN_DB_MAX: f64 = 12.0;
/// Source length used when a file's duration is unknown: "to the end".
pub const UNBOUNDED_MS: i64 = 86_400_000;
/// Longest track name kept.
const NAME_MAX: usize = 80;

/// Track / clip ids of the default document.
pub const VIDEO_TRACK: &str = "v1";
pub const AUDIO_TRACK: &str = "a1";
pub const REF_TRACK: &str = "ref";
const TAKE_LINK: &str = "take";

// -------------------- model --------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Timeline {
    pub version: u32,
    pub master: Master,
    pub tracks: Vec<Track>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Master {
    pub gain_db: f64,
    pub muted: bool,
}

impl Master {
    pub const UNITY: Master = Master { gain_db: 0.0, muted: false };
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TrackKind {
    Video,
    Audio,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Track {
    pub id: String,
    pub kind: TrackKind,
    pub name: String,
    pub gain_db: f64,
    /// −1 (left) … 1 (right); the Web Audio `StereoPannerNode` law.
    pub pan: f64,
    pub muted: bool,
    pub solo: bool,
    pub clips: Vec<Clip>,
    /// Insert chain (audio tracks only; `timeline_fx.rs`) — between the
    /// assembled clips and the fader.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub fx: Vec<super::timeline_fx::TrackFxSlot>,
    /// The whole chain is bypassed (the track plays dry).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub fx_bypass: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SourceKind {
    /// The take's own file (picture and / or audio).
    Take,
    /// The reference-mic sidecar.
    Reference,
    /// A backing lane (`recording_tracks.id`).
    Backing,
    /// A file imported into the take editor (`recording_media.id`).
    Media,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SourceRef {
    pub kind: SourceKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
}

impl SourceRef {
    pub fn take() -> Self {
        Self { kind: SourceKind::Take, id: None }
    }
    pub fn reference() -> Self {
        Self { kind: SourceKind::Reference, id: None }
    }
    pub fn backing(id: &str) -> Self {
        Self { kind: SourceKind::Backing, id: Some(id.to_string()) }
    }
    pub fn media(id: &str) -> Self {
        Self { kind: SourceKind::Media, id: Some(id.to_string()) }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Stream {
    Video,
    Audio,
}

/// A window `[src_in_ms, src_out_ms)` of a source placed at `at_ms` on the
/// timeline.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Clip {
    /// Stable id; a stored document without one gets it in [`normalize`].
    #[serde(default)]
    pub id: String,
    pub source: SourceRef,
    pub stream: Stream,
    pub src_in_ms: i64,
    pub src_out_ms: i64,
    pub at_ms: i64,
    /// Clip level (dB, the fader's range). Audio clips only; a picture has
    /// no level.
    #[serde(default)]
    pub gain_db: f64,
    /// Fade in / out (ms, from the clip's edges). Audio: a LINEAR amplitude
    /// ramp (ffmpeg `afade` curve `tri`; the preview schedules the same
    /// linear ramps). Video: a linear fade from / to black. `normalize`
    /// keeps `fade_in + fade_out <= len`.
    #[serde(default)]
    pub fade_in_ms: i64,
    #[serde(default)]
    pub fade_out_ms: i64,
    /// Clips sharing a link move / cut together (the take's picture + audio).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link: Option<String>,
}

impl Clip {
    pub fn len_ms(&self) -> i64 {
        (self.src_out_ms - self.src_in_ms).max(0)
    }
    pub fn end_ms(&self) -> i64 {
        self.at_ms + self.len_ms()
    }
    /// Where the source's own t = 0 sits on the timeline (may be negative).
    pub fn origin_ms(&self) -> i64 {
        self.at_ms - self.src_in_ms
    }
}

// -------------------- dB helpers --------------------

/// dB → linear. The bottom of the fader range (and anything below / −∞) is
/// silence; NaN counts as unity.
pub fn db_to_linear(db: f64) -> f64 {
    if db.is_nan() {
        return 1.0;
    }
    if db <= GAIN_DB_MIN {
        return 0.0;
    }
    10f64.powf(db.min(GAIN_DB_MAX) / 20.0)
}

/// linear → dB, clamped to the fader range (0 and below → the −∞ floor).
pub fn linear_to_db(gain: f64) -> f64 {
    if !gain.is_finite() {
        return if gain.is_nan() { 0.0 } else if gain > 0.0 { GAIN_DB_MAX } else { GAIN_DB_MIN };
    }
    if gain <= 0.0 {
        return GAIN_DB_MIN;
    }
    clamp_db(20.0 * gain.log10())
}

/// Clamp into the fader range; −∞ is the floor (silence), NaN is unity.
pub fn clamp_db(db: f64) -> f64 {
    if db.is_nan() {
        0.0
    } else {
        db.clamp(GAIN_DB_MIN, GAIN_DB_MAX)
    }
}

fn clamp_pan(pan: f64) -> f64 {
    if pan.is_finite() {
        pan.clamp(-1.0, 1.0)
    } else {
        0.0
    }
}

fn clean_name(name: &str, fallback: &str) -> String {
    let one_line = name.split_whitespace().collect::<Vec<_>>().join(" ");
    let cut: String = one_line.chars().take(NAME_MAX).collect();
    if cut.is_empty() { fallback.to_string() } else { cut }
}

// -------------------- mix policy --------------------

/// Linear gain a track plays at: solo overrides mute exactly like the Stems
/// mixer (any solo → only soloed tracks play, even if muted), times the
/// track fader, times the master (fader + mute). Video tracks carry no sound.
pub fn effective_gain(track: &Track, any_solo: bool, master: &Master) -> f64 {
    if track.kind != TrackKind::Audio || master.muted {
        return 0.0;
    }
    let audible = if any_solo { track.solo } else { !track.muted };
    if !audible {
        return 0.0;
    }
    db_to_linear(track.gain_db) * db_to_linear(master.gain_db)
}

/// Whether any audio track is soloed.
pub fn any_solo(doc: &Timeline) -> bool {
    doc.tracks.iter().any(|t| t.kind == TrackKind::Audio && t.solo)
}

/// Stereo pan matrix: `out_l = ll·in_l + rl·in_r`, `out_r = lr·in_l + rr·in_r`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PanGains {
    pub ll: f64,
    pub rl: f64,
    pub lr: f64,
    pub rr: f64,
}

/// The Web Audio `StereoPannerNode` law for a STEREO input (the preview
/// up-mixes every source to stereo first, like the render's `pan=stereo`):
/// panning left folds the right channel into the left with an equal-power
/// curve and vice versa; centre passes both sides at unity. Render and
/// preview use the same law, so they sound the same.
pub fn pan_gains(pan: f64) -> PanGains {
    use std::f64::consts::FRAC_PI_2;
    let p = clamp_pan(pan);
    if p <= 0.0 {
        let x = p + 1.0;
        PanGains { ll: 1.0, rl: (x * FRAC_PI_2).cos(), lr: 0.0, rr: (x * FRAC_PI_2).sin() }
    } else {
        PanGains { ll: (p * FRAC_PI_2).cos(), rl: 0.0, lr: (p * FRAC_PI_2).sin(), rr: 1.0 }
    }
}

// -------------------- defaults --------------------

/// The reference-mic sidecar as the default document places it.
#[derive(Debug, Clone, PartialEq)]
pub struct RefSpec {
    /// Where the reference's t = 0 sits on the take's timeline (first video
    /// frame + `ref_offset_ms`; an audio take has no picture → just the offset).
    pub at_ms: i64,
    pub len_ms: Option<i64>,
    /// Camera mic (video take) vs. the Mac's mic beside an interface.
    pub camera: bool,
}

/// One backing lane row, as the default document places it.
#[derive(Debug, Clone, PartialEq)]
pub struct BackingSpec {
    pub id: String,
    pub name: String,
    pub offset_ms: i64,
    /// Linear 0..1.
    pub gain: f64,
    pub muted: bool,
    pub duration_ms: i64,
}

/// One imported media file of the take (`recording_media`).
#[derive(Debug, Clone, PartialEq)]
pub struct MediaSpec {
    pub id: String,
    /// 0 = unknown.
    pub duration_ms: i64,
    pub has_video: bool,
    pub has_audio: bool,
}

/// What a take's media pool looks like — everything [`default_for`] and
/// [`reconcile`] need.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct TakeSpec {
    pub has_video: bool,
    pub duration_ms: i64,
    pub reference: Option<RefSpec>,
    pub backing: Vec<BackingSpec>,
    /// Imported files (never get a track of their own on read — they are
    /// placed by the import / `InsertClip`).
    pub media: Vec<MediaSpec>,
}

/// A source placed so its own t = 0 sits at `origin_ms` (a negative origin
/// cuts its head), covering the rest of the source.
fn placed(origin_ms: i64, len_ms: Option<i64>) -> (i64, i64, i64) {
    let len = len_ms.filter(|l| *l > 0).unwrap_or(UNBOUNDED_MS);
    let src_in = (-origin_ms).clamp(0, len);
    (src_in, len, origin_ms.max(0))
}

fn audio_track(id: &str, name: &str, gain_db: f64, muted: bool, clip: Clip) -> Track {
    Track {
        id: id.into(),
        kind: TrackKind::Audio,
        name: name.into(),
        gain_db,
        pan: 0.0,
        muted,
        solo: false,
        clips: vec![clip],
        fx: Vec::new(),
        fx_bypass: false,
    }
}

fn clip(id: &str, source: SourceRef, stream: Stream, origin_ms: i64, len_ms: Option<i64>, link: Option<&str>) -> Clip {
    let (src_in_ms, src_out_ms, at_ms) = placed(origin_ms, len_ms);
    Clip {
        id: id.into(),
        source,
        stream,
        src_in_ms,
        src_out_ms,
        at_ms,
        gain_db: 0.0,
        fade_in_ms: 0,
        fade_out_ms: 0,
        link: link.map(str::to_string),
    }
}

pub fn backing_track_id(lane_id: &str) -> String {
    format!("b:{lane_id}")
}

fn backing_track(b: &BackingSpec) -> Track {
    let id = backing_track_id(&b.id);
    let c = clip(
        &format!("{id}:c"),
        SourceRef::backing(&b.id),
        Stream::Audio,
        b.offset_ms,
        (b.duration_ms > 0).then_some(b.duration_ms),
        None,
    );
    audio_track(&id, &clean_name(&b.name, "Backing"), linear_to_db(b.gain), b.muted, c)
}

fn reference_track(r: &RefSpec) -> Track {
    let c = clip(&format!("{REF_TRACK}:c"), SourceRef::reference(), Stream::Audio, r.at_ms, r.len_ms, None);
    // Muted: the old player never played the reference — it is there to look at.
    audio_track(REF_TRACK, if r.camera { "Camera mic" } else { "Reference mic" }, 0.0, true, c)
}

/// The document a take opens with before its first edit: V1 (picture) + A1
/// (the take's audio, linked) for a video take, A1 alone for an audio take,
/// the reference as a muted track, one track per backing lane at its gain /
/// mute / offset.
pub fn default_for(spec: &TakeSpec) -> Timeline {
    let take_len = (spec.duration_ms > 0).then_some(spec.duration_ms);
    let mut tracks = Vec::new();
    if spec.has_video {
        tracks.push(Track {
            id: VIDEO_TRACK.into(),
            kind: TrackKind::Video,
            name: "Video".into(),
            gain_db: 0.0,
            pan: 0.0,
            muted: false,
            solo: false,
            clips: vec![clip("v1:c", SourceRef::take(), Stream::Video, 0, take_len, Some(TAKE_LINK))],
            fx: Vec::new(),
            fx_bypass: false,
        });
    }
    let link = spec.has_video.then_some(TAKE_LINK);
    tracks.push(audio_track(
        AUDIO_TRACK,
        "Audio",
        0.0,
        false,
        clip("a1:c", SourceRef::take(), Stream::Audio, 0, take_len, link),
    ));
    if let Some(r) = &spec.reference {
        tracks.push(reference_track(r));
    }
    tracks.extend(spec.backing.iter().map(backing_track));
    Timeline { version: VERSION, master: Master::UNITY, tracks }
}

// -------------------- normalize --------------------

/// Bring any document (stored, from the UI, from undo) into bounds: gains in
/// the fader range, pan −1..1, non-negative times, `src_out ≥ src_in`, fades
/// within their clip, one-line names, unique track ids, clips on the matching
/// stream of their track.
pub fn normalize(mut doc: Timeline) -> Timeline {
    doc.version = VERSION;
    doc.master.gain_db = clamp_db(doc.master.gain_db);
    let mut seen = std::collections::HashSet::new();
    doc.tracks.retain(|t| !t.id.trim().is_empty() && seen.insert(t.id.clone()));
    for t in &mut doc.tracks {
        t.gain_db = clamp_db(t.gain_db);
        t.pan = clamp_pan(t.pan);
        let fallback = if t.kind == TrackKind::Video { "Video" } else { "Audio" };
        t.name = clean_name(&t.name, fallback);
        let want = if t.kind == TrackKind::Video { Stream::Video } else { Stream::Audio };
        t.clips.retain(|c| c.stream == want);
        if t.kind == TrackKind::Video {
            // A picture has no level of its own.
            t.gain_db = 0.0;
            t.pan = 0.0;
            t.solo = false;
        }
        super::timeline_fx::normalize_fx(t);
        for c in &mut t.clips {
            c.src_in_ms = c.src_in_ms.clamp(0, UNBOUNDED_MS);
            c.src_out_ms = c.src_out_ms.clamp(c.src_in_ms, UNBOUNDED_MS);
            c.at_ms = c.at_ms.clamp(0, UNBOUNDED_MS);
            c.gain_db = clamp_db(c.gain_db);
        }
        // Sorted, no overlaps: a clip that starts inside the one before it
        // loses its head (the earlier clip wins — ops resolve overlaps
        // their own way before this; this only repairs malformed input).
        t.clips.retain(|c| c.len_ms() > 0);
        t.clips.sort_by_key(|c| c.at_ms);
        let mut end = i64::MIN;
        for c in &mut t.clips {
            if c.at_ms < end {
                let cut = end - c.at_ms;
                c.src_in_ms = (c.src_in_ms + cut).min(c.src_out_ms);
                c.at_ms = end;
            }
            end = end.max(c.end_ms());
        }
        t.clips.retain(|c| c.len_ms() > 0);
        for c in &mut t.clips {
            let len = c.len_ms();
            c.fade_in_ms = c.fade_in_ms.clamp(0, len);
            c.fade_out_ms = c.fade_out_ms.clamp(0, len - c.fade_in_ms);
        }
    }
    // Picture tracks first (the stack, top first), then the sound — the lane
    // order the editor draws and the order `AddTrack` / `MoveTrack` index.
    doc.tracks.sort_by_key(|t| t.kind != TrackKind::Video);
    // Unique clip ids (a stored document from before ids, or a duplicate).
    let mut ids = std::collections::HashSet::new();
    let mut missing = Vec::new();
    for (ti, t) in doc.tracks.iter().enumerate() {
        for (ci, c) in t.clips.iter().enumerate() {
            if c.id.trim().is_empty() || !ids.insert(c.id.clone()) {
                missing.push((ti, ci));
            }
        }
    }
    for (ti, ci) in missing {
        let id = fresh_clip_id(&ids, &doc.tracks[ti].id);
        ids.insert(id.clone());
        doc.tracks[ti].clips[ci].id = id;
    }
    // A link shared by nothing else links nothing.
    let mut count: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    for c in doc.tracks.iter().flat_map(|t| &t.clips) {
        if let Some(l) = &c.link {
            *count.entry(l.clone()).or_default() += 1;
        }
    }
    for c in doc.tracks.iter_mut().flat_map(|t| t.clips.iter_mut()) {
        if c.link.as_ref().is_some_and(|l| l.trim().is_empty() || count.get(l).copied().unwrap_or(0) < 2) {
            c.link = None;
        }
    }
    doc
}

/// First `<track>:c<n>` not in `used`.
pub fn fresh_clip_id(used: &std::collections::HashSet<String>, track_id: &str) -> String {
    (1..)
        .map(|n| format!("{track_id}:c{n}"))
        .find(|id| !used.contains(id))
        .unwrap_or_default()
}

/// Where the programme ends (ms): the end of the take's own clips (picture
/// or sound) and of imported media placed on purpose — the spine a take is
/// about; backing lanes are often far longer than the take, and the old
/// player / "Export mix" always stopped with it. A document with none of
/// those ends with its last clip of known length. `take_len_ms` (> 0) caps
/// take clips whose length is unknown.
pub fn programme_end_ms(doc: &Timeline, take_len_ms: i64) -> i64 {
    let clips = || doc.tracks.iter().flat_map(|t| &t.clips);
    let spine_end = |c: &Clip| {
        if c.source.kind != SourceKind::Take {
            return c.end_ms();
        }
        let out = if take_len_ms > 0 { c.src_out_ms.min(take_len_ms) } else { c.src_out_ms };
        c.at_ms + (out - c.src_in_ms).max(0)
    };
    clips()
        .filter(|c| match c.source.kind {
            SourceKind::Take => take_len_ms > 0 || c.src_out_ms < UNBOUNDED_MS,
            SourceKind::Media => c.src_out_ms < UNBOUNDED_MS,
            _ => false,
        })
        .map(spine_end)
        .max()
        .or_else(|| clips().filter(|c| c.src_out_ms < UNBOUNDED_MS).map(Clip::end_ms).max())
        .unwrap_or(0)
}

// -------------------- ops --------------------

/// One edit: the mixer, placing a track, and clip editing (split / trim /
/// move / delete / link — `timeline_clips.rs`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum Op {
    SetTrack {
        /// Track id, or its name (exact, then a fragment; case ignored).
        track: String,
        #[serde(default)]
        gain_db: Option<f64>,
        #[serde(default)]
        pan: Option<f64>,
        #[serde(default)]
        muted: Option<bool>,
        #[serde(default)]
        solo: Option<bool>,
        #[serde(default)]
        name: Option<String>,
    },
    SetMaster {
        #[serde(default)]
        gain_db: Option<f64>,
        #[serde(default)]
        muted: Option<bool>,
    },
    /// Shift every clip of the track by the same amount so the FIRST clip's
    /// source t = 0 sits at `offset_ms` (negative = the source starts
    /// part-way in). Clips keep their length; a clip pushed before the
    /// timeline's start loses its head (gone entirely when it ends before
    /// 0), and a first clip whose head the timeline's start cut gets it
    /// back as it moves later.
    PlaceTrack { track: String, offset_ms: i64 },
    /// Razor at `at_ms`: the clip `clip` (+ its link group), else the clips
    /// of `tracks`, else every track. On an edge: no-op.
    SplitAt {
        at_ms: i64,
        #[serde(default)]
        tracks: Option<Vec<String>>,
        #[serde(default)]
        clip: Option<String>,
    },
    /// Move one edge of `clip` (and its linked clips) to timeline `to_ms`,
    /// clamped to the source, [`super::timeline_clips::MIN_CLIP_MS`] and the
    /// neighbours. `ripple`: later clips on the affected tracks follow.
    TrimClip {
        clip: String,
        edge: Edge,
        to_ms: i64,
        #[serde(default)]
        ripple: bool,
    },
    /// Move `clip` (and its link group, by the same delta) to start at
    /// `to_ms`, optionally onto another `track` of the same kind. Overwrite:
    /// whatever it lands on is trimmed / split / removed.
    MoveClip {
        clip: String,
        to_ms: i64,
        #[serde(default)]
        track: Option<String>,
    },
    /// Slip: shift `clip`'s source window (and its linked clips') by
    /// `delta_ms` under a fixed timeline window, clamped to the sources.
    SlipClip { clip: String, delta_ms: i64 },
    /// Lift (leave gaps) or `ripple`-delete (close them on the affected
    /// tracks). Linked clips go too unless `only`.
    DeleteClips {
        clips: Vec<String>,
        #[serde(default)]
        ripple: bool,
        #[serde(default)]
        only: bool,
    },
    /// Cut `[from_ms, to_ms)` out of `tracks` (default: every track);
    /// `ripple` closes the gap.
    DeleteRange {
        from_ms: i64,
        to_ms: i64,
        #[serde(default)]
        tracks: Option<Vec<String>>,
        #[serde(default)]
        ripple: bool,
    },
    /// Link `clips` into one group (`linked`), or unlink each of them.
    SetLink { clips: Vec<String>, linked: bool },
    /// Clip level and fades (Phase 3). `linked`: the whole link group
    /// (fades reach every member — video fades from / to black; the level
    /// only reaches audio clips). A fade is clamped so in + out fit the clip.
    SetClip {
        clip: String,
        #[serde(default)]
        gain_db: Option<f64>,
        #[serde(default)]
        fade_in_ms: Option<i64>,
        #[serde(default)]
        fade_out_ms: Option<i64>,
        #[serde(default)]
        linked: bool,
    },
    /// A new empty track (`v<n>` / `a<n>`). `index` = position among the
    /// tracks of its kind (0 = top); default: a picture goes on top of the
    /// stack, a sound track at the bottom.
    AddTrack {
        kind: TrackKind,
        #[serde(default)]
        name: Option<String>,
        #[serde(default)]
        index: Option<usize>,
    },
    /// Remove a track you added, with its clips (the take's own tracks, the
    /// reference and backing tracks stay — mute them or delete their clips).
    RemoveTrack { track: String },
    /// Move a track to position `to_index` among the tracks of its kind
    /// (pictures: 0 = on top of the stack).
    MoveTrack { track: String, to_index: usize },
    /// Place a window of `source` (whole by default) on `track` at `at_ms`,
    /// overwriting what is there. `linked_track` (the other kind) also gets
    /// the source's other stream, linked (a video file's picture + sound).
    InsertClip {
        track: String,
        source: SourceRef,
        at_ms: i64,
        #[serde(default)]
        src_in_ms: Option<i64>,
        #[serde(default)]
        src_out_ms: Option<i64>,
        #[serde(default)]
        linked_track: Option<String>,
    },
    /// Copy `clips` (+ their link groups unless `only`) so the earliest copy
    /// starts at `at_ms`, keeping their spacing and tracks (copies from the
    /// first clip's track go to `track` when given); overwrites. Copies
    /// keep level and fades; copied link groups get fresh links.
    DuplicateClips {
        clips: Vec<String>,
        at_ms: i64,
        #[serde(default)]
        track: Option<String>,
        #[serde(default)]
        only: bool,
    },
    /// Insert `plugin` into `track`'s chain at `index` (default: last).
    /// `key`: the slot key to use (the UI's optimistic copy), when free.
    AddTrackFx {
        track: String,
        plugin: super::timeline_fx::FxPlugin,
        #[serde(default)]
        index: Option<usize>,
        #[serde(default)]
        key: Option<String>,
    },
    /// Slots are named by key, 1-based position or name fragment.
    RemoveTrackFx { track: String, slot: String },
    MoveTrackFx { track: String, slot: String, to_index: usize },
    /// Bypass one slot and / or point it at a stored state blob (SHA-256).
    SetTrackFx {
        track: String,
        slot: String,
        #[serde(default)]
        bypass: Option<bool>,
        #[serde(default)]
        state: Option<String>,
    },
    /// Bypass / re-enable the whole chain.
    BypassTrackFx { track: String, on: bool },
}

/// Which edge of a clip a trim moves.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Edge {
    Start,
    End,
}

/// Index of the track `query` names: its id, then its 1-based position, then
/// its name (exact, then a fragment; case ignored).
pub fn find_track(doc: &Timeline, query: &str) -> Option<usize> {
    let q = query.trim();
    if q.is_empty() {
        return None;
    }
    if let Some(i) = doc.tracks.iter().position(|t| t.id == q) {
        return Some(i);
    }
    if let Ok(n) = q.parse::<usize>() {
        return (1..=doc.tracks.len()).contains(&n).then(|| n - 1);
    }
    let lower = q.to_lowercase();
    doc.tracks
        .iter()
        .position(|t| t.name.to_lowercase() == lower)
        .or_else(|| doc.tracks.iter().position(|t| t.name.to_lowercase().contains(&lower)))
}

/// [`Op::PlaceTrack`]: shift every clip by the delta that puts the first
/// clip's source t = 0 at `origin_ms`.
fn place_track(clips: &mut [Clip], origin_ms: i64) {
    let Some(first) = clips.first() else { return };
    let delta = origin_ms - first.origin_ms();
    for (i, c) in clips.iter_mut().enumerate() {
        if i == 0 && c.at_ms == 0 && delta > 0 {
            // A head the timeline's start cut comes back first.
            let restore = c.src_in_ms.min(delta);
            c.src_in_ms -= restore;
            c.at_ms = delta - restore;
        } else {
            c.at_ms += delta;
            clamp_to_zero(c);
        }
    }
}

#[cfg(test)]
/// Apply `ops` in order with no knowledge of the sources' lengths (a trim
/// may then extend a clip up to "unbounded"); the result is normalized.
pub fn apply(doc: &Timeline, ops: &[Op]) -> Result<Timeline, String> {
    apply_in(doc, ops, &super::timeline_clips::Bounds::default())
}

/// Apply `ops` in order, clamping trims to the sources' lengths in
/// `bounds`; every op sees a normalized document, so is the result.
pub fn apply_in(doc: &Timeline, ops: &[Op], bounds: &super::timeline_clips::Bounds) -> Result<Timeline, String> {
    use super::timeline_clips as tc;
    use super::timeline_tracks as tt;
    let mut doc = normalize(doc.clone());
    for op in ops {
        match op {
            Op::SetTrack { track, gain_db, pan, muted, solo, name } => {
                let i = find_track(&doc, track).ok_or_else(|| format!("no track matching \"{track}\""))?;
                let t = &mut doc.tracks[i];
                let audio = t.kind == TrackKind::Audio;
                if (gain_db.is_some() || pan.is_some() || muted.is_some() || solo.is_some()) && !audio {
                    return Err(format!("\"{}\" is a video track — it has no level, pan, mute or solo", t.name));
                }
                if let Some(g) = gain_db {
                    t.gain_db = clamp_db(*g);
                }
                if let Some(p) = pan {
                    t.pan = clamp_pan(*p);
                }
                if let Some(m) = muted {
                    t.muted = *m;
                }
                if let Some(s) = solo {
                    t.solo = *s;
                }
                if let Some(n) = name {
                    t.name = clean_name(n, &t.name.clone());
                }
            }
            Op::SetMaster { gain_db, muted } => {
                if let Some(g) = gain_db {
                    doc.master.gain_db = clamp_db(*g);
                }
                if let Some(m) = muted {
                    doc.master.muted = *m;
                }
            }
            Op::PlaceTrack { track, offset_ms } => {
                let i = find_track(&doc, track).ok_or_else(|| format!("no track matching \"{track}\""))?;
                place_track(&mut doc.tracks[i].clips, *offset_ms);
            }
            Op::SplitAt { at_ms, tracks, clip } => tc::split_at(&mut doc, *at_ms, tracks.as_deref(), clip.as_deref())?,
            Op::TrimClip { clip, edge, to_ms, ripple } => tc::trim_clip(&mut doc, clip, *edge, *to_ms, *ripple, bounds)?,
            Op::MoveClip { clip, to_ms, track } => tc::move_clip(&mut doc, clip, *to_ms, track.as_deref())?,
            Op::SlipClip { clip, delta_ms } => tc::slip_clip(&mut doc, clip, *delta_ms, bounds)?,
            Op::DeleteClips { clips, ripple, only } => tc::delete_clips(&mut doc, clips, *ripple, *only)?,
            Op::DeleteRange { from_ms, to_ms, tracks, ripple } => {
                tc::delete_range(&mut doc, *from_ms, *to_ms, tracks.as_deref(), *ripple)?
            }
            Op::SetLink { clips, linked } => tc::set_link(&mut doc, clips, *linked)?,
            Op::SetClip { clip, gain_db, fade_in_ms, fade_out_ms, linked } => {
                tt::set_clip(&mut doc, clip, *gain_db, *fade_in_ms, *fade_out_ms, *linked)?
            }
            Op::AddTrack { kind, name, index } => {
                tt::add_track(&mut doc, *kind, name.as_deref(), *index);
            }
            Op::RemoveTrack { track } => tt::remove_track(&mut doc, track)?,
            Op::MoveTrack { track, to_index } => tt::move_track(&mut doc, track, *to_index)?,
            Op::InsertClip { track, source, at_ms, src_in_ms, src_out_ms, linked_track } => tt::insert_clip(
                &mut doc,
                &tt::Placement { track, source, at_ms: *at_ms, src_in_ms: *src_in_ms, src_out_ms: *src_out_ms, linked_track: linked_track.as_deref() },
                bounds,
            )?,
            Op::DuplicateClips { clips, at_ms, track, only } => {
                tt::duplicate_clips(&mut doc, clips, *at_ms, track.as_deref(), *only)?
            }
            Op::AddTrackFx { track, plugin, index, key } => {
                super::timeline_fx::add_fx(&mut doc, track, plugin, *index, key.as_deref())?;
            }
            Op::RemoveTrackFx { track, slot } => super::timeline_fx::remove_fx(&mut doc, track, slot)?,
            Op::MoveTrackFx { track, slot, to_index } => super::timeline_fx::move_fx(&mut doc, track, slot, *to_index)?,
            Op::SetTrackFx { track, slot, bypass, state } => {
                super::timeline_fx::set_fx(&mut doc, track, slot, *bypass, state.as_deref())?
            }
            Op::BypassTrackFx { track, on } => super::timeline_fx::bypass_chain(&mut doc, track, *on)?,
        }
        doc = normalize(doc);
    }
    Ok(doc)
}

// -------------------- rebasing after destructive file edits --------------------

fn same_source(a: &SourceRef, b: &SourceRef) -> bool {
    a.kind == b.kind && (a.kind == SourceKind::Take || a.kind == SourceKind::Reference || a.id == b.id)
}

/// Pull a clip that slid before the timeline's start back to 0 by cutting
/// its head.
pub(super) fn clamp_to_zero(c: &mut Clip) {
    if c.at_ms < 0 {
        c.src_in_ms = (c.src_in_ms - c.at_ms).min(c.src_out_ms);
        c.at_ms = 0;
    }
}

/// Every clip of `source` moves by `delta_ms` on the timeline (the take's
/// clock moved under a source whose own file did not change — backing lanes
/// and the reference after a trim / A/V shift). A clip pushed before 0 loses
/// its head.
pub fn rebase_source(doc: &mut Timeline, source: &SourceRef, delta_ms: i64) {
    if delta_ms == 0 {
        return;
    }
    for c in doc.tracks.iter_mut().flat_map(|t| t.clips.iter_mut()) {
        if same_source(&c.source, source) {
            c.at_ms += delta_ms;
            clamp_to_zero(c);
        }
    }
}

/// The file behind `source` was cut at `cut_ms` (its content now starts
/// there) and is `new_len_ms` long instead of `old_len_ms`. Its clips follow
/// the content: source window and timeline position both move by −`cut_ms`
/// (the caller rebases every other source by the same amount), clipped to
/// the new file. A clip that ran to the end of the old file runs to the end
/// of the new one; a clip left with nothing is dropped.
pub fn retrim_source(doc: &mut Timeline, source: &SourceRef, cut_ms: i64, old_len_ms: i64, new_len_ms: i64) {
    for t in &mut doc.tracks {
        for c in &mut t.clips {
            if !same_source(&c.source, source) {
                continue;
            }
            let to_end = old_len_ms > 0 && c.src_out_ms >= old_len_ms - 1;
            c.at_ms -= cut_ms;
            c.src_in_ms -= cut_ms;
            c.src_out_ms = if to_end { new_len_ms } else { c.src_out_ms - cut_ms };
            if c.src_in_ms < 0 {
                c.at_ms -= c.src_in_ms;
                c.src_in_ms = 0;
            }
            clamp_to_zero(c);
            if new_len_ms > 0 {
                c.src_out_ms = c.src_out_ms.min(new_len_ms);
            }
            c.src_out_ms = c.src_out_ms.max(c.src_in_ms);
        }
        t.clips.retain(|c| !same_source(&c.source, source) || c.len_ms() > 0);
    }
}

// -------------------- pool reconciliation --------------------

/// Bring a stored document in line with the take's media pool: clips whose
/// backing lane / reference is gone are dropped (and a backing track left
/// empty with them), lanes that appeared since get a default track, and so
/// does a reference with no clip. Returns whether anything changed.
pub fn reconcile(doc: &mut Timeline, spec: &TakeSpec) -> bool {
    let has_lane = |id: &Option<String>| spec.backing.iter().any(|b| Some(&b.id) == id.as_ref());
    let mut changed = false;
    for t in &mut doc.tracks {
        let before = t.clips.len();
        t.clips.retain(|c| match c.source.kind {
            SourceKind::Take => true,
            SourceKind::Reference => spec.reference.is_some(),
            SourceKind::Backing => has_lane(&c.source.id),
            SourceKind::Media => spec.media.iter().any(|m| Some(&m.id) == c.source.id.as_ref()),
        });
        if t.clips.len() != before {
            changed = true;
        }
    }
    // A backing track whose lane is gone goes with it; one the user emptied
    // (its clips deleted / moved away) stays — re-adding a default clip
    // would undo the edit.
    let before = doc.tracks.len();
    doc.tracks.retain(|t| {
        !(t.id.starts_with("b:") && t.clips.is_empty() && !spec.backing.iter().any(|b| backing_track_id(&b.id) == t.id))
    });
    changed |= doc.tracks.len() != before;
    let used = |doc: &Timeline, s: &SourceRef| doc.tracks.iter().flat_map(|t| &t.clips).any(|c| same_source(&c.source, s));
    if let Some(r) = &spec.reference {
        if !used(doc, &SourceRef::reference()) && !doc.tracks.iter().any(|t| t.id == REF_TRACK) {
            doc.tracks.push(reference_track(r));
            changed = true;
        }
    }
    for b in &spec.backing {
        if !used(doc, &SourceRef::backing(&b.id)) && !doc.tracks.iter().any(|t| t.id == backing_track_id(&b.id)) {
            doc.tracks.push(backing_track(b));
            changed = true;
        }
    }
    changed
}

// -------------------- layout --------------------

/// A track the user added (`AddTrack` / an import) — the only kind
/// `RemoveTrack` takes. The take's own V1 / A1, the reference and the
/// backing tracks are re-derived from the media pool (`reconcile`), so they
/// stay.
pub fn is_user_track(id: &str) -> bool {
    !(id == VIDEO_TRACK || id == AUDIO_TRACK || id == REF_TRACK || id.starts_with("b:"))
}

/// Whether the take's timeline no longer matches the file's own clock: the
/// take's clips were split, moved, trimmed or deleted, or tracks / imported
/// media were added. The destructive file Trim takes its region in edit time,
/// which equals the file's time only while the take's own clips sit in their
/// default layout (one whole-file clip at 0 on V1 / A1) — the reference and
/// backing clips may be placed anywhere, the trim rebases them.
pub fn layout_edited(doc: &Timeline, spec: &TakeSpec) -> bool {
    if doc.tracks.iter().any(|t| is_user_track(&t.id)) {
        return true;
    }
    if doc.tracks.iter().flat_map(|t| &t.clips).any(|c| c.source.kind == SourceKind::Media) {
        return true;
    }
    let take: Vec<(&str, &Clip)> = doc
        .tracks
        .iter()
        .flat_map(|t| t.clips.iter().filter(|c| c.source.kind == SourceKind::Take).map(move |c| (t.id.as_str(), c)))
        .collect();
    let want: &[&str] = if spec.has_video { &[VIDEO_TRACK, AUDIO_TRACK] } else { &[AUDIO_TRACK] };
    let whole = |c: &Clip| c.at_ms == 0 && c.src_in_ms == 0 && (spec.duration_ms <= 0 || c.src_out_ms >= spec.duration_ms - 1);
    take.len() != want.len() || !want.iter().all(|w| take.iter().any(|(t, c)| t == w && whole(c)))
}

// -------------------- backing lanes ↔ document --------------------

/// What the document says about backing lane `lane_id`: linear gain (may
/// exceed 1 — the fader goes to +12 dB), mute, name and where the lane's
/// t = 0 sits on the take's timeline.
#[derive(Debug, Clone, PartialEq)]
pub struct LaneView {
    pub gain: f64,
    pub muted: bool,
    pub name: String,
    pub offset_ms: i64,
}

pub fn overlay_backing(doc: &Timeline, lane_id: &str) -> Option<LaneView> {
    let src = SourceRef::backing(lane_id);
    doc.tracks.iter().find_map(|t| {
        let c = t.clips.iter().find(|c| same_source(&c.source, &src))?;
        Some(LaneView {
            gain: db_to_linear(t.gain_db + c.gain_db),
            muted: t.muted,
            name: t.name.clone(),
            offset_ms: c.origin_ms(),
        })
    })
}

/// The ops a lane edit from the old surfaces (`recorder_track_update`, the
/// `record_tracks` tool) becomes once the take has a document.
pub fn ops_for_lane_patch(
    lane_id: &str,
    gain: Option<f64>,
    muted: Option<bool>,
    name: Option<String>,
    offset_ms: Option<i64>,
) -> Vec<Op> {
    let track = backing_track_id(lane_id);
    let mut ops = Vec::new();
    if gain.is_some() || muted.is_some() || name.is_some() {
        ops.push(Op::SetTrack {
            track: track.clone(),
            gain_db: gain.map(linear_to_db),
            pan: None,
            muted,
            solo: None,
            name,
        });
    }
    if let Some(ms) = offset_ms {
        ops.push(Op::PlaceTrack { track, offset_ms: ms });
    }
    ops
}

/// Lane-row fields the document dictates (written back on every store).
#[derive(Debug, Clone, PartialEq)]
pub struct LaneMirror {
    pub lane_id: String,
    /// Clamped to the rows' 0..1.
    pub gain: f64,
    pub muted: bool,
    pub name: String,
    pub offset_ms: i64,
}

/// One entry per lane: its first clip in the document (the same one
/// [`overlay_backing`] reads) — a lane cut into several clips has one row.
pub fn mirror_into_rows(doc: &Timeline) -> Vec<LaneMirror> {
    let mut seen = std::collections::HashSet::new();
    doc.tracks
        .iter()
        .flat_map(|t| t.clips.iter().map(move |c| (t, c)))
        .filter(|(_, c)| c.source.kind == SourceKind::Backing)
        .filter(|(_, c)| seen.insert(c.source.id.clone()))
        .filter_map(|(t, c)| {
            Some(LaneMirror {
                lane_id: c.source.id.clone()?,
                gain: db_to_linear(t.gain_db + c.gain_db).clamp(0.0, 1.0),
                muted: t.muted,
                name: t.name.clone(),
                offset_ms: c.origin_ms(),
            })
        })
        .collect()
}

/// Human summary for the assistant.
pub fn describe(doc: &Timeline) -> String {
    let fmt_db = |db: f64| if db <= GAIN_DB_MIN { "−∞ dB".to_string() } else { format!("{db:+.1} dB") };
    let fmt_pan = |p: f64| {
        if p.abs() < 0.005 {
            "C".to_string()
        } else {
            format!("{}{}", if p < 0.0 { "L" } else { "R" }, (p.abs() * 100.0).round())
        }
    };
    let mut out = format!(
        "Master {}{}",
        fmt_db(doc.master.gain_db),
        if doc.master.muted { " (muted)" } else { "" }
    );
    for (i, t) in doc.tracks.iter().enumerate() {
        if t.kind == TrackKind::Video {
            out.push_str(&format!("\n{}. {} [{}] — picture", i + 1, t.name, t.id));
            describe_clips(&mut out, t);
            continue;
        }
        let mut flags = Vec::new();
        if t.muted {
            flags.push("muted");
        }
        if t.solo {
            flags.push("solo");
        }
        out.push_str(&format!(
            "\n{}. {} [{}] — {}, pan {}{}",
            i + 1,
            t.name,
            t.id,
            fmt_db(t.gain_db),
            fmt_pan(t.pan),
            if flags.is_empty() { String::new() } else { format!(" ({})", flags.join(", ")) }
        ));
        super::timeline_fx::describe_fx(&mut out, t);
        describe_clips(&mut out, t);
    }
    out
}

/// `12.345s`.
fn fmt_s(ms: i64) -> String {
    format!("{:.3}s", ms as f64 / 1000.0)
}

/// One line per clip: `#n [id] timeline start–end ← source in–out, link`.
fn describe_clips(out: &mut String, t: &Track) {
    if t.clips.is_empty() {
        out.push_str("\n   (no clips)");
    }
    for (n, c) in t.clips.iter().enumerate() {
        let unbounded = c.src_out_ms >= UNBOUNDED_MS;
        let end = if unbounded { "end".to_string() } else { fmt_s(c.end_ms()) };
        let src_out = if unbounded { "end".to_string() } else { fmt_s(c.src_out_ms) };
        let source = match (c.source.kind, &c.source.id) {
            (SourceKind::Media, Some(id)) => format!("media {id} "),
            _ => String::new(),
        };
        let mut extra = String::new();
        if c.stream == Stream::Audio && c.gain_db != 0.0 {
            extra.push_str(&format!(", gain {}", if c.gain_db <= GAIN_DB_MIN { "−∞ dB".to_string() } else { format!("{:+.1} dB", c.gain_db) }));
        }
        if c.fade_in_ms > 0 {
            extra.push_str(&format!(", fade in {}", fmt_s(c.fade_in_ms)));
        }
        if c.fade_out_ms > 0 {
            extra.push_str(&format!(", fade out {}", fmt_s(c.fade_out_ms)));
        }
        out.push_str(&format!(
            "\n   #{} [{}] {}–{} ← {source}src {}–{}{}{extra}",
            n + 1,
            c.id,
            fmt_s(c.at_ms),
            end,
            fmt_s(c.src_in_ms),
            src_out,
            c.link.as_ref().map(|l| format!(", linked ({l})")).unwrap_or_default()
        ));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec() -> TakeSpec {
        TakeSpec {
            has_video: true,
            duration_ms: 10_000,
            reference: Some(RefSpec { at_ms: 120, len_ms: Some(9_800), camera: true }),
            backing: vec![
                BackingSpec { id: "bk1".into(), name: "Drums".into(), offset_ms: 2_400, gain: 0.5, muted: false, duration_ms: 8_000 },
                BackingSpec { id: "bk2".into(), name: "Bass".into(), offset_ms: -500, gain: 1.0, muted: true, duration_ms: 0 },
            ],
            media: vec![],
        }
    }

    #[test]
    fn db_conversions_round_trip_and_floor() {
        assert!((db_to_linear(0.0) - 1.0).abs() < 1e-12);
        assert!((db_to_linear(-6.0) - 0.501187).abs() < 1e-5);
        assert!((db_to_linear(12.0) - 3.981072).abs() < 1e-5);
        assert_eq!(db_to_linear(GAIN_DB_MIN), 0.0, "the bottom of the fader is silence");
        assert_eq!(db_to_linear(f64::NEG_INFINITY), 0.0);
        assert_eq!(db_to_linear(f64::NAN), 1.0);
        assert_eq!(db_to_linear(40.0), db_to_linear(GAIN_DB_MAX), "clamped high");
        assert!((linear_to_db(0.5) + 6.0206).abs() < 1e-3);
        assert_eq!(linear_to_db(0.0), GAIN_DB_MIN);
        assert_eq!(linear_to_db(-1.0), GAIN_DB_MIN);
        assert_eq!(linear_to_db(100.0), GAIN_DB_MAX);
        assert_eq!(linear_to_db(f64::NAN), 0.0);
        for g in [0.01, 0.25, 0.7, 1.0, 2.5] {
            assert!((db_to_linear(linear_to_db(g)) - g).abs() < 1e-9, "{g}");
        }
        assert_eq!(clamp_db(f64::NEG_INFINITY), GAIN_DB_MIN, "−∞ is the floor (muted)");
    }

    #[test]
    fn default_video_take_matches_the_old_player() {
        let d = default_for(&spec());
        let ids: Vec<_> = d.tracks.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(ids, ["v1", "a1", "ref", "b:bk1", "b:bk2"]);
        assert_eq!(d.master, Master::UNITY);
        let v = &d.tracks[0];
        assert_eq!((v.kind, v.clips[0].stream, v.clips[0].src_out_ms), (TrackKind::Video, Stream::Video, 10_000));
        let a = &d.tracks[1];
        assert_eq!((a.gain_db, a.muted, a.clips[0].at_ms, a.clips[0].src_in_ms), (0.0, false, 0, 0));
        assert_eq!(a.clips[0].link.as_deref(), Some("take"));
        assert_eq!(v.clips[0].link, a.clips[0].link, "picture and sound are linked");
        let r = &d.tracks[2];
        assert!(r.muted, "the reference is there to look at, not to hear");
        assert_eq!((r.name.as_str(), r.clips[0].at_ms, r.clips[0].src_out_ms), ("Camera mic", 120, 9_800));
        let drums = &d.tracks[3];
        assert!((drums.gain_db + 6.0206).abs() < 1e-3);
        assert_eq!((drums.clips[0].at_ms, drums.clips[0].src_in_ms, drums.clips[0].src_out_ms), (2_400, 0, 8_000));
        let bass = &d.tracks[4];
        assert!(bass.muted);
        assert_eq!((bass.clips[0].at_ms, bass.clips[0].src_in_ms), (0, 500), "a negative offset cuts the head");
        assert_eq!(bass.clips[0].src_out_ms, UNBOUNDED_MS, "unknown length runs to the end");
        assert_eq!(bass.clips[0].origin_ms(), -500);
        assert_eq!(normalize(d.clone()), d, "defaults are already normal");
    }

    #[test]
    fn default_audio_take_has_no_picture() {
        let s = TakeSpec {
            has_video: false,
            duration_ms: 4_000,
            reference: Some(RefSpec { at_ms: -30, len_ms: None, camera: false }),
            backing: vec![],
            media: vec![],
        };
        let d = default_for(&s);
        let ids: Vec<_> = d.tracks.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(ids, ["a1", "ref"]);
        assert_eq!(d.tracks[0].clips[0].link, None);
        assert_eq!(d.tracks[1].name, "Reference mic");
        assert_eq!((d.tracks[1].clips[0].at_ms, d.tracks[1].clips[0].src_in_ms), (0, 30));
    }

    #[test]
    fn normalize_clamps_everything() {
        let mut d = default_for(&spec());
        d.version = 0;
        d.master.gain_db = 99.0;
        d.tracks[1].gain_db = f64::NAN;
        d.tracks[1].pan = -7.0;
        d.tracks[1].name = "  Lead \n vocal ".into();
        d.tracks[0].gain_db = 6.0;
        d.tracks[0].solo = true;
        let c = &mut d.tracks[1].clips[0];
        c.src_in_ms = -5;
        c.src_out_ms = 1_000;
        c.at_ms = -20;
        c.gain_db = -500.0;
        c.fade_in_ms = 800;
        c.fade_out_ms = 900;
        d.tracks[2].clips[0].src_out_ms = 10; // < src_in
        d.tracks[2].clips[0].src_in_ms = 50;
        let dup = d.tracks[3].clone();
        d.tracks.push(dup);
        let mut stray = d.tracks[1].clips[0].clone();
        stray.stream = Stream::Video;
        d.tracks[1].clips.push(stray);
        let n = normalize(d);
        assert_eq!(n.version, VERSION);
        assert_eq!(n.master.gain_db, GAIN_DB_MAX);
        let a = &n.tracks[1];
        assert_eq!((a.gain_db, a.pan, a.name.as_str()), (0.0, -1.0, "Lead vocal"));
        assert_eq!(a.clips.len(), 1, "a video clip can't sit on an audio track");
        let c = &a.clips[0];
        assert_eq!((c.src_in_ms, c.src_out_ms, c.at_ms, c.gain_db), (0, 1_000, 0, GAIN_DB_MIN));
        assert_eq!((c.fade_in_ms, c.fade_out_ms), (800, 200), "fades fit the clip");
        assert_eq!(n.tracks[0].gain_db, 0.0, "video has no level");
        assert!(!n.tracks[0].solo);
        assert!(n.tracks[2].clips.is_empty(), "src_out < src_in → an empty clip, dropped");
        assert_eq!(n.tracks.len(), 5, "duplicate track id dropped");
    }

    #[test]
    fn ops_set_track_and_master() {
        let d = default_for(&spec());
        let out = apply(
            &d,
            &[
                Op::SetTrack { track: "drums".into(), gain_db: Some(3.0), pan: Some(-0.5), muted: None, solo: Some(true), name: None },
                Op::SetTrack { track: "a1".into(), gain_db: Some(-200.0), pan: Some(9.0), muted: Some(true), solo: None, name: Some(" Guitar ".into()) },
                Op::SetMaster { gain_db: Some(-3.0), muted: Some(false) },
            ],
        )
        .unwrap();
        let drums = &out.tracks[find_track(&out, "b:bk1").unwrap()];
        assert_eq!((drums.gain_db, drums.pan, drums.solo), (3.0, -0.5, true));
        let a = &out.tracks[1];
        assert_eq!((a.gain_db, a.pan, a.muted, a.name.as_str()), (GAIN_DB_MIN, 1.0, true, "Guitar"));
        assert_eq!(out.master.gain_db, -3.0);
        // By position and by exact name.
        assert_eq!(find_track(&out, "2"), Some(1));
        assert_eq!(find_track(&out, "guitar"), Some(1));
        assert_eq!(find_track(&out, "99"), None);
        assert_eq!(find_track(&out, ""), None);
        assert!(apply(&d, &[Op::SetMaster { gain_db: None, muted: None }]).is_ok());
        assert!(apply(&d, &[Op::SetTrack { track: "nope".into(), gain_db: None, pan: None, muted: None, solo: None, name: None }]).is_err());
        let video = Op::SetTrack { track: "v1".into(), gain_db: Some(1.0), pan: None, muted: None, solo: None, name: None };
        assert!(apply(&d, &[video]).is_err(), "video tracks have no level");
        let rename = Op::SetTrack { track: "v1".into(), gain_db: None, pan: None, muted: None, solo: None, name: Some("Cam".into()) };
        assert_eq!(apply(&d, &[rename]).unwrap().tracks[0].name, "Cam");
    }

    #[test]
    fn ops_deserialize_from_tagged_json() {
        let ops: Vec<Op> = serde_json::from_str(
            r#"[{"op":"set_track","track":"a1","gain_db":-3},{"op":"set_master","muted":true},{"op":"place_track","track":"b:bk1","offset_ms":-250}]"#,
        )
        .unwrap();
        assert_eq!(ops.len(), 3);
        assert!(matches!(&ops[0], Op::SetTrack { gain_db: Some(g), .. } if *g == -3.0));
    }

    #[test]
    fn place_track_moves_the_source_origin() {
        let d = default_for(&spec());
        let place = |doc: &Timeline, ms| apply(doc, &[Op::PlaceTrack { track: "b:bk1".into(), offset_ms: ms }]).unwrap();
        let clip = |doc: &Timeline| doc.tracks[3].clips[0].clone();
        let moved = place(&d, 3_000);
        assert_eq!((clip(&moved).at_ms, clip(&moved).src_in_ms, clip(&moved).origin_ms()), (3_000, 0, 3_000));
        let early = place(&moved, -1_000);
        assert_eq!((clip(&early).at_ms, clip(&early).src_in_ms, clip(&early).origin_ms()), (0, 1_000, -1_000));
        let back = place(&early, 500);
        assert_eq!((clip(&back).at_ms, clip(&back).src_in_ms), (500, 0), "the cut head comes back");
        assert_eq!(clip(&back).src_out_ms, 8_000, "length unchanged");
    }

    #[test]
    fn solo_overrides_mute_like_the_stems_mixer() {
        let mut d = default_for(&spec());
        let m = Master::UNITY;
        let a1 = d.tracks[1].clone();
        assert_eq!(effective_gain(&a1, false, &m), 1.0);
        assert_eq!(effective_gain(&d.tracks[2], false, &m), 0.0, "reference starts muted");
        assert_eq!(effective_gain(&d.tracks[0], false, &m), 0.0, "video is silent");
        // Solo the muted reference: it plays, everything else goes quiet.
        d.tracks[2].solo = true;
        let solo = any_solo(&d);
        assert!(solo);
        assert_eq!(effective_gain(&d.tracks[2], solo, &m), 1.0);
        assert_eq!(effective_gain(&d.tracks[1], solo, &m), 0.0);
        // Master fader and mute scale / silence everything.
        let half = Master { gain_db: -6.0, muted: false };
        assert!((effective_gain(&a1, false, &half) - 0.501187).abs() < 1e-5);
        assert_eq!(effective_gain(&a1, false, &Master { gain_db: 0.0, muted: true }), 0.0);
        let mut low = a1.clone();
        low.gain_db = GAIN_DB_MIN;
        assert_eq!(effective_gain(&low, false, &m), 0.0);
    }

    #[test]
    fn pan_law_matches_stereo_panner_node() {
        let close = |a: f64, b: f64| (a - b).abs() < 1e-9;
        let c = pan_gains(0.0);
        assert!(close(c.ll, 1.0) && close(c.rr, 1.0) && close(c.rl, 0.0) && close(c.lr, 0.0), "{c:?}");
        let l = pan_gains(-1.0);
        assert!(close(l.ll, 1.0) && close(l.rl, 1.0) && close(l.rr, 0.0) && close(l.lr, 0.0), "{l:?}");
        let r = pan_gains(1.0);
        assert!(close(r.rr, 1.0) && close(r.lr, 1.0) && close(r.ll, 0.0) && close(r.rl, 0.0), "{r:?}");
        let h = pan_gains(0.5);
        let s = std::f64::consts::FRAC_1_SQRT_2;
        assert!(close(h.ll, s) && close(h.lr, s) && close(h.rr, 1.0) && close(h.rl, 0.0), "{h:?}");
        let hl = pan_gains(-0.5);
        assert!(close(hl.rl, s) && close(hl.rr, s) && close(hl.ll, 1.0), "{hl:?}");
        assert_eq!(pan_gains(f64::NAN), pan_gains(0.0));
        assert_eq!(pan_gains(3.0), pan_gains(1.0));
    }

    #[test]
    fn trim_rebases_take_backing_and_reference() {
        let mut d = default_for(&spec());
        // Cut 1.5 s off the head of a 10 s take; 7 s remain.
        retrim_source(&mut d, &SourceRef::take(), 1_500, 10_000, 7_000);
        rebase_source(&mut d, &SourceRef::backing("bk1"), -1_500);
        rebase_source(&mut d, &SourceRef::backing("bk2"), -1_500);
        rebase_source(&mut d, &SourceRef::reference(), -1_500);
        for i in [0, 1] {
            let c = &d.tracks[i].clips[0];
            assert_eq!((c.at_ms, c.src_in_ms, c.src_out_ms), (0, 0, 7_000), "take clip {i}");
        }
        let drums = &d.tracks[3].clips[0];
        assert_eq!((drums.at_ms, drums.src_in_ms, drums.origin_ms()), (900, 0, 900));
        let bass = &d.tracks[4].clips[0];
        assert_eq!((bass.at_ms, bass.src_in_ms, bass.origin_ms()), (0, 2_000, -2_000));
        let reference = &d.tracks[2].clips[0];
        assert_eq!((reference.at_ms, reference.src_in_ms), (0, 1_380));
    }

    #[test]
    fn retrim_keeps_inner_windows_and_drops_empty_clips() {
        let mut d = default_for(&spec());
        // An inner window of the take [2 s, 4 s) placed at 6 s.
        d.tracks[1].clips[0] = Clip { src_in_ms: 2_000, src_out_ms: 4_000, at_ms: 6_000, ..d.tracks[1].clips[0].clone() };
        retrim_source(&mut d, &SourceRef::take(), 1_000, 10_000, 9_000);
        let c = &d.tracks[1].clips[0];
        assert_eq!((c.src_in_ms, c.src_out_ms, c.at_ms), (1_000, 3_000, 5_000));
        // A cut past the window leaves it empty → dropped.
        retrim_source(&mut d, &SourceRef::take(), 5_000, 9_000, 4_000);
        assert!(d.tracks[1].clips.is_empty());
        // A shift that keeps the length only stretches full clips to the new end.
        let mut e = default_for(&spec());
        retrim_source(&mut e, &SourceRef::take(), 0, 10_000, 10_040);
        assert_eq!(e.tracks[1].clips[0].src_out_ms, 10_040);
        rebase_source(&mut e, &SourceRef::backing("bk1"), 0);
        assert_eq!(e.tracks[3].clips[0].at_ms, 2_400);
    }

    #[test]
    fn reconcile_follows_the_pool() {
        let mut d = default_for(&spec());
        let mut s = spec();
        assert!(!reconcile(&mut d, &s), "nothing to do");
        s.backing.remove(0);
        s.backing.push(BackingSpec { id: "bk3".into(), name: "Keys".into(), offset_ms: 0, gain: 1.0, muted: false, duration_ms: 1_000 });
        assert!(reconcile(&mut d, &s));
        let ids: Vec<_> = d.tracks.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(ids, ["v1", "a1", "ref", "b:bk2", "b:bk3"]);
        s.reference = None;
        assert!(reconcile(&mut d, &s));
        assert!(d.tracks.iter().find(|t| t.id == "ref").unwrap().clips.is_empty(), "the ref track stays, empty");
        assert!(!reconcile(&mut d, &s));
    }

    #[test]
    fn lanes_overlay_and_mirror() {
        let d = apply(
            &default_for(&spec()),
            &[
                Op::SetTrack { track: "b:bk1".into(), gain_db: Some(6.0), pan: None, muted: Some(true), solo: None, name: Some("Kit".into()) },
                Op::PlaceTrack { track: "b:bk1".into(), offset_ms: -100 },
            ],
        )
        .unwrap();
        let v = overlay_backing(&d, "bk1").unwrap();
        assert!((v.gain - 1.995262).abs() < 1e-5, "{}", v.gain);
        assert_eq!((v.muted, v.name.as_str(), v.offset_ms), (true, "Kit", -100));
        assert_eq!(overlay_backing(&d, "nope"), None);
        let rows = mirror_into_rows(&d);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0], LaneMirror { lane_id: "bk1".into(), gain: 1.0, muted: true, name: "Kit".into(), offset_ms: -100 });
        let ops = ops_for_lane_patch("bk2", Some(0.5), None, None, Some(40));
        let e = apply(&d, &ops).unwrap();
        let bass = overlay_backing(&e, "bk2").unwrap();
        assert!((bass.gain - 0.5).abs() < 1e-9);
        assert_eq!(bass.offset_ms, 40);
        assert!(ops_for_lane_patch("bk2", None, None, None, None).is_empty());
    }

    #[test]
    fn json_shape_round_trips() {
        let d = default_for(&spec());
        let v = serde_json::to_value(&d).unwrap();
        assert_eq!(v["tracks"][1]["clips"][0]["source"], serde_json::json!({ "kind": "take" }));
        assert_eq!(v["tracks"][3]["clips"][0]["source"], serde_json::json!({ "kind": "backing", "id": "bk1" }));
        assert_eq!(v["tracks"][0]["kind"], "video");
        assert!(v["tracks"][3]["clips"][0].get("link").is_none());
        let back: Timeline = serde_json::from_value(v).unwrap();
        assert_eq!(back, d);
    }

    #[test]
    fn describe_lists_tracks() {
        let s = describe(&default_for(&spec()));
        assert!(s.starts_with("Master +0.0 dB"), "{s}");
        assert!(s.contains("1. Video [v1] — picture"), "{s}");
        assert!(s.contains("3. Camera mic [ref] — +0.0 dB, pan C (muted)"), "{s}");
        assert!(s.contains("4. Drums [b:bk1] — -6.0 dB, pan C"), "{s}");
    }
}
