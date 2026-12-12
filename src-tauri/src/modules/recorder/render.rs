//! Render a take's timeline document to a NEW take through ffmpeg — the one
//! render path ("Render" in the editor, "Export mix", the assistant).
//!
//! The audio graph mirrors the editor's Web Audio preview node for node, so
//! what is rendered is what was heard:
//!
//! ```text
//! source ─ (take: pad to container t=0) ─ stereo/48k ─┬─ clip: atrim·asetpts·volume·fades·adelay ─┐
//!                                                      └─ … (asplit when reused)                    │
//! track:  amix normalize=0 ─ volume (fader × mute/solo) ─ pan (StereoPanner law) ───────────────────┤
//! master: amix normalize=0 ─ volume ─ pad/cut to the programme ─ alimiter ─ [mix]
//! ```
//!
//! Every clip is its own chain placed at `at_ms` (`adelay`), so a track can
//! hold any number of clips with gaps between them — a gap is silence. The
//! per-clip chain is where later phases add their stages (clip gain and
//! fades already sit there; inserts would too).
//!
//! The picture:
//! * V1 untouched (one clip of the whole take at 0) → stream-copied;
//! * V1 edited → re-encoded. Each video clip is its own input, seeked to
//!   its window (`-ss in -t len`, so a clip reordered before an earlier
//!   part of the take never makes ffmpeg buffer decoded frames), shifted to
//!   its place (`setpts=PTS+at/TB` keeps the source's own start offset, so
//!   A/V sync holds) and overlaid on a black base of the programme's length
//!   (`eof_action=pass`) — gaps are black, the output lasts exactly the
//!   programme;
//! * V1 with no clips at all → the render has no picture (an audio-only
//!   take in the same container) — nothing is left to show, and a black
//!   video of the full length would only pretend there is.
//!
//! The programme lasts [`tl::programme_end_ms`]: to the end of the take's own
//! clips. ffmpeg runs without blocking the runtime, reports `-progress` and
//! can be cancelled (the child is killed); output goes to a temp file renamed
//! into place only on success, so a failed / cancelled render leaves nothing.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use serde::Serialize;
use tauri::{Emitter, State};

use super::commands::{self as rc, Recording, RecorderState};
use super::edit::{self, MIX_CEILING, MIX_FORMAT};
use super::repo::RecordingRow;
use super::timeline::{self as tl, SourceKind, Stream, Timeline, TrackKind};
pub use super::render_job::{run_with_progress, RenderJob, CANCELLED};
#[cfg(test)]
pub use super::render_job::{fraction, parse_progress, Progress};

/// Progress / outcome of a render, keyed by the SOURCE take id.
pub const EVENT: &str = "recorder:render";

const WHY: &str = "render recorder takes";

/// Files behind the document's sources.
#[derive(Debug, Clone, Default)]
pub struct RenderSources {
    pub take: PathBuf,
    pub reference: Option<PathBuf>,
    pub backing: HashMap<String, PathBuf>,
    /// Imported media by id.
    pub media: HashMap<String, MediaSource>,
}

/// One imported file: where it is and, for a video, its picture format.
#[derive(Debug, Clone, PartialEq)]
pub struct MediaSource {
    pub path: PathBuf,
    pub format: Option<VideoFormat>,
}

/// A picture format (displayed size, frame rate) — what an edited picture
/// is rendered at.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct VideoFormat {
    pub width: u32,
    pub height: u32,
    pub fps: f64,
}

impl VideoFormat {
    /// Used when ffprobe can't tell.
    pub const FALLBACK: VideoFormat = VideoFormat { width: 1280, height: 720, fps: 30.0 };
}

/// One ffmpeg input: a file, optionally read only within `[start, start+len)`
/// ms (`-ss … -t …` before `-i`).
#[derive(Debug, Clone, PartialEq)]
pub struct Input {
    pub path: PathBuf,
    pub window: Option<(i64, i64)>,
}

impl Input {
    fn whole(path: PathBuf) -> Self {
        Input { path, window: None }
    }
}

/// What happens to the picture.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VideoOut {
    /// No picture in the output.
    None,
    /// Stream-copied from input 0.
    Copy,
    /// Re-encoded from the graph's `[vout]`.
    Graph,
}

/// What ffmpeg runs: inputs (0 = the take), the `-filter_complex` graph
/// (output labels `[mix]` and, for an edited picture, `[vout]`), what
/// happens to the picture, and the programme length.
#[derive(Debug, Clone, PartialEq)]
pub struct RenderPlan {
    pub inputs: Vec<Input>,
    pub graph: String,
    pub video: VideoOut,
    pub length_ms: i64,
}

