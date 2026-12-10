//! Combine an FX take (24-bit WAV from the sidecar) with the WebView take
//! (camera video and/or the metronome / drums backing) into one file.
//!
//! The two captures start at slightly different moments; both sides record a
//! wall-clock start time and the FX audio is shifted by the difference (plus
//! the user's manual sync nudge) before it is laid under the video.

use std::path::Path;

/// What the WebView side captured for this take.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WebTake {
    pub has_video: bool,
    /// Backing (metronome / drums) audio is in the web take.
    pub has_audio: bool,
}

/// Audio codec args for a container. Video takes keep the WebView's container
/// (video is stream-copied), so the audio codec must fit it.
fn audio_codec(ext: &str) -> [&'static str; 4] {
    match ext {
        "mp4" | "m4v" | "mov" | "m4a" => ["-c:a", "aac", "-b:a", "256k"],
        _ => ["-c:a", "libopus", "-b:a", "256k"],
    }
}

/// The filter that lines the FX audio up with the web take. `offset_ms > 0`
/// means the FX capture started later, so it is delayed; `< 0` trims its head.
pub fn align_filter(offset_ms: f64) -> String {
    if offset_ms >= 1.0 {
        format!("adelay=delays={}:all=1", offset_ms.round() as i64)
    } else if offset_ms <= -1.0 {
        format!("atrim=start={:.3},asetpts=PTS-STARTPTS", -offset_ms / 1000.0)
    } else {
        "anull".into()
    }
}

/// ffmpeg arguments producing `out` from the web take and the FX WAV.
/// Returns `None` when there is nothing to mix (audio-only take without
/// backing: the FX WAV *is* the take).
pub fn plan(web: &Path, fx: &Path, out: &Path, web_take: WebTake, offset_ms: f64) -> Option<Vec<String>> {
    if !web_take.has_video && !web_take.has_audio {
        return None;
    }
    let p = |x: &Path| x.to_string_lossy().into_owned();
    let mut args: Vec<String> = ["-nostdin", "-hide_banner", "-loglevel", "error", "-y"]
        .iter()
        .map(|s| s.to_string())
        .collect();
    args.extend(["-i".into(), p(web), "-i".into(), p(fx)]);
    let align = align_filter(offset_ms);
    let out_ext = out
        .extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();

    if web_take.has_video {
        // The video decides the length: pad the FX audio, mix in the backing
        // (which lasts exactly as long as the web take), stop with the video.
        let graph = if web_take.has_audio {
            format!("[1:a]{align},apad[fx];[0:a][fx]amix=inputs=2:normalize=0:duration=first,aresample=48000[a]")
        } else {
            format!("[1:a]{align},apad,aresample=48000[a]")
        };
        args.extend(["-filter_complex".into(), graph]);
        args.extend(["-map", "0:v:0", "-map", "[a]", "-c:v", "copy"].map(String::from));
        args.extend(audio_codec(&out_ext).map(String::from));
        args.push("-shortest".into());
    } else {
        // Audio-only take with backing: keep it lossless.
        let graph = format!("[1:a]{align}[fx];[0:a][fx]amix=inputs=2:normalize=0:duration=longest[a]");
        args.extend(["-filter_complex".into(), graph]);
        args.extend(["-map", "[a]", "-c:a", "pcm_s24le"].map(String::from));
    }
    args.push(p(out));
    Some(args)
}

/// Directory holding `ffmpeg` + `ffprobe`. `why` completes the sentence
/// "ffmpeg is needed to …" in the error shown when it isn't installed.
pub fn ffmpeg_dir(why: &str) -> Result<std::path::PathBuf, String> {
    crate::modules::downloader::resolver::find_ffmpeg_dir(
        &crate::modules::converter::commands::downloader_extras(),
    )
    .ok_or_else(|| format!("ffmpeg is needed to {why} — install it in Settings → Downloads"))
}

pub fn run_ffmpeg(args: &[String]) -> Result<(), String> {
    run_ffmpeg_for(args, "combine FX audio with video")
}

/// Run ffmpeg with `args`; on failure returns its last stderr line.
pub fn run_ffmpeg_for(args: &[String], why: &str) -> Result<(), String> {
    let dir = ffmpeg_dir(why)?;
    let output = std::process::Command::new(dir.join("ffmpeg"))
        .args(args)
        .output()
        .map_err(|e| format!("ffmpeg: {e}"))?;
    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr);
        return Err(format!("ffmpeg failed: {}", err.trim().lines().last().unwrap_or("unknown error")));
    }
    Ok(())
}

