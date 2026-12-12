use super::*;
use crate::modules::recorder::timeline::{default_for, BackingSpec, Edge, Op, RefSpec, TakeSpec};

fn spec() -> TakeSpec {
    TakeSpec {
        has_video: true,
        duration_ms: 10_000,
        reference: Some(RefSpec { at_ms: 120, len_ms: Some(9_800), camera: true }),
        backing: vec![
            BackingSpec { id: "bk1".into(), name: "Drums".into(), offset_ms: 2_400, gain: 0.5, muted: false, duration_ms: 8_000 },
            BackingSpec { id: "bk2".into(), name: "Bass".into(), offset_ms: -500, gain: 1.0, muted: false, duration_ms: 0 },
        ],
        media: vec![],
    }
}

const VID: Option<VideoFormat> = Some(VideoFormat { width: 160, height: 120, fps: 30.0 });

fn sources() -> RenderSources {
    RenderSources {
        take: "/r/take.mp4".into(),
        reference: Some("/r/take.ref.m4a".into()),
        backing: [("bk1".to_string(), PathBuf::from("/r/backing/a.wav")), ("bk2".to_string(), PathBuf::from("/r/backing/b.wav"))]
            .into_iter()
            .collect(),
        media: HashMap::new(),
    }
}

#[test]
fn default_document_snapshot() {
    let plan = render_filtergraph(&default_for(&spec()), &sources(), 10_000, VID).unwrap();
    assert_eq!(plan.video, VideoOut::Copy);
    assert_eq!(plan.length_ms, 10_000);
    assert_eq!(
        plan.inputs.iter().map(|i| i.path.clone()).collect::<Vec<_>>(),
        [PathBuf::from("/r/take.mp4"), PathBuf::from("/r/backing/a.wav"), PathBuf::from("/r/backing/b.wav")],
        "the muted reference is not even read"
    );
    let f = MIX_FORMAT;
    let expected = format!(
        "[0:a:0]aresample=async=1:first_pts=0,{f}[s0_0];\
         [1:a:0]{f}[s1_0];\
         [2:a:0]{f}[s2_0];\
         [s0_0]atrim=start=0.000:end=10.000,asetpts=PTS-STARTPTS[c0];\
         [c0]volume=1.000000[t0];\
         [s1_0]atrim=start=0.000:end=8.000,asetpts=PTS-STARTPTS,adelay=delays=2400:all=1[c1];\
         [c1]volume=0.500000[t1];\
         [s2_0]atrim=start=0.500,asetpts=PTS-STARTPTS[c2];\
         [c2]volume=1.000000[t2];\
         [t0][t1][t2]amix=inputs=3:duration=longest:dropout_transition=0:normalize=0,\
         volume=1.000000,apad=whole_dur=10.000,atrim=end=10.000,alimiter=limit=0.944:level=0[mix]"
    );
    assert_eq!(plan.graph, expected);
}

#[test]
fn wet_tails_hold_black_under_the_picture() {
    let doc = default_for(&spec());
    let wet = |len_ms| HashMap::from([("a1".to_string(), Frozen { path: "/r/fx/a1.wav".into(), len_ms })]);
    // A tail past the programme: the copied picture becomes a black-held graph.
    let plan = render_filtergraph_for(&doc, &sources(), 10_000, VID, true, &wet(13_500)).unwrap();
    assert_eq!((plan.video, plan.length_ms), (VideoOut::Graph, 13_500));
    assert!(plan.graph.contains("color=c=black:s=160x120:r=30.000:d=13.500"), "{}", plan.graph);
    assert!(plan.graph.contains("apad=whole_dur=13.500,atrim=end=13.500"));
    // A wet render no longer than the programme keeps the copy.
    let plan = render_filtergraph_for(&doc, &sources(), 10_000, VID, true, &wet(10_000)).unwrap();
    assert_eq!((plan.video, plan.length_ms), (VideoOut::Copy, 10_000));
    // A muted track's tail doesn't stretch anything.
    let muted = tl::apply(&doc, &[Op::SetTrack { track: "a1".into(), gain_db: None, pan: None, muted: Some(true), solo: None, name: None }]).unwrap();
    let plan = render_filtergraph_for(&muted, &sources(), 10_000, VID, true, &wet(13_500)).unwrap();
    assert_eq!((plan.video, plan.length_ms), (VideoOut::Copy, 10_000));
    assert_eq!(output_length_ms(4_000, [3_000, 6_500].into_iter()), 6_500);
    assert_eq!(output_length_ms(4_000, std::iter::empty()), 4_000);
}