fn num(v: f64) -> String {
    format!("{v:.6}")
}

/// Every picture clip, bottom of the stack first (the LAST video track in
/// document order is the bottom; the first one is on top and is overlaid
/// last), each track's clips in time order.
fn stacked_video_clips(doc: &Timeline) -> Vec<&tl::Clip> {
    doc.tracks
        .iter()
        .filter(|t| t.kind == TrackKind::Video)
        .rev()
        .flat_map(|t| t.clips.iter().filter(|c| c.stream == Stream::Video))
        .collect()
}

/// Copy when the picture is the untouched take (one clip of the whole file
/// at 0, no fades, nothing else on any video track), none when no video
/// track has a clip, otherwise a re-encode. An audio take has nothing to
/// copy (`take_has_video` false).
pub fn video_plan(doc: &Timeline, take_len_ms: i64, take_has_video: bool) -> VideoOut {
    match stacked_video_clips(doc).as_slice() {
        [] => VideoOut::None,
        [c] if take_has_video
            && c.source.kind == SourceKind::Take
            && c.at_ms == 0
            && c.src_in_ms == 0
            && c.fade_in_ms == 0
            && c.fade_out_ms == 0
            && (take_len_ms <= 0 || c.src_out_ms >= take_len_ms - 1) =>
        {
            VideoOut::Copy
        }
        _ => VideoOut::Graph,
    }
}

/// The first picture clip in time (any video track) — an audio take that
/// gained a picture renders at its format.
pub fn first_video_clip(doc: &Timeline) -> Option<&tl::Clip> {
    stacked_video_clips(doc).into_iter().min_by_key(|c| c.at_ms)
}

/// One audio clip read from a decoded input.
struct ClipUse {
    input: usize,
    clip: tl::Clip,
}

/// Where a track's assembled sound comes from.
enum TrackSrc {
    /// Its clips, each placed on the timeline.
    Clips(Vec<ClipUse>),
    /// Input `n`: the track already bounced through its insert chain
    /// (`track_fx.rs`), laid from t = 0.
    Frozen(usize),
}

/// One audible audio track: its linear gain (fader × mute / solo), pan and
/// sound.
struct AudioTrack {
    gain: f64,
    pan: f64,
    src: TrackSrc,
}

/// A track's insert chain bounced to a file (48 kHz stereo float WAV from
/// t = 0; the plugins' tail may run past the programme's end).
#[derive(Debug, Clone, PartialEq)]
pub struct Frozen {
    pub path: PathBuf,
    pub len_ms: i64,
}

/// The per-clip chain: the window of the source, the clip level, the
/// linear fades (`afade` default curve `tri` — the preview's linear ramps)
/// and its place on the timeline. `src` = the split label it reads.
fn clip_chain(src: &str, c: &tl::Clip, out: &str) -> String {
    let len = c.len_ms();
    let mut chain = format!("[{src}]atrim=start={}", edit::secs(c.src_in_ms));
    if c.src_out_ms < tl::UNBOUNDED_MS {
        chain.push_str(&format!(":end={}", edit::secs(c.src_out_ms)));
    }
    chain.push_str(",asetpts=PTS-STARTPTS");
    if c.gain_db != 0.0 {
        chain.push_str(&format!(",volume={}", num(tl::db_to_linear(c.gain_db))));
    }
    if c.fade_in_ms > 0 {
        chain.push_str(&format!(",afade=t=in:st=0:d={}", edit::secs(c.fade_in_ms)));
    }
    if c.fade_out_ms > 0 && len < tl::UNBOUNDED_MS {
        chain.push_str(&format!(",afade=t=out:st={}:d={}", edit::secs(len - c.fade_out_ms), edit::secs(c.fade_out_ms)));
    }
    if c.at_ms > 0 {
        chain.push_str(&format!(",adelay=delays={}:all=1", c.at_ms));
    }
    chain.push_str(&format!("[{out}];"));
    chain
}

/// A track's ASSEMBLED sound — its clips placed on the timeline and summed,
/// or its frozen insert-chain render — as (the clip chains, the head the
/// strip continues from: one label or the `amix` of several). The one place
/// a frozen file replaces the clips.
fn assemble_track(src: &TrackSrc, next_split: &mut HashMap<usize, usize>, clip_n: &mut usize) -> (String, String) {
    let uses = match src {
        TrackSrc::Frozen(input) => {
            let k = next_split.entry(*input).or_default();
            let label = format!("[s{input}_{k}]");
            *k += 1;
            return (String::new(), label);
        }
        TrackSrc::Clips(uses) => uses,
    };
    let mut chains = String::new();
    let mut labels = String::new();
    for u in uses {
        let k = next_split.entry(u.input).or_default();
        let src = format!("s{}_{}", u.input, k);
        *k += 1;
        let out = format!("c{clip_n}");
        chains.push_str(&clip_chain(&src, &u.clip, &out));
        labels.push_str(&format!("[{out}]"));
        *clip_n += 1;
    }
    if uses.len() > 1 {
        labels.push_str(&format!("amix=inputs={}:duration=longest:dropout_transition=0:normalize=0,", uses.len()));
    }
    (chains, labels)
}