/// One file to index after an FX take.
#[derive(Debug, Clone)]
pub struct OutFile {
    pub file_name: String,
    pub ext: String,
    pub has_video: bool,
    /// Appended to the take name (the FX-audio sibling of a failed mux).
    pub name_suffix: Option<&'static str>,
}

#[derive(Debug, Clone)]
pub struct Finalized {
    pub files: Vec<OutFile>,
    /// Shown to the user when the result isn't the single combined file.
    pub note: Option<String>,
}

/// Turn the web `.part` file + the FX WAV into the final take file(s).
/// Blocking (runs ffmpeg). Never loses audio: if mixing fails, the web take
/// and the FX WAV are both kept as separate recordings.
#[allow(clippy::too_many_arguments)]
pub fn finalize(
    dir: &Path,
    take_id: &str,
    web_part: &Path,
    web_ext: &str,
    web_bytes: u64,
    has_video: bool,
    web_has_audio: bool,
    fx_wav: &Path,
    offset_ms: f64,
) -> Result<Finalized, String> {
    let web = WebTake { has_video: has_video && web_bytes > 0, has_audio: web_has_audio && web_bytes > 0 };
    let wav_name = format!("{take_id}.wav");
    let (mux_out, final_name, final_ext) = if web.has_video {
        (dir.join(format!("{take_id}.mux.{web_ext}")), format!("{take_id}.{web_ext}"), web_ext.to_string())
    } else {
        (dir.join(format!("{take_id}.mux.wav")), wav_name.clone(), "wav".to_string())
    };
    let Some(args) = plan(web_part, fx_wav, &mux_out, web, offset_ms) else {
        let _ = std::fs::remove_file(web_part);
        std::fs::rename(fx_wav, dir.join(&wav_name)).map_err(|e| format!("finalize take: {e}"))?;
        return Ok(Finalized {
            files: vec![OutFile { file_name: wav_name, ext: "wav".into(), has_video: false, name_suffix: None }],
            note: None,
        });
    };
    match run_ffmpeg(&args) {
        Ok(()) => {
            std::fs::rename(&mux_out, dir.join(&final_name)).map_err(|e| format!("finalize take: {e}"))?;
            let _ = std::fs::remove_file(web_part);
            let _ = std::fs::remove_file(fx_wav);
            Ok(Finalized {
                files: vec![OutFile { file_name: final_name, ext: final_ext, has_video: web.has_video, name_suffix: None }],
                note: None,
            })
        }
        Err(e) => {
            let _ = std::fs::remove_file(&mux_out);
            let web_name = format!("{take_id}.{web_ext}");
            std::fs::rename(web_part, dir.join(&web_name)).map_err(|e| format!("finalize take: {e}"))?;
            let fx_name = format!("{take_id}.fx.wav");
            Ok(Finalized {
                files: vec![
                    OutFile { file_name: web_name, ext: web_ext.to_string(), has_video: web.has_video, name_suffix: None },
                    OutFile { file_name: fx_name, ext: "wav".into(), has_video: false, name_suffix: Some(" (FX audio)") },
                ],
                note: Some(format!("{e}. The video and the FX audio were saved separately.")),
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn joined(v: &[String]) -> String {
        v.join(" ")
    }

    #[test]
    fn align_filter_directions() {
        assert_eq!(align_filter(0.4), "anull");
        assert_eq!(align_filter(120.4), "adelay=delays=120:all=1");
        assert_eq!(align_filter(-250.0), "atrim=start=0.250,asetpts=PTS-STARTPTS");
    }

    #[test]
    fn audio_only_without_backing_needs_no_mux() {
        let w = WebTake { has_video: false, has_audio: false };
        assert!(plan(Path::new("a"), Path::new("b"), Path::new("c.wav"), w, 10.0).is_none());
    }

    #[test]
    fn video_with_backing_mixes_and_copies_video() {
        let w = WebTake { has_video: true, has_audio: true };
        let a = plan(Path::new("/t/w.webm"), Path::new("/t/f.wav"), &PathBuf::from("/t/o.webm"), w, 40.0).unwrap();
        let s = joined(&a);
        assert!(s.contains("[1:a]adelay=delays=40:all=1,apad[fx];[0:a][fx]amix=inputs=2"));
        assert!(s.contains("-map 0:v:0 -map [a] -c:v copy -c:a libopus"));
        assert!(s.ends_with("-shortest /t/o.webm"));
    }

    #[test]
    fn mp4_video_without_backing_uses_aac() {
        let w = WebTake { has_video: true, has_audio: false };
        let a = plan(Path::new("w.mp4"), Path::new("f.wav"), Path::new("o.mp4"), w, -30.0).unwrap();
        let s = joined(&a);
        assert!(s.contains("[1:a]atrim=start=0.030,asetpts=PTS-STARTPTS,apad,aresample=48000[a]"));
        assert!(s.contains("-c:a aac"));
        assert!(!s.contains("amix"));
    }

    #[test]
    fn audio_with_backing_stays_lossless() {
        let w = WebTake { has_video: false, has_audio: true };
        let a = plan(Path::new("w.webm"), Path::new("f.wav"), Path::new("o.wav"), w, 0.0).unwrap();
        let s = joined(&a);
        assert!(s.contains("duration=longest"));
        assert!(s.contains("-c:a pcm_s24le"));
    }

    /// End-to-end through real ffmpeg (skipped when it isn't installed):
    /// every take shape ends up as one file with the right streams.
    #[test]
    fn finalize_muxes_real_media() {
        let have = std::process::Command::new("ffmpeg").arg("-version").output().is_ok_and(|o| o.status.success());
        if !have || crate::modules::downloader::resolver::find_ffmpeg_dir(&[]).is_none() {
            eprintln!("ffmpeg not available — skipping");
            return;
        }
        let dir = std::env::temp_dir().join(format!("stash-fxmux-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let gen = |args: &[&str]| {
            let st = std::process::Command::new("ffmpeg")
                .args(["-hide_banner", "-loglevel", "error", "-y"])
                .args(args)
                .status()
                .unwrap();
            assert!(st.success(), "{args:?}");
        };
        let probe = |p: &Path| -> String {
            let o = std::process::Command::new("ffprobe")
                .args(["-v", "error", "-show_entries", "stream=codec_type,codec_name", "-of", "csv=p=0"])
                .arg(p)
                .output()
                .unwrap();
            String::from_utf8_lossy(&o.stdout).trim().replace('\n', " ")
        };
        let fx_wav = |name: &str| {
            let p = dir.join(name);
            gen(&["-f", "lavfi", "-i", "sine=f=440:d=2:r=48000", "-ac", "2", "-c:a", "pcm_s24le", p.to_str().unwrap()]);
            p
        };

        // Video + backing (webm): video copied, opus audio mixed in.
        let web = dir.join("t1.webm.part");
        gen(&[
            "-f", "lavfi", "-i", "testsrc=d=2:s=160x120:r=15",
            "-f", "lavfi", "-i", "sine=f=220:d=2",
            "-c:v", "libvpx", "-c:a", "libopus", "-f", "webm", web.to_str().unwrap(),
        ]);
        let out = finalize(&dir, "t1", &web, "webm", 1, true, true, &fx_wav("t1.fx.wav"), 120.0).unwrap();
        assert_eq!(out.files.len(), 1, "{:?}", out.note);
        let f = dir.join(&out.files[0].file_name);
        assert_eq!(out.files[0].file_name, "t1.webm");
        let streams = probe(&f);
        assert!(streams.contains("vp8,video") && streams.contains("opus,audio"), "{streams}");
        assert!(!web.exists() && !dir.join("t1.fx.wav").exists());

        // Audio only, no backing: the FX WAV becomes the take.
        let empty = dir.join("t2.wav.part");
        std::fs::write(&empty, b"").unwrap();
        let out = finalize(&dir, "t2", &empty, "wav", 0, false, false, &fx_wav("t2.fx.wav"), 0.0).unwrap();
        assert_eq!(out.files[0].file_name, "t2.wav");
        assert!(probe(&dir.join("t2.wav")).contains("pcm_s24le"));

        // Audio + backing: lossless mix.
        let web = dir.join("t3.webm.part");
        gen(&["-f", "lavfi", "-i", "sine=f=220:d=2", "-c:a", "libopus", "-f", "webm", web.to_str().unwrap()]);
        let out = finalize(&dir, "t3", &web, "webm", 1, false, true, &fx_wav("t3.fx.wav"), -50.0).unwrap();
        assert_eq!(out.files[0].file_name, "t3.wav");
        assert!(probe(&dir.join("t3.wav")).contains("pcm_s24le"));

        // Broken web file: both halves are kept as separate takes.
        let web = dir.join("t4.webm.part");
        std::fs::write(&web, b"not a video").unwrap();
        let out = finalize(&dir, "t4", &web, "webm", 11, true, false, &fx_wav("t4.fx.wav"), 0.0).unwrap();
        assert_eq!(out.files.len(), 2);
        assert!(out.note.is_some());
        assert!(dir.join("t4.webm").exists() && dir.join("t4.fx.wav").exists());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