#[test]
fn cancelling_a_render_cancels_its_linked_freezes() {
    let parent = Arc::new(RenderJob::default());
    let child = Arc::new(RenderJob::default());
    parent.link(&child);
    assert!(!child.is_cancelled());
    parent.cancel();
    assert!(child.is_cancelled(), "cancel reaches the freeze at once");
    let late = Arc::new(RenderJob::default());
    parent.link(&late);
    assert!(late.is_cancelled(), "a freeze linked after the cancel never starts");
}

#[test]
fn mixer_settings_reach_the_graph() {
    let doc = tl::apply(
        &default_for(&spec()),
        &[
            Op::SetTrack { track: "a1".into(), gain_db: Some(-6.0), pan: Some(-1.0), muted: None, solo: None, name: None },
            Op::SetTrack { track: "ref".into(), gain_db: None, pan: Some(0.5), muted: Some(false), solo: None, name: None },
            Op::SetTrack { track: "Bass".into(), gain_db: None, pan: None, muted: Some(true), solo: None, name: None },
            Op::SetMaster { gain_db: Some(-3.0), muted: None },
        ],
    )
    .unwrap();
    let plan = render_filtergraph(&doc, &sources(), 10_000, VID).unwrap();
    let g = &plan.graph;
    assert!(g.contains("[c0]volume=0.501187,pan=stereo|FL=1.000000*FL+1.000000*FR|FR=0.000000*FL+0.000000*FR[t0];"), "{g}");
    assert!(g.contains("[s1_0]atrim=start=0.000:end=9.800,asetpts=PTS-STARTPTS,adelay=delays=120:all=1[c1];"), "{g}");
    assert!(g.contains("pan=stereo|FL=0.707107*FL+0.000000*FR|FR=0.707107*FL+1.000000*FR[t1]"), "{g}");
    assert!(!g.contains("b.wav") && plan.inputs.len() == 3, "muted bass not read: {:?}", plan.inputs);
    assert!(g.contains("volume=0.707946,apad"), "master −3 dB: {g}");

    // Solo the bass: only it plays, though it is muted.
    let solo = tl::apply(&doc, &[Op::SetTrack { track: "Bass".into(), gain_db: None, pan: None, muted: None, solo: Some(true), name: None }]).unwrap();
    let plan = render_filtergraph(&solo, &sources(), 10_000, VID).unwrap();
    assert_eq!(plan.inputs.len(), 2);
    assert!(plan.graph.contains("[1:a:0]") && !plan.graph.contains("amix=inputs"), "{}", plan.graph);

    // Master mute → silence of the programme's length, picture kept.
    let muted = tl::apply(&doc, &[Op::SetMaster { gain_db: None, muted: Some(true) }]).unwrap();
    let plan = render_filtergraph(&muted, &sources(), 10_000, VID).unwrap();
    assert!(plan.graph.ends_with("volume=0.000000,apad=whole_dur=10.000,atrim=end=10.000,alimiter=limit=0.944:level=0[mix]"), "{}", plan.graph);

    // Everything silent → a null source.
    let mut quiet = default_for(&spec());
    for t in &mut quiet.tracks {
        t.muted = true;
    }
    let plan = render_filtergraph(&quiet, &sources(), 10_000, VID).unwrap();
    assert!(plan.graph.starts_with("anullsrc=r=48000:cl=stereo,volume=1.000000"), "{}", plan.graph);
}