/// Index of the whole-file input `path`, added when new.
fn input_of(inputs: &mut Vec<Input>, path: PathBuf) -> usize {
    match inputs.iter().position(|p| p.window.is_none() && p.path == path) {
        Some(i) => i,
        None => {
            inputs.push(Input::whole(path));
            inputs.len() - 1
        }
    }
}

/// The clips of audio track `t` that can be heard before `length_ms`, read
/// from `inputs` (added as needed). The take and imported files are laid
/// over the container clock from t = 0 (what a media element plays) — those
/// inputs land in `padded`.
fn clip_uses(
    t: &tl::Track,
    length_ms: i64,
    sources: &RenderSources,
    inputs: &mut Vec<Input>,
    padded: &mut Vec<usize>,
) -> Result<Vec<ClipUse>, String> {
    let mut uses = Vec::new();
    for c in t.clips.iter().filter(|c| c.stream == Stream::Audio) {
        if c.len_ms() == 0 || tl::db_to_linear(c.gain_db) <= 0.0 || c.at_ms >= length_ms {
            continue;
        }
        let input = input_of(inputs, source_path(sources, &c.source)?);
        if matches!(c.source.kind, SourceKind::Take | SourceKind::Media) && !padded.contains(&input) {
            padded.push(input);
        }
        uses.push(ClipUse { input, clip: c.clone() });
    }
    Ok(uses)
}

/// Each used input once: decoded, brought to the common format (48 kHz
/// stereo float — any rate / layout), split when several clips read it.
fn decode_inputs(tracks: &[AudioTrack], padded: &[usize]) -> String {
    let mut per_input: HashMap<usize, usize> = HashMap::new();
    for t in tracks {
        match &t.src {
            TrackSrc::Clips(uses) => {
                for u in uses {
                    *per_input.entry(u.input).or_default() += 1;
                }
            }
            TrackSrc::Frozen(i) => *per_input.entry(*i).or_default() += 1,
        }
    }
    let mut used: Vec<_> = per_input.into_iter().collect();
    used.sort();
    let mut graph = String::new();
    for (i, n) in &used {
        let pad = if padded.contains(i) { "aresample=async=1:first_pts=0," } else { "" };
        graph.push_str(&format!("[{i}:a:0]{pad}{MIX_FORMAT}"));
        if *n == 1 {
            graph.push_str(&format!("[s{i}_0];"));
        } else {
            graph.push_str(&format!(",asplit={n}"));
            for k in 0..*n {
                graph.push_str(&format!("[s{i}_{k}]"));
            }
            graph.push(';');
        }
    }
    graph
}

/// The track strip after the assembled sound: fader (× mute / solo) and pan
/// (the StereoPanner law), ending in `[t<ti>]`.
fn track_strip(head: &str, gain: f64, pan: f64, ti: usize) -> String {
    let mut chain = format!("{head}volume={}", num(gain));
    if pan.abs() > 1e-9 {
        let g = tl::pan_gains(pan);
        chain.push_str(&format!(",pan=stereo|FL={}*FL+{}*FR|FR={}*FL+{}*FR", num(g.ll), num(g.rl), num(g.lr), num(g.rr)));
    }
    chain.push_str(&format!("[t{ti}];"));
    chain
}

/// Path of `source` (audio or picture).
pub(super) fn source_path(sources: &RenderSources, source: &tl::SourceRef) -> Result<PathBuf, String> {
    let id = source.id.as_deref().unwrap_or_default();
    match source.kind {
        SourceKind::Take => Ok(sources.take.clone()),
        SourceKind::Reference => sources.reference.clone().ok_or_else(|| "the reference mic recording is missing".into()),
        SourceKind::Backing => sources.backing.get(id).cloned().ok_or_else(|| format!("backing track {id} is missing")),
        SourceKind::Media => sources.media.get(id).map(|m| m.path.clone()).ok_or_else(|| format!("imported media {id} is missing")),
    }
}

