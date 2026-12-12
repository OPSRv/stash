//! Tests of `track_fx.rs` (pure helpers: keys, host protocol, WAV length).
use super::*;
use crate::modules::recorder::timeline::{apply, default_for, Op, TakeSpec};
use crate::modules::recorder::timeline_fx::FxPlugin;

fn doc() -> Timeline {
    let d = default_for(&TakeSpec { has_video: false, duration_ms: 4_000, ..Default::default() });
    let plugin = FxPlugin { format: "au".into(), path: String::new(), uid: "aufx-dely-appl".into(), name: "AUDelay".into(), vendor: "Apple".into() };
    apply(&d, &[Op::AddTrackFx { track: "a1".into(), plugin, index: None, key: None }]).unwrap()
}

fn a1(d: &Timeline) -> &Track {
    &d.tracks[0]
}

#[test]
fn keys_track_what_shapes_the_wet_sound() {
    let d = doc();
    let id = |_: &SourceRef| "take.m4a|1|100".to_string();
    let dry = dry_key(a1(&d), 4_000, &id);
    let chain = chain_key(a1(&d), TAIL_MS).unwrap();
    // Mixer moves are post-FX: same keys.
    let mixed = apply(&d, &[Op::SetTrack { track: "a1".into(), gain_db: Some(-6.0), pan: Some(0.5), muted: Some(true), solo: None, name: None }]).unwrap();
    assert_eq!(dry_key(a1(&mixed), 4_000, &id), dry);
    assert_eq!(chain_key(a1(&mixed), TAIL_MS).unwrap(), chain);
    // A fade changes the dry sound; a rewritten source file too.
    let faded = apply(&d, &[Op::SetClip { clip: "a1#1".into(), gain_db: None, fade_in_ms: Some(100), fade_out_ms: None, linked: false }]).unwrap();
    assert_ne!(dry_key(a1(&faded), 4_000, &id), dry);
    assert_ne!(dry_key(a1(&d), 4_000, &|_: &SourceRef| "take.m4a|2|100".to_string()), dry);
    assert_ne!(dry_key(a1(&d), 5_000, &id), dry, "programme length");
    // Plugin state / bypass change the chain, not the dry sound.
    let h = "cd".repeat(32);
    let tweaked = apply(&d, &[Op::SetTrackFx { track: "a1".into(), slot: "1".into(), bypass: None, state: Some(h) }]).unwrap();
    assert_ne!(chain_key(a1(&tweaked), TAIL_MS).unwrap(), chain);
    assert_eq!(dry_key(a1(&tweaked), 4_000, &id), dry);
    let off = apply(&d, &[Op::SetTrackFx { track: "a1".into(), slot: "1".into(), bypass: Some(true), state: None }]).unwrap();
    assert_eq!(chain_key(a1(&off), TAIL_MS), None, "all bypassed → dry");
    let chain_off = apply(&d, &[Op::BypassTrackFx { track: "a1".into(), on: true }]).unwrap();
    assert_eq!(chain_key(a1(&chain_off), TAIL_MS), None);
    assert_eq!(cache_name("b:x/1", &dry, &chain), format!("b_x_1-{dry}-{chain}.wav"));
}

#[test]
fn job_and_host_output() {
    let d = doc();
    let slots: Vec<&TrackFxSlot> = a1(&d).fx.iter().collect();
    let j = job_json(Path::new("/w/dry.wav"), Path::new("/c/a1.wav"), &slots, &[Some("QUJD".into())], TAIL_MS);
    assert_eq!(j["input"], "/w/dry.wav");
    assert_eq!(j["tail_ms"], 10_000);
    assert_eq!(j["slots"][0]["uid"], "aufx-dely-appl");
    assert_eq!(j["slots"][0]["state"], "QUJD");
    assert_eq!(j["slots"][0]["bypass"], false);

    assert_eq!(parse_host_progress("progress\t0.5000\trender"), Some((0.5, "render".into())));
    assert_eq!(parse_host_progress("some plugin log"), None);
    assert_eq!(
        parse_host_result("plugin noise\n{\"ok\":true,\"frames\":96000,\"sample_rate\":48000,\"latency\":0,\"tail_frames\":0}\n"),
        HostResult::Ok { frames: 96_000, sample_rate: 48_000 }
    );
    assert_eq!(
        parse_host_result("{\"error\":\"can't load\",\"key\":\"fx1\"}"),
        HostResult::Failed { error: "can't load".into(), key: Some("fx1".into()) }
    );
    assert!(matches!(parse_host_result(""), HostResult::Failed { .. }));
    let tj = TrackJob {
        track_id: "a1".into(),
        track_name: "Guitar".into(),
        dry: "d".into(),
        name: "n".into(),
        out: PathBuf::from("/c/x.wav"),
        dry_path: PathBuf::from("/c/dry-a1-d.wav"),
        slots: a1(&d).fx.clone(),
    };
    let m = failure_message(&tj, "not installed", Some("fx1"));
    assert!(m.contains("AUDelay") && m.contains("Guitar") && m.contains("bypass"), "{m}");
}