#[test]
fn clip_gain_fades_and_shared_sources() {
    let mut doc = default_for(&spec());
    let mut second = doc.tracks[1].clips[0].clone();
    second.id = "a1:c2".into();
    second.src_in_ms = 1_000;
    second.src_out_ms = 3_000;
    second.at_ms = 5_000;
    second.gain_db = 6.0;
    second.fade_in_ms = 100;
    second.fade_out_ms = 250;
    doc.tracks[1].clips.push(second);
    let plan = render_filtergraph(&doc, &sources(), 10_000, VID).unwrap();
    let g = &plan.graph;
    assert!(g.starts_with(&format!("[0:a:0]aresample=async=1:first_pts=0,{MIX_FORMAT},asplit=2[s0_0][s0_1];")), "{g}");
    assert!(
        g.contains("[s0_1]atrim=start=1.000:end=3.000,asetpts=PTS-STARTPTS,volume=1.995262,afade=t=in:st=0:d=0.100,afade=t=out:st=1.750:d=0.250,adelay=delays=5000:all=1[c1];"),
        "{g}"
    );
    assert!(g.contains("[c0][c1]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0,volume=1.000000[t0];"), "{g}");
}

#[test]
fn audio_takes_and_edited_pictures() {
    let audio = TakeSpec { has_video: false, ..spec() };
    let plan = render_filtergraph(&default_for(&audio), &sources(), 10_000, None).unwrap();
    assert_eq!(plan.video, VideoOut::None);
    let mut doc = default_for(&spec());
    doc.tracks[0].clips[0].src_in_ms = 500;
    assert_eq!(render_filtergraph(&doc, &sources(), 10_000, VID).unwrap().video, VideoOut::Graph, "edited picture");
    let mut missing = sources();
    missing.backing.clear();
    assert!(render_filtergraph(&default_for(&spec()), &missing, 10_000, VID).unwrap_err().contains("missing"));
}

fn cut(doc: &Timeline, from: i64, to: i64, ripple: bool) -> Timeline {
    tl::apply(doc, &[Op::DeleteRange { from_ms: from, to_ms: to, tracks: None, ripple }]).unwrap()
}

#[test]
fn multi_clip_tracks_render_with_gaps() {
    // Lift 3–5 s out of every track: two clips per track, a gap between.
    let doc = cut(&default_for(&spec()), 3_000, 5_000, false);
    let plan = render_filtergraph(&doc, &sources(), 10_000, VID).unwrap();
    assert_eq!((plan.video, plan.length_ms), (VideoOut::Graph, 10_000));
    let g = &plan.graph;
    assert!(g.contains(&format!("[0:a:0]aresample=async=1:first_pts=0,{MIX_FORMAT},asplit=2[s0_0][s0_1];")), "{g}");
    assert!(g.contains("[s0_0]atrim=start=0.000:end=3.000,asetpts=PTS-STARTPTS[c0];"), "{g}");
    assert!(g.contains("[s0_1]atrim=start=5.000:end=10.000,asetpts=PTS-STARTPTS,adelay=delays=5000:all=1[c1];"), "{g}");
    assert!(g.contains("[c0][c1]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0,volume=1.000000[t0];"), "{g}");
    // The picture: a black base of the programme's length, each clip its
    // own seeked input placed on it.
    let windows: Vec<_> = plan.inputs.iter().filter_map(|i| i.window).collect();
    assert_eq!(windows, [(0, 3_000), (5_000, 5_000)]);
    let v0 = plan.inputs.len() - 2;
    assert!(g.contains(";color=c=black:s=160x120:r=30.000:d=10.000,format=yuv420p[vb0]"), "{g}");
    assert!(g.contains(&format!(";[{v0}:v:0]setpts=PTS+0.000/TB,format=yuv420p[vc0];[vb0][vc0]overlay=x=(W-w)/2:y=(H-h)/2:eof_action=pass[vb1]")), "{g}");
    assert!(g.ends_with(&format!(";[{}:v:0]setpts=PTS+5.000/TB,format=yuv420p[vc1];[vb1][vc1]overlay=x=(W-w)/2:y=(H-h)/2:eof_action=pass[vout]", v0 + 1)), "{g}");
    let a = render_args(&plan, Path::new("/r/o.mp4"), "mp4", "libx264").join(" ");
    assert!(a.contains("-ss 5.000 -t 5.000 -i /r/take.mp4"), "{a}");
    assert!(a.contains("-map [vout] -c:v libx264 -preset veryfast -crf 18 -pix_fmt yuv420p -map [mix]"), "{a}");
    assert_eq!(encoders_for(&plan, "mp4"), edit::H264_ENCODERS);
    assert_eq!(encoders_for(&plan, "webm"), [""]);

    // Ripple: the gap closes, the programme is 2 s shorter.
    let rip = render_filtergraph(&cut(&default_for(&spec()), 3_000, 5_000, true), &sources(), 10_000, VID).unwrap();
    assert_eq!(rip.length_ms, 8_000);
    assert!(rip.graph.contains("adelay=delays=3000:all=1"), "{}", rip.graph);
    assert!(rip.graph.contains("d=8.000"), "{}", rip.graph);
}