/// Build the ffmpeg graph for `doc`. Only clips that can be heard go in
/// (track muted / not soloed / fader at −∞, clip at −∞ or empty); a
/// silent document still renders (silence of the programme's length).
/// `take_len_ms` is the take file's duration; `video` the OUTPUT picture
/// format (`None` = render sound only); `take_has_video` whether the take
/// file has a picture (only then can it be stream-copied).
#[cfg(test)]
pub fn render_filtergraph(
    doc: &Timeline,
    sources: &RenderSources,
    take_len_ms: i64,
    video: Option<VideoFormat>,
) -> Result<RenderPlan, String> {
    render_filtergraph_for(doc, sources, take_len_ms, video, video.is_some(), &HashMap::new())
}

/// How long the output runs: to the end of the programme or of the longest
/// audible frozen insert render, whichever is later (a reverb / delay tail
/// rings past the last clip — cutting it at the last picture frame would
/// chop the effect). With a picture, the black base holds over the tail.
pub fn output_length_ms(programme_ms: i64, frozen_lens: impl Iterator<Item = i64>) -> i64 {
    frozen_lens.fold(programme_ms, i64::max)
}

/// `frozen`: audio tracks (by id) whose sound comes from their bounced insert
/// chain instead of their clips (`track_fx::ensure_frozen`).
pub fn render_filtergraph_for(
    doc: &Timeline,
    sources: &RenderSources,
    take_len_ms: i64,
    video: Option<VideoFormat>,
    take_has_video: bool,
    frozen: &HashMap<String, Frozen>,
) -> Result<RenderPlan, String> {
    let mut video_out = if video.is_some() { video_plan(doc, take_len_ms, take_has_video) } else { VideoOut::None };
    let solo = tl::any_solo(doc);

    let programme_ms = tl::programme_end_ms(doc, take_len_ms);
    if programme_ms <= 0 {
        return Err("nothing to render — the timeline is empty".into());
    }
    let audible = |t: &&tl::Track| t.kind == TrackKind::Audio && tl::effective_gain(t, solo, &tl::Master::UNITY) > 0.0;
    let length_ms = output_length_ms(programme_ms, doc.tracks.iter().filter(audible).filter_map(|t| frozen.get(&t.id)).map(|f| f.len_ms));
    // A copied picture ends with the programme: a wet tail past it needs the
    // graph's black base to hold the picture to the end.
    if video_out == VideoOut::Copy && length_ms > programme_ms {
        video_out = VideoOut::Graph;
    }

    let mut inputs: Vec<Input> = vec![Input::whole(sources.take.clone())];
    let mut padded: Vec<usize> = Vec::new();
    let mut tracks: Vec<AudioTrack> = Vec::new();
    for t in doc.tracks.iter().filter(audible) {
        let gain = tl::effective_gain(t, solo, &tl::Master::UNITY);
        let src = match frozen.get(&t.id) {
            Some(f) => TrackSrc::Frozen(input_of(&mut inputs, f.path.clone())),
            None => {
                let uses = clip_uses(t, programme_ms, sources, &mut inputs, &mut padded)?;
                if uses.is_empty() {
                    continue;
                }
                TrackSrc::Clips(uses)
            }
        };
        tracks.push(AudioTrack { gain, pan: t.pan, src });
    }

    let mut graph = decode_inputs(&tracks, &padded);
    let mut next_split: HashMap<usize, usize> = HashMap::new();
    let mut clip_n = 0;
    let mut track_labels = String::new();
    for (ti, t) in tracks.iter().enumerate() {
        let (chains, head) = assemble_track(&t.src, &mut next_split, &mut clip_n);
        graph.push_str(&chains);
        graph.push_str(&track_strip(&head, t.gain, t.pan, ti));
        track_labels.push_str(&format!("[t{ti}]"));
    }

    let master = if doc.master.muted { 0.0 } else { tl::db_to_linear(doc.master.gain_db) };
    let len_s = edit::secs(length_ms);
    let tail = format!(
        "volume={},apad=whole_dur={len_s},atrim=end={len_s},alimiter=limit={MIX_CEILING}:level=0[mix]",
        num(master)
    );
    match tracks.len() {
        0 => graph.push_str(&format!("anullsrc=r=48000:cl=stereo,{tail}")),
        1 => graph.push_str(&format!("{track_labels}{tail}")),
        n => graph.push_str(&format!(
            "{track_labels}amix=inputs={n}:duration=longest:dropout_transition=0:normalize=0,{tail}"
        )),
    }

    if video_out == VideoOut::Graph {
        let f = video.unwrap_or(VideoFormat::FALLBACK);
        let fps = if f.fps.is_finite() && f.fps > 0.0 { f.fps } else { VideoFormat::FALLBACK.fps };
        let (w, h) = (f.width.max(2), f.height.max(2));
        graph.push_str(&format!(";color=c=black:s={w}x{h}:r={fps:.3}:d={len_s},format=yuv420p[vb0]"));
        // Bottom of the stack first; the top track is overlaid last and wins
        // wherever it has a clip (each clip is opaque: letterboxed in black).
        let clips: Vec<_> = stacked_video_clips(doc).into_iter().filter(|c| c.at_ms < length_ms && c.len_ms() > 0).collect();
        for (k, c) in clips.iter().enumerate() {
            // Never read past the programme's end.
            let len = c.len_ms().min(length_ms - c.at_ms);
            inputs.push(Input { path: source_path(sources, &c.source)?, window: Some((c.src_in_ms, len)) });
            let input = inputs.len() - 1;
            let out = if k + 1 == clips.len() { "vout".to_string() } else { format!("vb{}", k + 1) };
            // The take's own picture is the output format; anything else is
            // scaled to fit, letterboxed and brought to its frame rate.
            let fit = if c.source.kind == SourceKind::Take && take_has_video {
                String::new()
            } else {
                format!(
                    "scale={w}:{h}:force_original_aspect_ratio=decrease,pad={w}:{h}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps={fps:.3},"
                )
            };
            let mut fades = String::new();
            if c.fade_in_ms > 0 {
                fades.push_str(&format!(",fade=t=in:st={}:d={}", edit::secs(c.at_ms), edit::secs(c.fade_in_ms.min(len))));
            }
            if c.fade_out_ms > 0 && c.at_ms + c.len_ms() <= length_ms {
                fades.push_str(&format!(
                    ",fade=t=out:st={}:d={}",
                    edit::secs(c.end_ms() - c.fade_out_ms),
                    edit::secs(c.fade_out_ms)
                ));
            }
            graph.push_str(&format!(
                ";[{input}:v:0]{fit}setpts=PTS+{}/TB{fades},format=yuv420p[vc{k}];\
                 [vb{k}][vc{k}]overlay=x=(W-w)/2:y=(H-h)/2:eof_action=pass[{out}]",
                edit::secs(c.at_ms)
            ));
        }
        if clips.is_empty() {
            graph.push_str(";[vb0]null[vout]");
        }
    }
    Ok(RenderPlan { inputs, graph, video: video_out, length_ms })
}