#[test]
fn state_blobs_and_wav_length() {
    let dir = std::env::temp_dir().join(format!("stash-trackfx-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let h = store_state(&dir, b"hello").unwrap();
    assert!(tfx::is_state_hash(&h));
    assert_eq!(store_state(&dir, b"hello").unwrap(), h, "content addressed");
    let mut slot = a1(&doc()).fx[0].clone();
    slot.state = Some(h.clone());
    assert_eq!(load_state_b64(&dir, &slot).unwrap().as_deref(), Some("aGVsbG8="));
    // GC keeps young / referenced blobs.
    assert_eq!(gc_states(&dir, &[]), 0, "too young to collect");
    // A 0.5 s float stereo WAV: 24 000 frames × 8 bytes.
    let wav = dir.join("x.wav");
    let mut b = Vec::new();
    b.extend(b"RIFF");
    b.extend(&(36u32 + 192_000).to_le_bytes());
    b.extend(b"WAVEfmt ");
    b.extend(&16u32.to_le_bytes());
    b.extend(&3u16.to_le_bytes());
    b.extend(&2u16.to_le_bytes());
    b.extend(&48_000u32.to_le_bytes());
    b.extend(&(48_000u32 * 8).to_le_bytes());
    b.extend(&8u16.to_le_bytes());
    b.extend(&32u16.to_le_bytes());
    b.extend(b"data");
    b.extend(&192_000u32.to_le_bytes());
    b.resize(b.len() + 192_000, 0);
    std::fs::write(&wav, b).unwrap();
    assert_eq!(wav_len_ms(&wav), Some(500));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn frozen_tracks_replace_their_clips_and_extend_the_output() {
    use crate::modules::recorder::render::{render_filtergraph_for, track_dry_plan, VideoFormat};
    let d = doc();
    let sources = RenderSources { take: "/r/take.m4a".into(), ..Default::default() };
    let dry = track_dry_plan(&d, "a1", &sources, 4_000).unwrap();
    assert_eq!(dry.length_ms, 4_000);
    assert!(dry.graph.ends_with("[c0]apad=whole_dur=4.000,atrim=end=4.000[mix]"), "pre-fader, no limiter: {}", dry.graph);
    assert!(!dry.graph.contains("volume=") && !dry.graph.contains("alimiter"), "{}", dry.graph);

    let frozen: HashMap<String, Frozen> = [("a1".to_string(), Frozen { path: "/c/a1-x-y.wav".into(), len_ms: 6_500 })].into_iter().collect();
    let quiet = apply(&d, &[Op::SetTrack { track: "a1".into(), gain_db: Some(-6.0), pan: None, muted: None, solo: None, name: None }]).unwrap();
    let plan = render_filtergraph_for(&quiet, &sources, 4_000, None, false, &frozen).unwrap();
    assert!(plan.inputs.iter().any(|i| i.path == Path::new("/c/a1-x-y.wav")), "{:?}", plan.inputs);
    assert!(plan.graph.contains("[s1_0]volume=0.501187[t0]"), "the fader follows the frozen file: {}", plan.graph);
    assert!(!plan.graph.contains("atrim=start"), "no clip chains: {}", plan.graph);
    assert_eq!(plan.length_ms, 6_500, "sound only: the tail rings out");
    let vid = Some(VideoFormat { width: 160, height: 120, fps: 30.0 });
    let vdoc = default_for(&TakeSpec { has_video: true, duration_ms: 4_000, ..Default::default() });
    let with_picture = render_filtergraph_for(&vdoc, &sources, 4_000, vid, true, &frozen).unwrap();
    assert_eq!(with_picture.length_ms, 6_500, "the tail rings out under a black-held picture");
    assert_eq!(with_picture.video, crate::modules::recorder::render::VideoOut::Graph);
    let muted = apply(&quiet, &[Op::SetTrack { track: "a1".into(), gain_db: None, pan: None, muted: Some(true), solo: None, name: None }]).unwrap();
    assert_eq!(render_filtergraph_for(&muted, &sources, 4_000, None, false, &frozen).unwrap().length_ms, 4_000, "an unheard tail doesn't count");
}

/// The real pipeline (skipped without ffmpeg or a `--render`-capable
/// workspace build of `stash-fxhost`): a 1 s tone on A1 through Apple's
/// AUDelay is frozen to a float WAV that outlasts the dry sound (the
/// echoes), then a broken plugin fails with the slot's key.
#[test]
fn freezes_through_a_real_au() {
    let Some(ff) = crate::modules::downloader::resolver::find_ffmpeg_dir(&[]) else {
        eprintln!("ffmpeg not available — skipping");
        return;
    };
    let bin = Path::new(env!("CARGO_MANIFEST_DIR")).join("target/debug/stash-fxhost");
    if !bin.is_file() || !probe_host(&bin).render {
        eprintln!("no --render capable stash-fxhost build — skipping");
        return;
    }
    let dir = std::env::temp_dir().join(format!("stash-trackfx-real-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let take = dir.join("take.wav");
    crate::modules::recorder::edit::tests::make_clip(&ff, &take, &["sine=f=440:d=1:r=48000"], &["-af", "volume=0.5"]);
    let base = default_for(&TakeSpec { has_video: false, duration_ms: 1_000, ..Default::default() });
    let plugin = FxPlugin { format: "au".into(), path: String::new(), uid: "61756678-64656C79-6170706C".into(), name: "AUDelay".into(), vendor: "Apple".into() };
    let d = apply(&base, &[Op::AddTrackFx { track: "a1".into(), plugin, index: None, key: None }]).unwrap();
    let ctx = TakeCtx { id: "rec-x".into(), doc: d, sources: RenderSources { take, ..Default::default() }, take_len_ms: 1_000 };
    let tj = plan_track(&dir, &ctx, &ctx.doc.tracks[0]).unwrap();
    std::fs::create_dir_all(tj.out.parent().unwrap()).unwrap();
    let plan = render::track_dry_plan(&ctx.doc, "a1", &ctx.sources, 1_000).unwrap();
    let seen = Mutex::new(Vec::new());
    let job = RenderJob::default();
    freeze_blocking(&ff.join("ffmpeg"), &bin, &dir, &plan, &tj, &job, &|f| seen.lock().unwrap().push(f)).unwrap();
    let len = wav_len_ms(&tj.out).unwrap();
    assert!(len > 1_000 && len <= 1_000 + TAIL_MS, "echo tail rendered: {len} ms");
    assert!(seen.lock().unwrap().iter().any(|f| *f > 0.25), "host progress folded in");
    assert_eq!(wav_len_ms(&tj.dry_path), Some(1_000), "the dry sound is kept for live audition");
    assert!(std::fs::read_dir(tj.out.parent().unwrap()).unwrap().flatten().all(|e| !e.file_name().to_string_lossy().starts_with(".work")), "work dir cleaned");

    let mut broken = tj.clone();
    broken.slots[0].uid = "61756678-7a7a7a7a-6170706c".into();
    broken.out = dir.join("broken.wav");
    let (err, key) = freeze_blocking(&ff.join("ffmpeg"), &bin, &dir, &plan, &broken, &RenderJob::default(), &|_| {}).unwrap_err();
    assert_eq!(key.as_deref(), Some("fx1"), "{err}");
    assert!(!broken.out.exists());
    let _ = std::fs::remove_dir_all(&dir);
}