#[test]
fn a_picture_without_clips_renders_as_sound_only() {
    let doc = tl::apply(&default_for(&spec()), &[Op::DeleteClips { clips: vec!["v1:c".into()], ripple: false, only: true }]).unwrap();
    let plan = render_filtergraph(&doc, &sources(), 10_000, VID).unwrap();
    assert_eq!((plan.video, plan.length_ms), (VideoOut::None, 10_000), "the take's audio still sets the length");
    let a = render_args(&plan, Path::new("/r/o.mp4"), "mp4", "").join(" ");
    assert!(!a.contains("0:v:0") && !a.contains("[vout]"), "{a}");
    // Nothing of the take left at all → the backing lanes' known ends.
    let bare = tl::apply(&doc, &[Op::DeleteClips { clips: vec!["a1:c".into()], ripple: false, only: true }]).unwrap();
    assert_eq!(render_filtergraph(&bare, &sources(), 10_000, VID).unwrap().length_ms, 10_400, "drums end at 2.4 + 8 s");
    let mut empty = bare.clone();
    for t in &mut empty.tracks {
        t.clips.clear();
    }
    assert!(render_filtergraph(&empty, &sources(), 10_000, VID).unwrap_err().contains("empty"));
    // A trimmed take clip shortens the programme.
    let short = tl::apply(&default_for(&spec()), &[Op::TrimClip { clip: "a1:c".into(), edge: Edge::End, to_ms: 6_000, ripple: false }]).unwrap();
    assert_eq!(render_filtergraph(&short, &sources(), 10_000, VID).unwrap().length_ms, 6_000);
}

#[test]
fn args_map_picture_and_mix() {
    let plan = render_filtergraph(&default_for(&spec()), &sources(), 10_000, VID).unwrap();
    let a = render_args(&plan, Path::new("/r/new.render.mp4"), "mp4", "libx264").join(" ");
    assert!(a.starts_with("-nostdin -hide_banner -loglevel error -y -nostats -progress pipe:1 -i /r/take.mp4 -i /r/backing/a.wav"), "{a}");
    assert!(a.ends_with("-map 0:v:0 -c:v copy -map [mix] -c:a aac -b:a 256k -movflags +faststart /r/new.render.mp4"), "{a}");
    assert_eq!(temp_out(Path::new("/r/rec-9.mp4")), PathBuf::from("/r/rec-9.render.mp4"));
}

#[test]
fn parses_progress_lines() {
    assert_eq!(parse_progress("out_time_us=1500000"), Some(Progress::At(1500.0)));
    assert_eq!(parse_progress("out_time_ms=250000\n"), Some(Progress::At(250.0)), "microseconds despite the name");
    assert_eq!(parse_progress("out_time_us=N/A"), None);
    assert_eq!(parse_progress("progress=continue"), None);
    assert_eq!(parse_progress("progress=end"), Some(Progress::End));
    assert_eq!(parse_progress("frame=12"), None);
    assert_eq!(parse_progress("garbage"), None);
    assert_eq!(fraction(500.0, 2_000), 0.25);
    assert_eq!(fraction(5_000.0, 2_000), 1.0);
    assert_eq!(fraction(5.0, 0), 0.0);
}