/// The DRY sound of audio track `track_id` for its insert chain
/// (`track_fx.rs`): its clips with clip level and fades at their timeline
/// positions, from 0 to the programme's end — pre-fader (no track level,
/// pan, mute / solo, master or limiter: those stay after the plugins).
/// Output label `[mix]`; a track with nothing audible is silence of the
/// programme's length.
pub fn track_dry_plan(doc: &Timeline, track_id: &str, sources: &RenderSources, take_len_ms: i64) -> Result<RenderPlan, String> {
    let t = doc
        .tracks
        .iter()
        .find(|t| t.id == track_id && t.kind == TrackKind::Audio)
        .ok_or_else(|| format!("no audio track {track_id}"))?;
    let length_ms = tl::programme_end_ms(doc, take_len_ms);
    if length_ms <= 0 {
        return Err("nothing to render — the timeline is empty".into());
    }
    let mut inputs = Vec::new();
    let mut padded = Vec::new();
    let uses = clip_uses(t, length_ms, sources, &mut inputs, &mut padded)?;
    let len_s = edit::secs(length_ms);
    let tail = format!("apad=whole_dur={len_s},atrim=end={len_s}[mix]");
    let graph = if uses.is_empty() {
        format!("anullsrc=r=48000:cl=stereo,{tail}")
    } else {
        let tracks = [AudioTrack { gain: 1.0, pan: 0.0, src: TrackSrc::Clips(uses) }];
        let (chains, head) = assemble_track(&tracks[0].src, &mut HashMap::new(), &mut 0);
        format!("{}{chains}{head}{tail}", decode_inputs(&tracks, &padded))
    };
    Ok(RenderPlan { inputs, graph, video: VideoOut::None, length_ms })
}

/// ffmpeg arguments for a dry track plan → a 48 kHz stereo 32-bit float WAV
/// (headroom: a sum of clips may pass 0 dBFS before the plugins).
pub fn dry_args(plan: &RenderPlan, out: &Path) -> Vec<String> {
    let mut args = edit::prefix();
    args.extend(["-nostats", "-progress", "pipe:1"].map(String::from));
    for i in &plan.inputs {
        args.extend(["-i".into(), i.path.to_string_lossy().into_owned()]);
    }
    args.extend(["-filter_complex".into(), plan.graph.clone()]);
    args.extend(["-map", "[mix]", "-c:a", "pcm_f32le", "-ar", "48000", "-f", "wav"].map(String::from));
    args.push(out.to_string_lossy().into_owned());
    args
}