/// Real ffmpeg (skipped when it isn't installed): a 2 s video take with a
/// silent soundtrack + a full-scale 1 s tone as a backing lane at 0.5 s,
/// −12 dB, panned hard left. The render keeps the picture and the take's
/// length, the tone lands where the preview's gain / panner nodes put it,
/// the right side is silent, a hot lane is limited, and a cancelled
/// render leaves no file behind.
#[test]
fn renders_real_media() {
    let Some(bin) = crate::modules::downloader::resolver::find_ffmpeg_dir(&[]) else {
        eprintln!("ffmpeg not available — skipping");
        return;
    };
    use crate::modules::recorder::edit::tests::make_clip;
    let dir = std::env::temp_dir().join(format!("stash-render-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join("backing")).unwrap();
    let take = dir.join("take.mp4");
    make_clip(
        &bin,
        &take,
        &["testsrc=d=2:s=160x120:r=30", "anullsrc=r=48000:cl=stereo"],
        &["-t", "2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac"],
    );
    let tone = dir.join("backing/tone.wav");
    make_clip(&bin, &tone, &["sine=f=440:d=1:r=44100"], &["-af", "volume=8"]);
    let spec = TakeSpec {
        has_video: true,
        duration_ms: 2_000,
        reference: None,
        backing: vec![BackingSpec { id: "t".into(), name: "Tone".into(), offset_ms: 500, gain: 1.0, muted: false, duration_ms: 1_000 }],
        media: vec![],
    };
    let doc = tl::apply(
        &default_for(&spec),
        &[Op::SetTrack { track: "Tone".into(), gain_db: Some(-12.0), pan: Some(-1.0), muted: None, solo: None, name: None }],
    )
    .unwrap();
    let sources = RenderSources { take: take.clone(), reference: None, backing: [("t".to_string(), tone)].into_iter().collect(), ..Default::default() };
    let plan = render_filtergraph(&doc, &sources, 2_000, VID).unwrap();
    let out = dir.join("out.mp4");
    let job = RenderJob::default();
    let mut seen = Vec::new();
    let ffmpeg = bin.join("ffmpeg");
    let tmp = temp_out(&out);
    run_with_progress(&ffmpeg, &render_args(&plan, &tmp, "mp4", "libx264"), plan.length_ms, &job, |f| seen.push(f)).unwrap();
    std::fs::rename(&tmp, &out).unwrap();
    assert!(seen.last().copied() == Some(1.0), "progress ends at 1: {seen:?}");
    assert_eq!(edit::probe_video_dims(&out), Some((160, 120)));
    let dur = edit::probe_duration_ms(&out).unwrap();
    assert!((1900..=2200).contains(&dur), "duration {dur}");
    let max = edit::parse_max_volume(&edit::ffmpeg_stderr(&edit::volumedetect_args(&out)).unwrap()).unwrap();
    // StereoPanner law on the up-mixed (L = R) tone: hard left folds R
    // into L, so −12 dB lands at ≈ −6 dBFS on the left.
    assert!((-7.5..=-4.5).contains(&max), "−12 dB tone panned hard left, max_volume {max}");
    // Hard left: the right channel is silent.
    let right = std::process::Command::new(&ffmpeg)
        .args(["-hide_banner", "-nostats", "-i"])
        .arg(&out)
        .args(["-af", "pan=mono|c0=FR,volumedetect", "-f", "null", "-"])
        .output()
        .unwrap();
    let right_max = edit::parse_max_volume(&String::from_utf8_lossy(&right.stderr));
    assert!(right_max.is_none_or(|v| v < -60.0), "right channel {right_max:?}");

    // +3.5 dB on a full-scale tone would clip: the limiter holds it
    // under the ceiling (what the old "Export mix" guaranteed).
    let hot = tl::apply(&doc, &[Op::SetTrack { track: "Tone".into(), gain_db: Some(3.5), pan: Some(0.0), muted: None, solo: None, name: None }]).unwrap();
    let plan_hot = render_filtergraph(&hot, &sources, 2_000, VID).unwrap();
    let out_hot = dir.join("hot.mp4");
    run_with_progress(&ffmpeg, &render_args(&plan_hot, &out_hot, "mp4", "libx264"), plan_hot.length_ms, &RenderJob::default(), |_| {}).unwrap();
    let max = edit::parse_max_volume(&edit::ffmpeg_stderr(&edit::volumedetect_args(&out_hot)).unwrap()).unwrap();
    assert!(max > -3.0 && max <= 0.0, "limited, max_volume {max}");

    // Cancelled before it starts: error, no temp file left.
    let job = RenderJob::default();
    job.cancel();
    let out2 = dir.join("out2.mp4");
    let tmp2 = temp_out(&out2);
    let err = run_with_progress(&ffmpeg, &render_args(&plan, &tmp2, "mp4", "libx264"), plan.length_ms, &job, |_| {}).unwrap_err();
    assert_eq!(err, CANCELLED);
    let _ = std::fs::remove_file(&tmp2);
    assert!(!out2.exists());
    let _ = std::fs::remove_dir_all(&dir);
}

/// Real ffmpeg (skipped without it): a 4 s colour-bars take with a tone
/// on its own audio. Lifting 1–2 s leaves a black, silent gap and keeps
/// the length; a ripple delete shortens it; a clip moved before an
/// earlier part of the take renders too.
#[test]
fn renders_cut_video_with_black_silent_gaps() {
    let Some(bin) = crate::modules::downloader::resolver::find_ffmpeg_dir(&[]) else {
        eprintln!("ffmpeg not available — skipping");
        return;
    };
    use crate::modules::recorder::edit::tests::make_clip;
    let dir = std::env::temp_dir().join(format!("stash-render-cuts-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let take = dir.join("take.mp4");
    make_clip(
        &bin,
        &take,
        &["testsrc=d=4:s=160x120:r=30", "sine=f=440:d=4:r=48000"],
        &["-t", "4", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac"],
    );
    let spec = TakeSpec { has_video: true, duration_ms: 4_000, ..TakeSpec::default() };
    let sources = RenderSources { take: take.clone(), ..Default::default() };
    let ffmpeg = bin.join("ffmpeg");
    let render = |doc: &Timeline, name: &str| -> PathBuf {
        let plan = render_filtergraph(doc, &sources, 4_000, VID).unwrap();
        assert_eq!(plan.video, VideoOut::Graph);
        let out = dir.join(name);
        run_with_progress(&ffmpeg, &render_args(&plan, &out, "mp4", "libx264"), plan.length_ms, &RenderJob::default(), |_| {})
            .unwrap_or_else(|e| panic!("{e}\n{}", plan.graph));
        out
    };
    let window_max = |f: &Path, from: &str, len: &str| {
        let mut a = vec!["-hide_banner".to_string(), "-nostats".into(), "-ss".into(), from.into(), "-t".into(), len.into(), "-i".into()];
        a.push(f.to_string_lossy().into_owned());
        a.extend(["-af", "volumedetect", "-f", "null", "-"].map(String::from));
        edit::parse_max_volume(&edit::ffmpeg_stderr(&a).unwrap())
    };
    let black = |f: &Path, from: &str, len: &str| {
        let mut a = vec!["-hide_banner".to_string(), "-nostats".into(), "-ss".into(), from.into(), "-t".into(), len.into(), "-i".into()];
        a.push(f.to_string_lossy().into_owned());
        a.extend(["-vf", "blackdetect=d=0.1:pix_th=0.05", "-an", "-f", "null", "-"].map(String::from));
        edit::ffmpeg_stderr(&a).unwrap().contains("black_start")
    };

    let lifted = render(&cut(&default_for(&spec), 1_000, 2_000, false), "lift.mp4");
    let dur = edit::probe_duration_ms(&lifted).unwrap();
    assert!((3_900..=4_150).contains(&dur), "lift keeps the length: {dur}");
    assert_eq!(edit::probe_video_dims(&lifted), Some((160, 120)));
    assert!(window_max(&lifted, "1.15", "0.7").is_none_or(|v| v < -60.0), "the gap is silent");
    assert!(window_max(&lifted, "2.3", "0.5").is_some_and(|v| v > -20.0), "the tone is back after it");
    assert!(black(&lifted, "1.1", "0.8"), "the gap is black");
    assert!(!black(&lifted, "2.2", "0.8"), "the picture is back after it");

    let rippled = render(&cut(&default_for(&spec), 1_000, 2_000, true), "ripple.mp4");
    let dur = edit::probe_duration_ms(&rippled).unwrap();
    assert!((2_900..=3_150).contains(&dur), "ripple shortens: {dur}");
    assert!(!black(&rippled, "0.5", "2.0"), "no gap left");

    // The last second moved to the front (overwrite): reordered reads.
    let moved = tl::apply(
        &default_for(&spec),
        &[
            Op::SplitAt { at_ms: 3_000, tracks: None, clip: None },
            Op::MoveClip { clip: "a1#2".into(), to_ms: 0, track: None },
        ],
    )
    .unwrap();
    let out = render(&moved, "moved.mp4");
    let dur = edit::probe_duration_ms(&out).unwrap();
    assert!((2_900..=3_150).contains(&dur), "reordered: {dur}");
    let _ = std::fs::remove_dir_all(&dir);
}

fn with_media() -> (TakeSpec, RenderSources) {
    let mut spec = spec();
    spec.media = vec![tl::MediaSpec { id: "m1".into(), duration_ms: 3_000, has_video: true, has_audio: true }];
    let mut src = sources();
    src.media.insert("m1".into(), MediaSource { path: "/r/media/m1.mov".into(), format: None });
    (spec, src)
}

#[test]
fn stacked_pictures_media_and_fades() {
    let (spec, src) = with_media();
    let doc = tl::apply_in(
        &default_for(&spec),
        &[
            Op::AddTrack { kind: TrackKind::Video, name: None, index: None },
            Op::AddTrack { kind: TrackKind::Audio, name: None, index: None },
            Op::InsertClip {
                track: "v2".into(),
                source: tl::SourceRef::media("m1"),
                at_ms: 2_000,
                src_in_ms: None,
                src_out_ms: None,
                linked_track: Some("a2".into()),
            },
            Op::SetClip { clip: "v1#1".into(), gain_db: None, fade_in_ms: Some(500), fade_out_ms: None, linked: false },
        ],
        &crate::modules::recorder::timeline_clips::Bounds::from_spec(&spec),
    )
    .unwrap();
    let plan = render_filtergraph(&doc, &src, 10_000, VID).unwrap();
    assert_eq!(plan.video, VideoOut::Graph);
    let g = &plan.graph;
    // The media's sound is laid on its container clock like the take's.
    let m = plan.inputs.iter().position(|i| i.path == PathBuf::from("/r/media/m1.mov") && i.window.is_none()).unwrap();
    assert!(g.contains(&format!("[{m}:a:0]aresample=async=1:first_pts=0,")), "{g}");
    // Bottom (the take, v1) first, the top track (v2) overlaid last.
    let take_v = g.find("setpts=PTS+0.000/TB,fade=t=in:st=0.000:d=0.500").expect("take picture fades in");
    let media_v = g
        .find("scale=160:120:force_original_aspect_ratio=decrease,pad=160:120:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps=30.000,setpts=PTS+2.000/TB")
        .expect("media scaled to fit, letterboxed");
    assert!(take_v < media_v && g.ends_with("eof_action=pass[vout]"), "{g}");
    assert_eq!(plan.inputs.last().unwrap().window, Some((0, 3_000)));

    // A lone media picture on an audio take renders as video.
    let audio = TakeSpec { has_video: false, ..with_media().0 };
    let doc = tl::apply_in(
        &default_for(&audio),
        &[
            Op::AddTrack { kind: TrackKind::Video, name: None, index: None },
            Op::InsertClip { track: "v2".into(), source: tl::SourceRef::media("m1"), at_ms: 0, src_in_ms: None, src_out_ms: None, linked_track: None },
        ],
        &crate::modules::recorder::timeline_clips::Bounds::from_spec(&audio),
    )
    .unwrap();
    assert_eq!(video_plan(&doc, 10_000, false), VideoOut::Graph);
    let plan = render_filtergraph_for(&doc, &src, 10_000, VID, false, &HashMap::new()).unwrap();
    assert!(plan.graph.contains("[1:v:0]scale=160:120") || plan.graph.contains(":v:0]scale=160:120"), "{}", plan.graph);
    assert_eq!(output_ext("m4a", false, true), "mp4");
    assert_eq!(output_ext("m4a", false, false), "m4a");
    assert_eq!(output_ext("webm", true, true), "webm");
    assert_eq!(output_ext("wav", false, true), "mp4");
}

/// An audio take gains an imported clip (a 320×240 picture + an 880 Hz
/// tone, placed at 1 s, its sound faded in) — the render is an mp4 of
/// the clip's size: black before the clip, the clip's picture after, its
/// tone starting quietly.
#[test]
fn renders_audio_take_with_imported_video() {
    let Some(bin) = crate::modules::downloader::resolver::find_ffmpeg_dir(&[]) else {
        eprintln!("ffmpeg not available — skipping");
        return;
    };
    use crate::modules::recorder::edit::tests::make_clip;
    let dir = std::env::temp_dir().join(format!("stash-render-media-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let take = dir.join("take.m4a");
    make_clip(&bin, &take, &["anullsrc=r=48000:cl=stereo"], &["-t", "3", "-c:a", "aac"]);
    let clip = dir.join("clip.mp4");
    make_clip(
        &bin,
        &clip,
        &["testsrc=d=2:s=320x240:r=25", "sine=f=880:d=2:r=44100"],
        &["-t", "2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac"],
    );
    let spec = TakeSpec {
        has_video: false,
        duration_ms: 3_000,
        media: vec![tl::MediaSpec { id: "m1".into(), duration_ms: 2_000, has_video: true, has_audio: true }],
        ..TakeSpec::default()
    };
    let doc = tl::apply_in(
        &default_for(&spec),
        &[
            Op::AddTrack { kind: TrackKind::Video, name: None, index: None },
            Op::AddTrack { kind: TrackKind::Audio, name: None, index: None },
            Op::InsertClip {
                track: "v2".into(),
                source: tl::SourceRef::media("m1"),
                at_ms: 1_000,
                src_in_ms: None,
                src_out_ms: None,
                linked_track: Some("a2".into()),
            },
            Op::SetClip { clip: "a2#1".into(), gain_db: None, fade_in_ms: Some(1_000), fade_out_ms: None, linked: false },
        ],
        &crate::modules::recorder::timeline_clips::Bounds::from_spec(&spec),
    )
    .unwrap();
    let format = VideoFormat { width: 320, height: 240, fps: 25.0 };
    let mut sources = RenderSources { take: take.clone(), ..Default::default() };
    sources.media.insert("m1".into(), MediaSource { path: clip.clone(), format: Some(format) });
    let plan = render_filtergraph_for(&doc, &sources, 3_000, Some(format), false, &HashMap::new()).unwrap();
    let out = dir.join(format!("out.{}", output_ext("m4a", false, true)));
    run_with_progress(&bin.join("ffmpeg"), &render_args(&plan, &out, "mp4", "libx264"), plan.length_ms, &RenderJob::default(), |_| {})
        .unwrap_or_else(|e| panic!("{e}\n{}", plan.graph));
    let dur = edit::probe_duration_ms(&out).unwrap();
    assert!((2_900..=3_150).contains(&dur), "the programme runs to the clip's end: {dur}");
    assert_eq!(edit::probe_video_dims(&out), Some((320, 240)));
    let probe = |from: &str, len: &str, filter: &[&str]| {
        let mut a = vec!["-hide_banner".to_string(), "-nostats".into(), "-ss".into(), from.into(), "-t".into(), len.into(), "-i".into()];
        a.push(out.to_string_lossy().into_owned());
        a.extend(filter.iter().map(|s| s.to_string()));
        edit::ffmpeg_stderr(&a).unwrap()
    };
    let black = |from: &str, len: &str| probe(from, len, &["-vf", "blackdetect=d=0.1:pix_th=0.05", "-an", "-f", "null", "-"]).contains("black_start");
    let max = |from: &str, len: &str| edit::parse_max_volume(&probe(from, len, &["-af", "volumedetect", "-vn", "-f", "null", "-"]));
    assert!(black("0.1", "0.7"), "black before the clip");
    assert!(!black("1.3", "1.5"), "the clip's picture after");
    let early = max("1.0", "0.15").unwrap_or(-91.0);
    let late = max("2.3", "0.5").unwrap();
    // `sine` peaks at −18 dBFS.
    assert!(late > -24.0 && early < late - 10.0, "the fade-in: {early} → {late}");
    let _ = std::fs::remove_dir_all(&dir);
}