/// ffmpeg arguments for `plan` → `out`, reporting progress on stdout.
/// `video_encoder` picks the H.264 encoder of an edited mp4-family picture.
pub fn render_args(plan: &RenderPlan, out: &Path, ext: &str, video_encoder: &str) -> Vec<String> {
    let mut args = edit::prefix();
    args.extend(["-nostats", "-progress", "pipe:1"].map(String::from));
    for i in &plan.inputs {
        if let Some((start, len)) = i.window {
            args.extend(["-ss".into(), edit::secs(start.max(0)), "-t".into(), edit::secs(len.max(0))]);
        }
        args.extend(["-i".into(), i.path.to_string_lossy().into_owned()]);
    }
    args.extend(["-filter_complex".into(), plan.graph.clone()]);
    match plan.video {
        VideoOut::None => {}
        VideoOut::Copy => args.extend(["-map", "0:v:0", "-c:v", "copy"].map(String::from)),
        VideoOut::Graph => {
            args.extend(["-map".into(), "[vout]".into()]);
            args.extend(edit::video_codec_args(ext, video_encoder));
        }
    }
    args.extend(["-map".into(), "[mix]".into()]);
    args.extend(edit::audio_codec_args(ext));
    if edit::is_mp4_family(ext) {
        args.extend(["-movflags".into(), "+faststart".into()]);
    }
    args.push(out.to_string_lossy().into_owned());
    args
}

/// Temp output next to the final file (same filesystem → atomic rename);
/// keeps the extension so ffmpeg picks the container.
fn temp_out(out: &Path) -> PathBuf {
    let stem = out.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    out.with_file_name(format!("{stem}.render.{}", edit::ext_of(out)))
}

/// H.264 encoders worth trying for this plan, in order: an edited
/// mp4-family picture tries the hardware encoder, then libx264; anything
/// else runs once.
fn encoders_for(plan: &RenderPlan, ext: &str) -> Vec<&'static str> {
    if plan.video == VideoOut::Graph && edit::is_mp4_family(ext) {
        edit::H264_ENCODERS.to_vec()
    } else {
        vec![""]
    }
}

/// Render the plan to `out`. Blocking; `out` exists only on success.
pub fn render_to(plan: &RenderPlan, out: &Path, job: &RenderJob, mut on_progress: impl FnMut(f64)) -> Result<(), String> {
    let ffmpeg = super::fx::mux::ffmpeg_dir(WHY)?.join("ffmpeg");
    let tmp = temp_out(out);
    let ext = edit::ext_of(out);
    let mut res = Err("nothing to run".to_string());
    for enc in encoders_for(plan, &ext) {
        let args = render_args(plan, &tmp, &ext, enc);
        res = run_with_progress(&ffmpeg, &args, plan.length_ms, job, &mut on_progress).and_then(|()| {
            if tmp.metadata().is_ok_and(|m| m.len() > 0) {
                Ok(())
            } else {
                Err("ffmpeg produced an empty file".into())
            }
        });
        if res.is_ok() || job.is_cancelled() {
            break;
        }
        let _ = std::fs::remove_file(&tmp);
    }
    if let Err(e) = res {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    std::fs::rename(&tmp, out).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("save render: {e}")
    })
}

// -------------------- glue --------------------

#[derive(Debug, Clone, Default, serde::Deserialize)]
pub struct RenderOpts {
    /// Appended to the take name: `<name> (<label>)`; default `edit`.
    #[serde(default)]
    pub label: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
struct RenderEvent<'a> {
    recording_id: &'a str,
    /// `running` | `done` | `error` | `cancelled`.
    phase: &'a str,
    /// While running: `effects` (freezing track plugins) | `mix` (ffmpeg).
    #[serde(skip_serializing_if = "Option::is_none")]
    stage: Option<&'a str>,
    progress: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    created: Option<&'a Recording>,
}

fn emit(app: Option<&tauri::AppHandle>, ev: RenderEvent<'_>) {
    if let Some(app) = app {
        let _ = app.emit(EVENT, ev);
    }
}

/// The take's picture format for an edited render. Blocking.
fn probe_format(take: &Path) -> VideoFormat {
    let (width, height) = edit::probe_video_dims(take).unwrap_or((VideoFormat::FALLBACK.width, VideoFormat::FALLBACK.height));
    let fps = super::tracks::probe_video(take).and_then(|v| v.fps).filter(|f| f.is_finite() && *f > 0.0).unwrap_or(VideoFormat::FALLBACK.fps);
    VideoFormat { width, height, fps }
}

pub(super) fn sources_of(state: &RecorderState, row: &RecordingRow) -> Result<RenderSources, String> {
    let dir = &state.audio_dir;
    let repo = state.repo.lock().map_err(|e| e.to_string())?;
    let lanes = repo.list_tracks(Some(&row.id)).map_err(|e| e.to_string())?;
    let media = repo.list_media(&row.id).map_err(|e| e.to_string())?;
    Ok(RenderSources {
        take: dir.join(&row.file_name),
        reference: row.ref_file_name.as_ref().map(|r| dir.join(r)),
        backing: lanes.into_iter().map(|l| (l.id, dir.join(l.file_name))).collect(),
        media: media
            .into_iter()
            .map(|m| {
                let format = (m.has_video && m.width > 0 && m.height > 0).then(|| VideoFormat {
                    width: m.width as u32,
                    height: m.height as u32,
                    fps: if m.fps > 0.0 { m.fps } else { VideoFormat::FALLBACK.fps },
                });
                (m.id, MediaSource { path: dir.join(&m.file_name), format })
            })
            .collect(),
    })
}

/// Output container: the take's own, unless an audio take gained a
/// picture (imported video) — then mp4.
pub fn output_ext(take_ext: &str, take_has_video: bool, with_video: bool) -> String {
    if with_video && !take_has_video {
        "mp4".into()
    } else {
        take_ext.to_string()
    }
}

/// Render take `id`'s current timeline as a NEW take `<name> (<label>)`.
/// One render per take at a time; progress on `recorder:render`.
pub async fn render(app: Option<&tauri::AppHandle>, state: &RecorderState, id: &str, opts: RenderOpts) -> Result<Recording, String> {
    let src = rc::load_row(state, id)?;
    let view = super::timeline_store::get(state, id).await?;
    let sources = sources_of(state, &src)?;
    let picture = video_plan(&view.doc, src.duration_ms, src.has_video);
    // The output picture format: the take's own (ffprobe only when the
    // picture is re-rendered); an audio take that gained a picture takes the
    // first picture clip's file's format.
    // Probed for a copied picture too: a wet FX tail past the programme
    // turns the copy into a re-encode at the take's own format.
    let video = match picture {
        VideoOut::None => None,
        VideoOut::Copy | VideoOut::Graph if src.has_video => {
            let take = sources.take.clone();
            Some(tauri::async_runtime::spawn_blocking(move || probe_format(&take)).await.map_err(|e| e.to_string())?)
        }
        VideoOut::Copy | VideoOut::Graph => Some(
            first_video_clip(&view.doc)
                .and_then(|c| c.source.id.as_ref())
                .and_then(|m| sources.media.get(m))
                .and_then(|m| m.format)
                .unwrap_or(VideoFormat::FALLBACK),
        ),
    };
    let job = Arc::new(RenderJob::default());
    {
        let mut renders = state.renders.lock().map_err(|e| e.to_string())?;
        if renders.contains_key(id) {
            return Err("this take is already rendering".into());
        }
        renders.insert(id.to_string(), job.clone());
    }
    emit(app, RenderEvent { recording_id: id, phase: "running", stage: Some("mix"), progress: 0.0, error: None, created: None });

    // Tracks with an insert chain play from their frozen render: freeze
    // what is stale first (the first half of the progress when it runs).
    let froze = Arc::new(AtomicBool::new(false));
    let prepared = async {
        let ctx = super::track_fx::TakeCtx {
            id: id.to_string(),
            doc: view.doc.clone(),
            sources: sources.clone(),
            take_len_ms: src.duration_ms,
        };
        let (pa, rid, froze2) = (app.cloned(), id.to_string(), froze.clone());
        let on_freeze: Arc<dyn Fn(f64) + Send + Sync> = Arc::new(move |f| {
            froze2.store(true, Ordering::SeqCst);
            emit(pa.as_ref(), RenderEvent { recording_id: &rid, phase: "running", stage: Some("effects"), progress: f * 0.5, error: None, created: None });
        });
        let frozen = super::track_fx::ensure_frozen(app, &ctx, job.clone(), on_freeze).await?;
        let plan = render_filtergraph_for(&view.doc, &sources, src.duration_ms, video, src.has_video, &frozen)?;
        if let Some(p) = plan.inputs.iter().find(|p| !p.path.exists()) {
            let name = p.path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            return Err(format!("source file {name} is missing — delete its clips (or the track) and render again"));
        }
        Ok::<_, String>(plan)
    }
    .await;
    let plan = match prepared {
        Ok(p) => p,
        Err(e) => {
            if let Ok(mut renders) = state.renders.lock() {
                renders.remove(id);
            }
            let phase = if e == CANCELLED { "cancelled" } else { "error" };
            emit(app, RenderEvent { recording_id: id, stage: None, phase, progress: 0.0, error: Some(e.clone()), created: None });
            return Err(e);
        }
    };
    let base = if froze.load(Ordering::SeqCst) { 0.5 } else { 0.0 };
    // Audio-only output of a video container keeps the container (mp4 → aac
    // in mp4 plays everywhere); webm stays webm.
    let new_id = rc::new_take_id();
    let ext = output_ext(&src.ext, src.has_video, plan.video != VideoOut::None);
    let file_name = format!("{new_id}.{ext}");
    let out = state.audio_dir.join(&file_name);

    let progress_app = app.cloned();
    let (out2, job2, rid) = (out.clone(), job.clone(), id.to_string());
    let with_video = plan.video != VideoOut::None;
    let ran = tauri::async_runtime::spawn_blocking(move || {
        let mut last = -1.0f64;
        render_to(&plan, &out2, &job2, |f| {
            // ~100 events per render at most.
            if f - last >= 0.01 || (f >= 1.0 && last < 1.0) {
                last = f;
                let progress = base + (1.0 - base) * f;
                emit(progress_app.as_ref(), RenderEvent { recording_id: &rid, phase: "running", stage: Some("mix"), progress, error: None, created: None });
            }
        })?;
        if with_video {
            let _ = edit::make_thumbnail(&out2);
        }
        Ok::<_, String>(edit::probe_duration_ms(&out2))
    })
    .await
    .map_err(|e| e.to_string())
    .and_then(|r| r);
    if let Ok(mut renders) = state.renders.lock() {
        renders.remove(id);
    }
    let duration = match ran {
        Ok(d) => d,
        Err(e) => {
            let phase = if e == CANCELLED { "cancelled" } else { "error" };
            emit(app, RenderEvent { recording_id: id, stage: None, phase, progress: 0.0, error: Some(e.clone()), created: None });
            return Err(e);
        }
    };

    let label = opts
        .label
        .map(|l| l.trim().chars().take(24).collect::<String>())
        .filter(|l| !l.is_empty())
        .unwrap_or_else(|| "edit".into());
    let row = RecordingRow {
        id: new_id,
        name: format!("{} ({label})", src.name),
        file_name,
        ext,
        duration_ms: duration.unwrap_or(src.duration_ms).max(0),
        size_bytes: std::fs::metadata(&out).map(|m| m.len() as i64).unwrap_or(0),
        device: src.device.clone(),
        favorite: false,
        created_at: rc::now_ms(),
        has_video: with_video,
        camera: if with_video && src.has_video { src.camera.clone() } else { None },
        // Copied or re-rendered, the picture keeps its sync with the sound.
        av_offset_ms: if with_video && src.has_video { src.av_offset_ms } else { 0 },
        ref_file_name: None,
        ref_offset_ms: 0,
    };
    let inserted = state.repo.lock().map_err(|e| e.to_string()).and_then(|mut r| r.insert(&row).map_err(|e| e.to_string()));
    if let Err(e) = inserted {
        let _ = std::fs::remove_file(&out);
        let _ = std::fs::remove_file(edit::thumb_path(&out));
        emit(app, RenderEvent { recording_id: id, phase: "error", stage: None, progress: 0.0, error: Some(e.clone()), created: None });
        return Err(e);
    }
    let created = rc::recording_of(state, row);
    emit(app, RenderEvent { recording_id: id, phase: "done", stage: None, progress: 1.0, error: None, created: Some(&created) });
    Ok(created)
}

/// Stop take `id`'s running render (no-op when none runs).
pub fn cancel(state: &RecorderState, id: &str) -> Result<bool, String> {
    let job = state.renders.lock().map_err(|e| e.to_string())?.get(id).cloned();
    Ok(match job {
        Some(j) => {
            j.cancel();
            true
        }
        None => false,
    })
}

#[tauri::command]
pub async fn recorder_render(
    app: tauri::AppHandle,
    state: State<'_, RecorderState>,
    id: String,
    opts: Option<RenderOpts>,
) -> Result<Recording, String> {
    render(Some(&app), &state, &id, opts.unwrap_or_default()).await
}

#[tauri::command]
pub fn recorder_render_cancel(state: State<'_, RecorderState>, id: String) -> Result<bool, String> {
    cancel(&state, &id)
}

#[cfg(test)]
#[path = "render_tests.rs"]
mod tests;
