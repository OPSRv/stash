//! Agent surface — Recorder: `/record` + `record_control`.
//!
//! Shared helpers live in `crate::modules::telegram::agent_util`.

use std::sync::Arc;

use async_trait::async_trait;
use serde_json::{json, Value};

use crate::modules::telegram::agent_util::{emit_with_ack, reveal_tab, run_slash};
use crate::modules::telegram::commands_registry::{
    CommandHandler, Ctx, InlineButton, InlineKeyboard, Reply,
};
use crate::modules::telegram::state::TelegramState;
use crate::modules::telegram::tools::{Tool, ToolCtx, ToolRegistry};

// -------------------- /record --------------------

/// Payload for the `recorder:remote` event. The embedded Recorder shell starts
/// or stops capture in response. Capture is inherently UI-bound, so this only
/// takes effect once the Studio tab (which hosts the recorder) is mounted.
#[derive(Debug, Clone, Default, serde::Serialize)]
pub struct RecorderRemote {
    pub action: Option<String>,
    /// Input gain as a linear multiplier (`1.0` = unity). When present the
    /// shell applies and persists it; clamped to the supported range there.
    pub gain: Option<f32>,
    /// `"audio"` (audio-only take) or `"video"` (camera + audio take).
    pub mode: Option<String>,
    /// Mix the Metronome / Drum machine into the take.
    pub backing: Option<bool>,
    /// Which interface input feeds the take: `"stereo"`, `"left"` (input 1,
    /// centred) or `"right"` (input 2, centred).
    pub channel: Option<String>,
    /// Count-in before a started take, in bars (0–4; 0 = none).
    pub count_in: Option<u8>,
    /// Cut the silent head/tail when the started take is saved.
    pub auto_trim: Option<bool>,
    /// Show the camera in the floating always-on-top preview window instead
    /// of inside the popup (persisted; opens the camera when turning on in
    /// video mode).
    pub float: Option<bool>,
}

/// Options that ride along with `start`: `count_in <0-4>` (alias `count`)
/// and `auto_trim <on|off>` (alias `autotrim`).
fn parse_start_opts(rest: &[&str]) -> Result<(Option<u8>, Option<bool>), String> {
    let (mut count_in, mut auto_trim) = (None, None);
    let mut it = rest.iter();
    while let Some(key) = it.next() {
        let val = it.next().map(|v| v.to_ascii_lowercase());
        match key.to_ascii_lowercase().as_str() {
            "count_in" | "count" | "countin" => {
                count_in = Some(
                    val.as_deref()
                        .and_then(|v| v.parse::<u8>().ok())
                        .filter(|n| *n <= 4)
                        .ok_or("count_in must be 0–4 bars")?,
                )
            }
            "auto_trim" | "autotrim" => {
                auto_trim = Some(match val.as_deref() {
                    Some("on" | "true" | "1") => true,
                    Some("off" | "false" | "0") => false,
                    _ => return Err("auto_trim must be `on` or `off`".into()),
                })
            }
            other => return Err(format!("unknown option `{other}`")),
        }
    }
    Ok((count_in, auto_trim))
}

/// Parse the recorder settings words shared by `/record` and the tool:
/// `mode audio|video`, `backing on|off`, `channel stereo|1|2`,
/// `float on|off`. Returns
/// `Ok(None)` when `key` isn't a settings word.
fn parse_setting(key: &str, value: Option<&str>) -> Result<Option<RecorderRemote>, String> {
    let v = value.map(|v| v.to_ascii_lowercase());
    let v = v.as_deref();
    let mut p = RecorderRemote::default();
    match key.to_ascii_lowercase().as_str() {
        "mode" => match v {
            Some("audio") | Some("video") => p.mode = v.map(str::to_string),
            _ => return Err("mode must be `audio` or `video`".into()),
        },
        "backing" | "click" => match v {
            Some("on") | Some("true") | Some("1") => p.backing = Some(true),
            Some("off") | Some("false") | Some("0") => p.backing = Some(false),
            _ => return Err("backing must be `on` or `off`".into()),
        },
        "float" | "pip" => match v {
            Some("on") | Some("true") | Some("1") => p.float = Some(true),
            Some("off") | Some("false") | Some("0") => p.float = Some(false),
            _ => return Err("float must be `on` or `off`".into()),
        },
        "channel" => {
            p.channel = Some(
                match v {
                    Some("stereo") => "stereo",
                    Some("1") | Some("left") | Some("l") => "left",
                    Some("2") | Some("right") | Some("r") => "right",
                    _ => return Err("channel must be `stereo`, `1` or `2`".into()),
                }
                .to_string(),
            )
        }
        _ => return Ok(None),
    }
    Ok(Some(p))
}

pub struct RecordCmd;

#[async_trait]
impl CommandHandler for RecordCmd {
    fn name(&self) -> &'static str {
        "record"
    }
    fn description(&self) -> &'static str {
        "Керувати рекордером у Studio. Приклади: `start`, `stop`, `toggle`, `gain 1.5`, `track list`, `track drums 8`, `float on`, `mix`."
    }
    fn usage(&self) -> &'static str {
        "/record [start|stop|toggle|video|audio [count_in <0-4>] [auto_trim <on|off>]|gain <0..2>|mode <audio|video>|backing <on|off>|channel <stereo|1|2>|float <on|off>|track …|mix [take]]\n\
         /record track [list|add <path>|drums [bars]|remove <n|name>|gain <n|name> <0..1>|mute <n|name>|unmute <n|name>|offset <n|name> <ms>] [take <id>]"
    }
    fn dangerous(&self, args: &str) -> bool {
        // Removing a lane from a saved take (session lanes are scratch).
        let t: Vec<String> = args.split_whitespace().map(str::to_ascii_lowercase).collect();
        t.first().is_some_and(|w| w == "track")
            && t.get(1).is_some_and(|w| w == "remove" || w == "rm")
            && t.iter().any(|w| w == "take")
    }
    async fn handle(&self, ctx: Ctx, args: &str) -> Reply {
        let mut toks = args.split_whitespace();
        let first = toks.next();

        // Backing tracks: `/record track …`, `/record mix [take]`.
        if let Some(word @ ("track" | "tracks" | "mix")) = first.map(str::to_ascii_lowercase).as_deref() {
            let rest: Vec<&str> = toks.collect();
            let parsed = if word == "mix" {
                Ok(json!({ "action": "export_mix", "take_id": rest.first() }))
            } else {
                parse_track_args(&rest)
            };
            return match parsed {
                Ok(v) => match tracks_action(&ctx.app, &v).await {
                    Ok(out) => Reply::text(out.get("result").and_then(Value::as_str).unwrap_or("Done.").to_string()),
                    Err(e) => Reply::text(format!("⚠️ {e}")),
                },
                Err(e) => Reply::text(format!("⚠️ {e}\nUsage: {}", self.usage())),
            };
        }

        // `gain <n>` sets the input level (linear multiplier) without touching
        // capture — applies live to an in-flight take and persists for the next.
        if first.is_some_and(|t| t.eq_ignore_ascii_case("gain")) {
            let raw = toks.next();
            let gain = match raw.and_then(|v| v.parse::<f32>().ok()) {
                Some(g) if g.is_finite() => g.clamp(0.0, 2.0),
                _ => {
                    return Reply::text(format!(
                        "⚠️ потрібне число для gain (наприклад `1.5`)\nВикористання: {}",
                        self.usage()
                    ))
                }
            };
            reveal_tab(&ctx.app, "studio");
            let payload = RecorderRemote {
                gain: Some(gain),
                ..Default::default()
            };
            let ack = emit_recorder(&ctx.app, &payload).await;
            let Some(recording) = ack else {
                return record_card(RECORDER_NO_ACK.to_string());
            };
            return record_card(format!(
                "🎚 Підсилення → {}%.{}",
                (gain * 100.0).round() as i64,
                if recording { "\n🔴 Йде запис." } else { "" }
            ));
        }

        // Settings words change the capture setup without starting a take.
        if let Some(key) = first {
            match parse_setting(key, toks.clone().next()) {
                Err(e) => return Reply::text(format!("⚠️ {e}\nUsage: {}", self.usage())),
                Ok(Some(payload)) => {
                    reveal_tab(&ctx.app, "studio");
                    return record_card(match emit_recorder(&ctx.app, &payload).await {
                        None => RECORDER_NO_ACK.to_string(),
                        Some(rec) => format!(
                            "⚙️ Recorder: {key} → {}.{}",
                            toks.next().unwrap_or_default(),
                            if rec { "\n🔴 Recording." } else { "" }
                        ),
                    });
                }
                Ok(None) => {}
            }
        }

        // `/record video` / `/record audio` — switch mode and start in one go.
        let mode = first
            .map(str::to_ascii_lowercase)
            .filter(|t| t == "video" || t == "audio");

        let action = match first.filter(|_| mode.is_none()) {
            // Bare `/record` toggles — the most common quick action.
            None => "toggle".to_string(),
            Some(tok) => match tok.to_ascii_lowercase().as_str() {
                "start" | "rec" | "record" => "start".to_string(),
                "stop" | "save" => "stop".to_string(),
                "toggle" => "toggle".to_string(),
                other => {
                    return Reply::text(format!(
                        "⚠️ невідома дія `{other}`\nВикористання: {}",
                        self.usage()
                    ))
                }
            },
        };
        // Reveal + mount the Studio tab (which hosts the recorder shell)
        // so its `recorder:remote` listener is attached before we emit.
        reveal_tab(&ctx.app, "studio");
        let action = if mode.is_some() { "start".to_string() } else { action };
        let rest: Vec<&str> = toks.collect();
        let (count_in, auto_trim) = match parse_start_opts(&rest) {
            Ok(o) => o,
            Err(e) => return Reply::text(format!("⚠️ {e}\nUsage: {}", self.usage())),
        };
        let payload = RecorderRemote {
            action: Some(action.clone()),
            mode,
            count_in,
            auto_trim,
            ..Default::default()
        };
        // The shell acks with the phase it ended up in, so a toggle reports
        // what actually happened instead of guessing.
        record_card(match emit_recorder(&ctx.app, &payload).await {
            None => RECORDER_NO_ACK.to_string(),
            Some(true) => "🔴 Запис почато.".to_string(),
            Some(false) if action == "start" => "⚠️ Запис не стартував.".to_string(),
            Some(false) => "⏹ Запис зупинено й збережено.".to_string(),
        })
    }
}

const RECORDER_NO_ACK: &str =
    "⚠️ Рекордер не відповів — відкрий Stash → Studio.";

/// Deliver a `recorder:remote` payload with retries until the (lazy) Studio
/// tab mounts and acks. Returns the shell's `recording` flag, or `None` when
/// nothing answered in time.
async fn emit_recorder(app: &tauri::AppHandle, payload: &RecorderRemote) -> Option<bool> {
    let value = serde_json::to_value(payload).unwrap_or_default();
    let ack = emit_with_ack(app, "recorder:remote", value, std::time::Duration::from_secs(4)).await?;
    Some(ack.get("recording").and_then(|v| v.as_bool()).unwrap_or(false))
}

/// Explicit start/stop (idempotent) rather than toggle — a stale card must
/// never flip the recorder.
fn record_card(text: String) -> Reply {
    let b = |text: &str, args: &str| InlineButton::new(text, format!("refresh:record:{args}"));
    Reply {
        text,
        keyboard: Some(InlineKeyboard {
            rows: vec![
                vec![b("🔴 Запис", "start"), b("⏹ Стоп", "stop")],
                vec![b("🎥 Video", "video"), b("🎙 Audio", "audio")],
                vec![
                    b("🎚 50%", "gain 0.5"),
                    b("🎚 100%", "gain 1"),
                    b("🎚 150%", "gain 1.5"),
                ],
            ],
        }),
        ..Default::default()
    }
}

// -------------------- record_control tool --------------------

pub struct RecordControl;

#[async_trait]
impl Tool for RecordControl {
    fn name(&self) -> &'static str {
        "record_control"
    }
    fn description(&self) -> &'static str {
        "Control the recorder in the Studio tab: audio-only takes or quick \
         video takes (camera / iPhone Continuity Camera + the audio interface). \
         `action:\"start\"` begins a take, `action:\"stop\"` ends and saves it. \
         `mode` picks `audio` or `video` (applied before `action`, so \
         mode:video + action:start records a video). `backing:true` mixes the \
         Metronome / Drum machine into the take (latency-compensated); false \
         records only the input. `channel` picks the interface input: `stereo`, \
         `left` (input 1, centred) or `right` (input 2, centred) — use left/right \
         for a guitar or mic plugged into one input of a stereo interface. \
         `gain` sets the input level as a linear multiplier (1.0 = unity, range \
         0..2), live and persisted. `float:true` shows the camera in a small \
         floating always-on-top preview window (movable to any monitor, with \
         REC/Stop, timer, count-in and level on it) instead of inside the app \
         window, opening the camera when in video mode; `float:false` puts the \
         preview back in the window. Settings persist for later takes. Start the \
         metronome or drums with their own tools. Capture runs on the user's \
         machine — it only takes effect while the app window is open. \
         Editing saved takes (works with the window closed): \
         `action:\"set_av_offset\"` with `offset_ms` sets a video take's TOTAL \
         audio/video sync offset (lossless; positive delays the audio when the \
         sound comes before the picture, negative delays the video; range \
         ±2000 ms; 0 undoes it). `action:\"trim\"` with `start_ms` / `end_ms` \
         keeps only that window of a take (re-encodes, destructive). \
         `action:\"crop\"` exports a cropped copy of a video take as a NEW take \
         (original untouched) for Reels/Shorts or close-ups: `aspect` \
         (`9:16`, `1:1`, `4:5`, `16:9`) picks the largest such rect in the \
         frame, `zoom` (1–3, default 1) tightens it, `focus_x` / `focus_y` \
         (0..1, default 0.5) centre it (e.g. focus_x 0.3 = left third, where the \
         fretting hand is), optional `start_ms` / `end_ms` export only that \
         window. `action:\"autosync\"` lines a video take's audio up with the \
         picture automatically (cross-correlates it with the reference the \
         camera's own mic — or the Mac's — recorded during the take) and, unless \
         `apply:false`, applies the found offset when confident; a low-confidence \
         result changes nothing (advise clapping once at the start of the next \
         take). Audio takes also record a reference from the Mac's built-in mic \
         beside the interface; `autosync` on one changes nothing and reports \
         where the first click lands on each and how many ms apart they are. \
         Edits target `take_id`, or the latest take when omitted (latest \
         video take for set_av_offset / crop; latest take with a reference \
         for autosync). With `action:\"start\"`: \
         `count_in` (0–4 bars) plays a count-in before capture, `auto_trim:true` \
         cuts the silent head/tail (reaching for the guitar / for Stop) when \
         the take is saved. Backing tracks to record over (audio files, Drums \
         grooves) and \"export mix\" are managed with `record_tracks`."
    }
    fn schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["start", "stop", "toggle", "set_av_offset", "trim", "crop", "autosync"]
                },
                "take_id": {
                    "type": "string",
                    "description": "Take to edit (set_av_offset / trim / crop / autosync); omitted = latest take (latest video take for set_av_offset / crop, latest take with a reference mic for autosync)."
                },
                "apply": {
                    "type": "boolean",
                    "description": "autosync: apply the found offset when confident (default true); false only reports it."
                },
                "offset_ms": {
                    "type": "integer",
                    "minimum": -2000,
                    "maximum": 2000,
                    "description": "set_av_offset: total A/V offset; > 0 delays audio, < 0 delays video."
                },
                "start_ms": { "type": "integer", "minimum": 0, "description": "trim / crop: window start." },
                "end_ms": { "type": "integer", "minimum": 1, "description": "trim / crop: window end." },
                "aspect": {
                    "type": "string",
                    "enum": ["9:16", "1:1", "4:5", "16:9"],
                    "description": "crop: output aspect (9:16 Reels/Shorts, 4:5 feed, 1:1 square, 16:9 landscape)."
                },
                "zoom": { "type": "number", "minimum": 1, "maximum": 3, "description": "crop: 1 = largest rect of that aspect, 2 = half the size (closer)." },
                "focus_x": { "type": "number", "minimum": 0, "maximum": 1, "description": "crop: horizontal centre, 0 = left edge, 1 = right edge." },
                "focus_y": { "type": "number", "minimum": 0, "maximum": 1, "description": "crop: vertical centre, 0 = top, 1 = bottom." },
                "count_in": { "type": "integer", "minimum": 0, "maximum": 4, "description": "start: count-in bars before capture." },
                "auto_trim": { "type": "boolean", "description": "start: cut the silent head/tail when the take is saved." },
                "gain": {
                    "type": "number",
                    "minimum": 0,
                    "maximum": 2,
                    "description": "Input gain multiplier; 1.0 = unity."
                },
                "mode": { "type": "string", "enum": ["audio", "video"] },
                "backing": {
                    "type": "boolean",
                    "description": "Mix the metronome / drum machine into the take."
                },
                "channel": { "type": "string", "enum": ["stereo", "left", "right"] },
                "float": {
                    "type": "boolean",
                    "description": "Floating always-on-top camera preview window (true) or the in-app preview (false)."
                }
            },
            "additionalProperties": false
        })
    }
    async fn invoke(&self, ctx: &ToolCtx, args: Value) -> Result<Value, String> {
        let action = args.get("action").and_then(|v| v.as_str());
        if let Some(a @ ("set_av_offset" | "trim" | "crop" | "autosync")) = action {
            let app = ctx.app.as_ref().ok_or("app handle unavailable")?;
            return edit_take(app, a, &args).await;
        }
        let gain = args.get("gain").and_then(|v| v.as_f64());
        let mode = args.get("mode").and_then(|v| v.as_str());
        let backing = args.get("backing").and_then(|v| v.as_bool());
        let channel = args.get("channel").and_then(|v| v.as_str());
        let float = args.get("float").and_then(|v| v.as_bool());
        if action.is_none()
            && gain.is_none()
            && mode.is_none()
            && backing.is_none()
            && channel.is_none()
            && float.is_none()
        {
            return Err("provide `action`, `mode`, `backing`, `channel`, `float` and/or `gain`".to_string());
        }
        // Setup first so a combined "video take with the click" request starts
        // with the right configuration.
        let mut out = Value::Null;
        if let Some(m) = mode {
            out = run_slash(ctx, "record", &format!("mode {m}")).await?;
        }
        if let Some(b) = backing {
            out = run_slash(ctx, "record", &format!("backing {}", if b { "on" } else { "off" })).await?;
        }
        if let Some(c) = channel {
            out = run_slash(ctx, "record", &format!("channel {c}")).await?;
        }
        if let Some(f) = float {
            out = run_slash(ctx, "record", &format!("float {}", if f { "on" } else { "off" })).await?;
        }
        if let Some(g) = gain {
            out = run_slash(ctx, "record", &format!("gain {g}")).await?;
        }
        if let Some(action) = action {
            let mut cmd = action.to_string();
            if matches!(action, "start" | "toggle") {
                if let Some(n) = args.get("count_in").and_then(Value::as_u64) {
                    cmd.push_str(&format!(" count_in {}", n.min(4)));
                }
                if let Some(t) = args.get("auto_trim").and_then(Value::as_bool) {
                    cmd.push_str(if t { " auto_trim on" } else { " auto_trim off" });
                }
            }
            out = run_slash(ctx, "record", &cmd).await?;
        }
        Ok(out)
    }
}

/// `set_av_offset` / `trim` / `crop` / `autosync` on a stored take — same core
/// fns as the `recorder_set_av_offset` / `recorder_trim` / `recorder_crop` /
/// `recorder_autosync` commands.
async fn edit_take(app: &tauri::AppHandle, action: &str, args: &Value) -> Result<Value, String> {
    use crate::modules::recorder::commands::{self as rc, RecorderState};
    use crate::modules::recorder::edit;
    let st = app
        .try_state::<RecorderState>()
        .ok_or("the recorder is not available")?;
    let take_id = args.get("take_id").and_then(Value::as_str);
    let take = if action == "autosync" {
        rc::take_or_latest_with_reference(&st, take_id)?
    } else {
        rc::take_or_latest(&st, take_id, action != "trim")?
    };
    let id = take.id.clone();
    let int = |k: &str| args.get(k).and_then(Value::as_i64).ok_or(format!("`{action}` needs `{k}`"));
    if action == "autosync" && !take.has_video {
        // No picture to move the audio against: report how far apart the
        // first clicks of the interface audio and the reference mic are.
        let gap = rc::click_gap(&st, &id).await?;
        return Ok(json!({
            "result": click_gap_text(&take.name, gap),
            "main_click_ms": gap.main_ms,
            "reference_click_ms": gap.reference_ms,
            "delta_ms": gap.delta_ms,
            "applied": false,
            "take": { "id": take.id, "name": take.name, "has_video": false }
        }));
    }
    if action == "autosync" {
        let found = rc::autosync(&st, &id).await?;
        let apply = args.get("apply").and_then(Value::as_bool).unwrap_or(true);
        let rec = if found.confident && apply {
            rc::set_av_offset(&st, &id, found.offset_ms).await?
        } else {
            take
        };
        return Ok(json!({
            "result": autosync_text(&rec.name, found, apply),
            "offset_ms": found.offset_ms,
            "confidence": found.confidence,
            "applied": found.confident && apply,
            "take": { "id": rec.id, "name": rec.name, "av_offset_ms": rec.av_offset_ms }
        }));
    }
    let rec = match action {
        "trim" => rc::trim(&st, &id, int("start_ms")?, int("end_ms")?).await?,
        "crop" => {
            let aspect_name = args.get("aspect").and_then(Value::as_str).ok_or("`crop` needs `aspect`")?;
            let aspect = edit::parse_aspect(aspect_name)
                .ok_or_else(|| format!("unknown aspect `{aspect_name}` — use 9:16, 1:1, 4:5 or 16:9"))?;
            let num = |k: &str, d: f64| args.get(k).and_then(Value::as_f64).unwrap_or(d);
            let path = std::path::PathBuf::from(&take.file_path);
            let (fw, fh) = tauri::async_runtime::spawn_blocking(move || edit::probe_video_dims(&path))
                .await
                .map_err(|e| e.to_string())?
                .ok_or("couldn't read the video size — is ffmpeg installed?")?;
            let rect = edit::aspect_rect(aspect, fw, fh, num("zoom", 1.0), num("focus_x", 0.5), num("focus_y", 0.5));
            let opt = |k: &str| args.get(k).and_then(Value::as_i64);
            rc::crop(&st, &id, rect, opt("start_ms"), opt("end_ms"), Some(aspect_name.trim().to_string())).await?
        }
        _ => rc::set_av_offset(&st, &id, int("offset_ms")?).await?,
    };
    Ok(json!({
        "result": match action {
            "trim" => format!("Trimmed \"{}\" to {:.2} s.", rec.name, rec.duration_ms as f64 / 1000.0),
            "crop" => format!(
                "Exported \"{}\" ({:.2} s) as a new take; the original is untouched.",
                rec.name,
                rec.duration_ms as f64 / 1000.0
            ),
            _ => format!("A/V offset of \"{}\" is now {} ms.", rec.name, rec.av_offset_ms),
        },
        "take": {
            "id": rec.id,
            "name": rec.name,
            "duration_ms": rec.duration_ms,
            "av_offset_ms": rec.av_offset_ms,
            "has_video": rec.has_video,
        }
    }))
}

/// Human summary of an audio take's first-click comparison.
fn click_gap_text(name: &str, gap: crate::modules::recorder::tracks::ClickGap) -> String {
    let at = |ms: Option<f64>| ms.map_or("not found".to_string(), |m| format!("{:.2} s", m / 1000.0));
    match gap.delta_ms {
        Some(d) => format!(
            "\"{name}\" is an audio take: first click at {} on the interface audio and {} on the reference mic — \
             the interface audio is {} ms {} (nothing to apply without a picture).",
            at(gap.main_ms),
            at(gap.reference_ms),
            d.abs().round(),
            if d >= 0.0 { "later" } else { "earlier" }
        ),
        None => format!(
            "\"{name}\" is an audio take: first click {} on the interface audio, {} on the reference mic — \
             no comparable pair. Clap once at the start of the next take.",
            at(gap.main_ms),
            at(gap.reference_ms)
        ),
    }
}

/// Human summary of an auto-sync run for the assistant.
fn autosync_text(name: &str, found: crate::modules::recorder::tracks::SyncResult, apply: bool) -> String {
    let pct = (found.confidence * 100.0).round();
    match (found.confident, apply) {
        (true, true) => format!("Auto-synced \"{name}\": A/V offset is now {} ms (confidence {pct}%).", found.offset_ms),
        (true, false) => format!("Auto-sync suggests {} ms for \"{name}\" (confidence {pct}%); not applied.", found.offset_ms),
        (false, _) => format!(
            "Couldn't find a reliable sync point in \"{name}\" (confidence {pct}%); nothing changed. \
             Clap once at the start of the next take."
        ),
    }
}

// -------------------- backing tracks: /record track + record_tracks --------------------

/// `/record track <verb> [target] [value] [take <id>]` → `record_tracks` args.
fn parse_track_args(rest: &[&str]) -> Result<Value, String> {
    // Pull a trailing-or-anywhere `take <id>` out first.
    let mut words: Vec<&str> = Vec::new();
    let mut take: Option<&str> = None;
    let mut it = rest.iter();
    while let Some(w) = it.next() {
        if w.eq_ignore_ascii_case("take") {
            take = Some(it.next().copied().ok_or("`take` needs a take id")?);
        } else {
            words.push(w);
        }
    }
    let verb = words.first().map(|w| w.to_ascii_lowercase()).unwrap_or_else(|| "list".into());
    let args = &words[words.len().min(1)..];
    let mut v = json!({ "take_id": take });
    let need = |n: usize, what: &str| -> Result<(), String> {
        if args.len() < n { Err(format!("`{verb}` needs {what}")) } else { Ok(()) }
    };
    match verb.as_str() {
        "list" | "ls" => v["action"] = json!("list_tracks"),
        "add" => {
            need(1, "a file path")?;
            v["action"] = json!("add_track");
            v["kind"] = json!("file");
            v["path"] = json!(args.join(" "));
        }
        "drums" | "groove" => {
            v["action"] = json!("add_track");
            v["kind"] = json!("drums");
            if let Some(b) = args.first() {
                v["bars"] = json!(b.parse::<u64>().map_err(|_| "bars must be a whole number")?);
            }
        }
        "remove" | "rm" | "delete" => {
            need(1, "a track (number or name)")?;
            v["action"] = json!("remove_track");
            v["track"] = json!(args.join(" "));
        }
        "mute" | "unmute" => {
            need(1, "a track (number or name)")?;
            v["action"] = json!("track_mute");
            v["track"] = json!(args.join(" "));
            v["muted"] = json!(verb == "mute");
        }
        "gain" | "volume" | "offset" => {
            need(2, "a track and a value")?;
            let (target, value) = args.split_at(args.len() - 1);
            let n: f64 = value[0].parse().map_err(|_| format!("`{}` is not a number", value[0]))?;
            v["track"] = json!(target.join(" "));
            if verb == "offset" {
                v["action"] = json!("track_offset");
                v["offset_ms"] = json!(n.round() as i64);
            } else {
                v["action"] = json!("track_gain");
                v["gain"] = json!(n);
            }
        }
        "mix" | "export" => v["action"] = json!("export_mix"),
        other => return Err(format!("unknown track action `{other}`")),
    }
    Ok(v)
}

/// Resolve a lane by id, 1-based position or (case-insensitive) name fragment.
fn find_track<'a>(
    list: &'a [crate::modules::recorder::backing::BackingTrack],
    query: &str,
) -> Result<&'a crate::modules::recorder::backing::BackingTrack, String> {
    let q = query.trim().to_lowercase();
    if let Some(t) = list.iter().find(|t| t.id == query.trim()) {
        return Ok(t);
    }
    if let Ok(n) = q.parse::<usize>() {
        return list.get(n.wrapping_sub(1)).ok_or_else(|| format!("there is no backing track #{n}"));
    }
    list.iter()
        .find(|t| t.name.to_lowercase() == q)
        .or_else(|| list.iter().find(|t| t.name.to_lowercase().contains(&q)))
        .ok_or_else(|| format!("no backing track matching \"{query}\""))
}

fn describe_tracks(scope: &str, list: &[crate::modules::recorder::backing::BackingTrack]) -> String {
    if list.is_empty() {
        return format!("{scope}: no backing tracks.");
    }
    let mut out = format!("{scope}:");
    for (i, t) in list.iter().enumerate() {
        out.push_str(&format!(
            "\n{}. {} — {:.1} s, gain {}%, offset {} ms{}",
            i + 1,
            t.name,
            t.duration_ms as f64 / 1000.0,
            (t.gain * 100.0).round(),
            t.offset_ms,
            if t.muted { " (muted)" } else { "" }
        ));
    }
    out
}

/// Payload of `recorder:tracks:remote` — work only the open Recorder can do
/// (rendering the Drums groove happens in the WebView).
#[derive(Debug, Clone, serde::Serialize)]
struct TracksRemote {
    action: &'static str,
    bars: u32,
}

/// Default / bounds for a rendered Drums groove, bars.
const DRUMS_BARS_DEFAULT: u32 = 8;
const DRUMS_BARS_MAX: u32 = 64;

/// Shared by `/record track` and `record_tracks`. Session lanes (no
/// `take_id`) and take lanes live in the recorder DB, so everything but
/// rendering a Drums groove works with the window closed.
async fn tracks_action(app: &tauri::AppHandle, args: &Value) -> Result<Value, String> {
    use crate::modules::recorder::backing;
    use crate::modules::recorder::commands::{self as rc, RecorderState};
    use crate::modules::recorder::repo::TrackPatch;
    let st = app.try_state::<RecorderState>().ok_or("the recorder is not available")?;
    let action = args.get("action").and_then(Value::as_str).ok_or("missing `action`")?;
    let take_id = args
        .get("take_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if action == "export_mix" {
        let take = rc::take_or_latest(&st, take_id.as_deref(), false)?;
        let rec = backing::export_mix(&st, &take.id).await?;
        let _ = app.emit("recorder:created", &rec);
        return Ok(json!({
            "result": format!(
                "Exported \"{}\" ({:.2} s) with its backing tracks mixed in, as a new take; the original is untouched.",
                rec.name,
                rec.duration_ms as f64 / 1000.0
            ),
            "take": { "id": rec.id, "name": rec.name, "duration_ms": rec.duration_ms }
        }));
    }
    // Validate the take up front so a typo never silently hits the session.
    let (scope, take_name) = match take_id.as_deref() {
        Some(id) => {
            let t = rc::take_or_latest(&st, Some(id), false)?;
            (Some(t.id), t.name)
        }
        None => (None, String::new()),
    };
    let scope_label = if scope.is_some() { format!("Take \"{take_name}\"") } else { "Next take (session)".to_string() };
    let list = backing::list(&st, scope.as_deref())?;
    let pick = || {
        let q = args
            .get("track")
            .and_then(|v| v.as_str().map(str::to_string).or_else(|| v.as_u64().map(|n| n.to_string())))
            .ok_or_else(|| format!("`{action}` needs `track` (number, name or id)"))?;
        find_track(&list, &q).cloned()
    };
    let text = match action {
        "list_tracks" => {
            return Ok(json!({ "result": describe_tracks(&scope_label, &list), "tracks": list }));
        }
        "add_track" => {
            let kind = args.get("kind").and_then(Value::as_str).unwrap_or("file");
            if kind == "drums" {
                if scope.is_some() {
                    return Err("a Drums groove can only be added to the next take (omit take_id)".into());
                }
                let bars = args
                    .get("bars")
                    .and_then(Value::as_u64)
                    .map_or(DRUMS_BARS_DEFAULT, |b| (b as u32).clamp(1, DRUMS_BARS_MAX));
                reveal_tab(app, "studio");
                let payload = serde_json::to_value(TracksRemote { action: "add_drums", bars }).unwrap_or_default();
                let ack = emit_with_ack(app, "recorder:tracks:remote", payload, std::time::Duration::from_secs(10))
                    .await
                    .ok_or("the recorder didn't answer — open Stash → Studio and try again")?;
                if let Some(e) = ack.get("error").and_then(Value::as_str) {
                    return Err(e.to_string());
                }
                format!(
                    "Added \"{}\" under the next take.",
                    ack.get("name").and_then(Value::as_str).unwrap_or("Drums")
                )
            } else {
                let path = args.get("path").and_then(Value::as_str).ok_or("`add_track` with kind file needs `path`")?;
                let path = path.trim();
                let expanded = match path.strip_prefix("~/") {
                    Some(rest) => dirs_next::home_dir().map(|h| h.join(rest)).unwrap_or_else(|| path.into()),
                    None => std::path::PathBuf::from(path),
                };
                let name = args.get("name").and_then(Value::as_str);
                let t = backing::import_file(Some(app), &st, &expanded, name, scope.clone()).await?;
                format!("Added \"{}\" ({:.1} s) to {}.", t.name, t.duration_ms as f64 / 1000.0, scope_label.to_lowercase())
            }
        }
        "remove_track" => {
            let t = pick()?;
            backing::remove(Some(app), &st, &t.id)?;
            format!("Removed \"{}\" from {}.", t.name, scope_label.to_lowercase())
        }
        "track_gain" | "track_mute" | "track_offset" => {
            let t = pick()?;
            let mut patch = TrackPatch::default();
            match action {
                "track_gain" => {
                    let g = args.get("gain").and_then(Value::as_f64).ok_or("`track_gain` needs `gain` (0..1)")?;
                    patch.gain = Some(g.clamp(0.0, crate::modules::recorder::repo::TRACK_GAIN_MAX));
                }
                "track_mute" => patch.muted = Some(args.get("muted").and_then(Value::as_bool).unwrap_or(!t.muted)),
                _ => {
                    let ms = args.get("offset_ms").and_then(Value::as_i64).ok_or("`track_offset` needs `offset_ms`")?;
                    patch.offset_ms = Some(ms.clamp(-MAX_TRACK_OFFSET_MS, MAX_TRACK_OFFSET_MS));
                }
            }
            let u = backing::update(Some(app), &st, &t.id, &patch)?;
            format!(
                "\"{}\": gain {}%, offset {} ms{}.",
                u.name,
                (u.gain * 100.0).round(),
                u.offset_ms,
                if u.muted { ", muted" } else { "" }
            )
        }
        other => return Err(format!("unknown action `{other}`")),
    };
    let list = backing::list(&st, scope.as_deref())?;
    Ok(json!({ "result": format!("{text}\n{}", describe_tracks(&scope_label, &list)), "tracks": list }))
}

/// Largest backing offset accepted from the assistant either way, ms.
const MAX_TRACK_OFFSET_MS: i64 = 600_000;

pub struct RecordTracks;

#[async_trait]
impl Tool for RecordTracks {
    fn name(&self) -> &'static str {
        "record_tracks"
    }
    fn description(&self) -> &'static str {
        "Backing tracks (a \"minus\" to record over) for the recorder in the Studio tab. \
         Lanes are separate audio files: they play in the headphones during a take \
         (after the count-in) and sit next to it as lanes in the player — never baked \
         into the recording unless `export_mix` is used. Without `take_id` an action \
         targets the NEXT take (the pending session, what plays under the next REC); \
         with `take_id` it edits the lanes saved with that take. Actions: \
         `list_tracks`; `add_track` with `kind:\"file\"` + `path` (absolute path to a \
         wav/mp3/flac/m4a/aiff/ogg; copied in, so the original can move) and optional \
         `name`, or `kind:\"drums\"` + `bars` (renders the Drum machine's current \
         groove at its tempo, default 8 bars; next take only, needs the app window); \
         `remove_track`, `track_gain` (`gain` 0..1), `track_mute` (`muted`, omitted = \
         toggle), `track_offset` (`offset_ms`: for the next take = delay after the \
         count-in downbeat; for a saved take = where the track starts on the take's \
         timeline, negative cuts its head) — these take `track` as a 1-based number, \
         name fragment or id. `export_mix` renders the take (`take_id`, default the \
         latest) with its unmuted lanes mixed in at their gains/offsets as a NEW take \
         \"<name> (mix)\"; the original stays. Start the take itself with `record_control`."
    }
    fn schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["list_tracks", "add_track", "remove_track", "track_gain", "track_mute", "track_offset", "export_mix"]
                },
                "take_id": { "type": "string", "description": "Saved take whose lanes to edit / mix; omitted = the next take's session (export_mix: latest take)." },
                "track": { "type": "string", "description": "Lane: 1-based number, name fragment or id." },
                "kind": { "type": "string", "enum": ["file", "drums"], "description": "add_track: imported audio file or rendered Drums groove." },
                "path": { "type": "string", "description": "add_track kind file: absolute path (or ~/…) of the audio file." },
                "name": { "type": "string", "description": "add_track kind file: lane name (default: file name)." },
                "bars": { "type": "integer", "minimum": 1, "maximum": 64, "description": "add_track kind drums: groove length in bars (default 8)." },
                "gain": { "type": "number", "minimum": 0, "maximum": 1, "description": "track_gain: linear, 1 = as is." },
                "muted": { "type": "boolean", "description": "track_mute: true mutes, false unmutes; omitted toggles." },
                "offset_ms": { "type": "integer", "minimum": -600000, "maximum": 600000, "description": "track_offset, ms." }
            },
            "required": ["action"],
            "additionalProperties": false
        })
    }
    async fn invoke(&self, ctx: &ToolCtx, args: Value) -> Result<Value, String> {
        let app = ctx.app.as_ref().ok_or("app handle unavailable")?;
        tracks_action(app, &args).await
    }
}

// -------------------- /fx + fx_chain (plugin FX) --------------------
//
// FX runs in the backend (plugin host sidecar), so unlike `/record` these
// act directly on `FxState` and work even while the popup is closed.

use crate::modules::recorder::fx::commands as fx;
use crate::modules::recorder::fx::{FxSlot, FxState};
use tauri::{Emitter, Manager};

/// Find a chain slot by 1-based position or (case-insensitive) name fragment.
fn find_slot<'a>(chain: &'a [FxSlot], query: &str) -> Result<&'a FxSlot, String> {
    let q = query.trim().to_lowercase();
    if let Ok(n) = q.parse::<usize>() {
        return chain
            .get(n.wrapping_sub(1))
            .ok_or_else(|| format!("there is no plugin #{n} in the chain"));
    }
    chain
        .iter()
        .find(|s| s.name.to_lowercase() == q)
        .or_else(|| chain.iter().find(|s| s.name.to_lowercase().contains(&q)))
        .ok_or_else(|| format!("no plugin matching \"{query}\" in the chain"))
}

/// Best match for `query` among scanned plugins: exact name, then
/// "vendor name" containing every word of the query.
fn find_plugin(list: &[Value], query: &str) -> Option<fx::PluginRef> {
    let q = query.trim().to_lowercase();
    let label = |v: &Value| {
        format!(
            "{} {}",
            v.get("vendor").and_then(Value::as_str).unwrap_or(""),
            v.get("name").and_then(Value::as_str).unwrap_or("")
        )
        .to_lowercase()
    };
    let words: Vec<&str> = q.split_whitespace().collect();
    list.iter()
        .find(|v| v.get("name").and_then(Value::as_str).map(str::to_lowercase).as_deref() == Some(q.as_str()))
        .or_else(|| list.iter().find(|v| { let l = label(v); words.iter().all(|w| l.contains(w)) }))
        .and_then(|v| serde_json::from_value(v.clone()).ok())
}

fn describe(s: &fx::FxStatus) -> String {
    let mut out = format!(
        "FX engine: {}{}",
        if s.engine.is_some() { "on" } else { "off" },
        if s.installed { "" } else { " (plugin host not installed)" }
    );
    if let Some(e) = &s.engine {
        out.push_str(&format!(
            " · {} → {} · {} Hz / {} frames",
            e.get("input").and_then(Value::as_str).unwrap_or("?"),
            e.get("output").and_then(Value::as_str).unwrap_or("?"),
            e.get("sample_rate").and_then(Value::as_u64).unwrap_or(0),
            e.get("buffer").and_then(Value::as_u64).unwrap_or(0),
        ));
    }
    out.push_str(&format!(
        "\nMonitor: {} · sync offset {} ms",
        if s.config.monitor { "on" } else { "off" },
        s.config.sync_offset_ms
    ));
    if s.config.chain.is_empty() {
        out.push_str("\nChain: empty");
    } else {
        out.push_str("\nChain:");
        for (i, slot) in s.config.chain.iter().enumerate() {
            out.push_str(&format!(
                "\n{}. {}{}{}",
                i + 1,
                slot.name,
                if slot.bypass { " (bypassed)" } else { "" },
                s.slot_errors.get(&slot.key).map(|e| format!(" ⚠️ {e}")).unwrap_or_default()
            ));
        }
    }
    out
}

/// Shared by `/fx` and `fx_chain`. Returns a human-readable result.
async fn fx_action(app: &tauri::AppHandle, action: &str, plugin: Option<&str>, args: &Value) -> Result<String, String> {
    let named = plugin.filter(|p| !p.trim().is_empty());
    let need = || named.ok_or_else(|| format!("`{action}` needs a plugin name"));
    let chain = || app.state::<FxState>().config.lock().map(|c| c.chain.clone()).unwrap_or_default();
    let status = match action {
        "status" => fx::status(app),
        "on" => fx::enable(app, true).await?,
        "off" => fx::enable(app, false).await?,
        "plugins" => {
            let rescan = args.get("rescan").and_then(Value::as_bool).unwrap_or(false);
            let list = fx::list_plugins(app, rescan).await?;
            let q = plugin.unwrap_or("").to_lowercase();
            let names: Vec<String> = list
                .iter()
                .map(|v| {
                    format!(
                        "{} — {} ({})",
                        v.get("name").and_then(Value::as_str).unwrap_or("?"),
                        v.get("vendor").and_then(Value::as_str).unwrap_or(""),
                        v.get("format").and_then(Value::as_str).unwrap_or("").to_uppercase()
                    )
                })
                .filter(|l| l.to_lowercase().contains(&q))
                .take(60)
                .collect();
            return Ok(if names.is_empty() {
                "No matching effect plugins found.".into()
            } else {
                format!("{} plugin(s):\n{}", names.len(), names.join("\n"))
            });
        }
        "add" => {
            let q = need()?;
            let mut list = fx::list_plugins(app, false).await?;
            let mut found = find_plugin(&list, q);
            if found.is_none() {
                list = fx::list_plugins(app, true).await?;
                found = find_plugin(&list, q);
            }
            let p = found.ok_or_else(|| format!("no installed effect plugin matches \"{q}\""))?;
            let s = fx::add_plugin(app, p).await?;
            if let Some(pos) = args.get("position").and_then(Value::as_u64) {
                let key = s.config.chain.last().map(|x| x.key.clone()).unwrap_or_default();
                fx::edit_chain(app, |c| {
                    let from = c.iter().position(|x| x.key == key).ok_or("lost the new plugin")?;
                    let slot = c.remove(from);
                    c.insert((pos as usize).saturating_sub(1).min(c.len()), slot);
                    Ok(())
                })
                .await?
            } else {
                s
            }
        }
        "remove" => {
            let key = find_slot(&chain(), need()?)?.key.clone();
            fx::edit_chain(app, |c| {
                c.retain(|s| s.key != key);
                Ok(())
            })
            .await?
        }
        "move" => {
            let key = find_slot(&chain(), need()?)?.key.clone();
            let pos = args.get("position").and_then(Value::as_u64).ok_or("`move` needs a `position` (1-based)")?;
            fx::edit_chain(app, |c| {
                let from = c.iter().position(|s| s.key == key).ok_or("no such plugin")?;
                let slot = c.remove(from);
                c.insert((pos as usize).saturating_sub(1).min(c.len()), slot);
                Ok(())
            })
            .await?
        }
        "bypass" => {
            let slot = find_slot(&chain(), need()?)?.clone();
            let on = args.get("on").and_then(Value::as_bool).unwrap_or(!slot.bypass);
            fx::set_bypass(app, &slot.key, on).await?
        }
        "open" => {
            let key = find_slot(&chain(), need()?)?.key.clone();
            let st = app.state::<FxState>();
            if !st.host_running() {
                return Err("turn FX on first".into());
            }
            st.call(app, json!({ "cmd": "open_editor", "key": key })).await?;
            return Ok("Opened the plugin window.".into());
        }
        "configure" => {
            let patch: fx::FxPatch = serde_json::from_value(json!({
                "input": args.get("input"),
                "output": args.get("output"),
                "channel": args.get("channel"),
                "buffer": args.get("buffer"),
                "monitor": args.get("monitor"),
                "monitor_gain": args.get("monitor_gain"),
                "input_gain": args.get("input_gain"),
                "sync_offset_ms": args.get("sync_offset_ms"),
            }))
            .map_err(|e| format!("bad settings: {e}"))?;
            fx::set_config(app, patch).await?
        }
        "devices" => {
            let st = app.state::<FxState>();
            let d = st.call(app, json!({ "cmd": "devices" })).await?;
            let names = |k: &str| {
                d.get(k)
                    .and_then(Value::as_array)
                    .map(|a| a.iter().filter_map(|x| x.get("name").and_then(Value::as_str)).collect::<Vec<_>>().join(", "))
                    .unwrap_or_default()
            };
            return Ok(format!("Inputs: {}\nOutputs: {}", names("inputs"), names("outputs")));
        }
        other => return Err(format!("unknown FX action `{other}`")),
    };
    Ok(describe(&status))
}

pub struct FxCmd;

#[async_trait]
impl CommandHandler for FxCmd {
    fn name(&self) -> &'static str {
        "fx"
    }
    fn description(&self) -> &'static str {
        "Plugin FX (VST3 / AU) for the recorder: on/off, chain, bypass, plugin windows."
    }
    fn usage(&self) -> &'static str {
        "/fx [status|on|off|plugins [filter]|add <plugin>|remove <n|name>|bypass <n|name> [on|off]|open <n|name>|monitor <on|off>|sync <ms>|devices]"
    }
    async fn handle(&self, ctx: Ctx, args: &str) -> Reply {
        let mut toks = args.split_whitespace();
        let action = toks.next().unwrap_or("status").to_ascii_lowercase();
        let rest: Vec<&str> = toks.collect();
        let mut extra = json!({});
        let mut plugin = rest.join(" ");
        let action = match action.as_str() {
            "bypass" => {
                if let Some(last) = rest.last().map(|s| s.to_ascii_lowercase()) {
                    if last == "on" || last == "off" {
                        extra["on"] = json!(last == "on");
                        plugin = rest[..rest.len() - 1].join(" ");
                    }
                }
                "bypass".to_string()
            }
            "monitor" => {
                extra["monitor"] = json!(!matches!(rest.first().copied(), Some("off") | Some("0")));
                "configure".to_string()
            }
            "sync" => {
                let Some(ms) = rest.first().and_then(|v| v.parse::<i64>().ok()) else {
                    return Reply::text(format!("⚠️ `sync` needs milliseconds\nUsage: {}", self.usage()));
                };
                extra["sync_offset_ms"] = json!(ms);
                "configure".to_string()
            }
            "rescan" => {
                extra["rescan"] = json!(true);
                "plugins".to_string()
            }
            other => other.to_string(),
        };
        let plugin = (!plugin.is_empty()).then_some(plugin);
        match fx_action(&ctx.app, &action, plugin.as_deref(), &extra).await {
            Ok(text) => fx_card(text),
            Err(e) => Reply::text(format!("⚠️ {e}\nUsage: {}", self.usage())),
        }
    }
}

fn fx_card(text: String) -> Reply {
    let b = |text: &str, args: &str| InlineButton::new(text, format!("refresh:fx:{args}"));
    Reply {
        text,
        keyboard: Some(InlineKeyboard {
            rows: vec![vec![b("🎛 FX on", "on"), b("⏹ FX off", "off"), b("ℹ️ Status", "status")]],
        }),
        ..Default::default()
    }
}

pub struct FxChain;

#[async_trait]
impl Tool for FxChain {
    fn name(&self) -> &'static str {
        "fx_chain"
    }
    fn description(&self) -> &'static str {
        "Manage the recorder's plugin FX (VST3 and Audio Unit effects hosted in a \
         separate low-latency engine; takes recorded while it is on use the \
         processed sound). Actions: `status`; `on` / `off` (start / stop the \
         engine on the chosen audio interface); `plugins` (list installed \
         effects, optional `plugin` filter, `rescan:true` to rescan disks); \
         `add` (`plugin` = name, optional 1-based `position`); `remove`, \
         `bypass` (`on` true/false, omitted = toggle), `move` (`position`), \
         `open` (show the plugin's own window) — these take `plugin` as a name \
         fragment or 1-based chain position; `devices` (list audio interfaces); \
         `configure` with any of `input`/`output` (device names), `channel` \
         (stereo|left|right = interface input 1/2), `buffer` (frames, lower = \
         less latency), `monitor` (hear the processed signal), `monitor_gain`, \
         `input_gain` (linear, 1 = unity), `sync_offset_ms` (nudge FX audio \
         against video; positive delays the audio). Start the take itself with \
         `record_control`."
    }
    fn schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["status", "on", "off", "plugins", "add", "remove", "move", "bypass", "open", "configure", "devices"]
                },
                "plugin": { "type": "string", "description": "Plugin name fragment or 1-based chain position." },
                "position": { "type": "integer", "minimum": 1 },
                "on": { "type": "boolean" },
                "rescan": { "type": "boolean" },
                "input": { "type": "string" },
                "output": { "type": "string" },
                "channel": { "type": "string", "enum": ["stereo", "left", "right"] },
                "buffer": { "type": "integer", "minimum": 16, "maximum": 4096 },
                "monitor": { "type": "boolean" },
                "monitor_gain": { "type": "number", "minimum": 0, "maximum": 2 },
                "input_gain": { "type": "number", "minimum": 0, "maximum": 4 },
                "sync_offset_ms": { "type": "integer", "minimum": -2000, "maximum": 2000 }
            },
            "required": ["action"],
            "additionalProperties": false
        })
    }
    async fn invoke(&self, ctx: &ToolCtx, args: Value) -> Result<Value, String> {
        let app = ctx.app.as_ref().ok_or("app handle unavailable")?;
        let action = args.get("action").and_then(Value::as_str).ok_or("missing `action`")?;
        let plugin = args
            .get("plugin")
            .and_then(|v| v.as_str().map(str::to_string).or_else(|| v.as_u64().map(|n| n.to_string())));
        let text = fx_action(app, action, plugin.as_deref(), &args).await?;
        Ok(json!({ "result": text }))
    }
}

/// Register this module's slash commands.
pub fn register_commands(tg: &Arc<TelegramState>, _app: &tauri::AppHandle) {
    tg.register_command(RecordCmd);
    tg.register_command(FxCmd);
}

/// Register this module's LLM tools.
pub fn register_tools(tools: &mut ToolRegistry, _app: &tauri::AppHandle) {
    tools.register(RecordControl);
    tools.register(RecordTracks);
    tools.register(FxChain);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::modules::telegram::agent_util::test_support::assert_fits;

    #[test]
    fn parses_settings_words() {
        let p = parse_setting("mode", Some("VIDEO")).unwrap().unwrap();
        assert_eq!(p.mode.as_deref(), Some("video"));
        let p = parse_setting("backing", Some("off")).unwrap().unwrap();
        assert_eq!(p.backing, Some(false));
        let p = parse_setting("channel", Some("1")).unwrap().unwrap();
        assert_eq!(p.channel.as_deref(), Some("left"));
        assert!(parse_setting("mode", Some("film")).is_err());
        assert!(parse_setting("channel", None).is_err());
        assert!(parse_setting("start", None).unwrap().is_none());
        let p = parse_setting("float", Some("ON")).unwrap().unwrap();
        assert_eq!(p.float, Some(true));
        assert_eq!(parse_setting("float", Some("off")).unwrap().unwrap().float, Some(false));
        assert!(parse_setting("float", Some("maybe")).is_err());
    }

    #[test]
    fn parses_start_options() {
        assert_eq!(parse_start_opts(&[]).unwrap(), (None, None));
        assert_eq!(parse_start_opts(&["count_in", "2", "auto_trim", "on"]).unwrap(), (Some(2), Some(true)));
        assert_eq!(parse_start_opts(&["autotrim", "OFF", "count", "0"]).unwrap(), (Some(0), Some(false)));
        assert!(parse_start_opts(&["count_in", "5"]).is_err());
        assert!(parse_start_opts(&["count_in"]).is_err());
        assert!(parse_start_opts(&["auto_trim", "maybe"]).is_err());
        assert!(parse_start_opts(&["bogus", "1"]).is_err());
    }

    #[test]
    fn remote_payload_carries_start_options() {
        let p = RecorderRemote { action: Some("start".into()), count_in: Some(2), auto_trim: Some(true), ..Default::default() };
        let v = serde_json::to_value(&p).unwrap();
        assert_eq!(v["count_in"], 2);
        assert_eq!(v["auto_trim"], true);
    }

    #[test]
    fn schema_lists_crop_and_start_options() {
        let s = RecordControl.schema();
        let actions = s["properties"]["action"]["enum"].as_array().unwrap();
        assert!(actions.iter().any(|a| a == "crop"));
        assert!(actions.iter().any(|a| a == "autosync"));
        for k in ["aspect", "zoom", "focus_x", "focus_y", "count_in", "auto_trim", "apply", "float"] {
            assert!(s["properties"].get(k).is_some(), "{k}");
        }
    }

    #[test]
    fn click_gap_text_reports_the_distance() {
        use crate::modules::recorder::tracks::ClickGap;
        let gap = ClickGap { main_ms: Some(1278.0), reference_ms: Some(1240.0), delta_ms: Some(38.0) };
        let t = click_gap_text("T", gap);
        assert!(t.contains("1.28 s") && t.contains("1.24 s") && t.contains("38 ms later"), "{t}");
        let none = ClickGap { main_ms: None, reference_ms: Some(1240.0), delta_ms: None };
        assert!(click_gap_text("T", none).contains("not found"));
    }

    #[test]
    fn autosync_text_reports_outcome() {
        use crate::modules::recorder::tracks::SyncResult;
        let sure = SyncResult { offset_ms: -42, confidence: 0.81, confident: true };
        assert!(autosync_text("T", sure, true).contains("now -42 ms"));
        assert!(autosync_text("T", sure, false).contains("not applied"));
        let unsure = SyncResult { offset_ms: 300, confidence: 0.05, confident: false };
        assert!(autosync_text("T", unsure, true).contains("nothing changed"));
    }

    #[test]
    fn parses_track_subcommands() {
        let v = parse_track_args(&[]).unwrap();
        assert_eq!(v["action"], "list_tracks");
        assert!(v["take_id"].is_null());
        let v = parse_track_args(&["add", "/Users/me/My", "Song.mp3"]).unwrap();
        assert_eq!((v["action"].as_str(), v["path"].as_str()), (Some("add_track"), Some("/Users/me/My Song.mp3")));
        let v = parse_track_args(&["drums", "4"]).unwrap();
        assert_eq!((v["kind"].as_str(), v["bars"].as_u64()), (Some("drums"), Some(4)));
        let v = parse_track_args(&["gain", "bass", "line", "0.5", "take", "rec-1"]).unwrap();
        assert_eq!(v["track"], "bass line");
        assert_eq!(v["gain"], 0.5);
        assert_eq!(v["take_id"], "rec-1");
        let v = parse_track_args(&["offset", "2", "-120"]).unwrap();
        assert_eq!((v["action"].as_str(), v["offset_ms"].as_i64()), (Some("track_offset"), Some(-120)));
        let v = parse_track_args(&["unmute", "1"]).unwrap();
        assert_eq!(v["muted"], false);
        assert!(parse_track_args(&["gain", "1"]).is_err());
        assert!(parse_track_args(&["add"]).is_err());
        assert!(parse_track_args(&["remove", "1", "take"]).is_err());
        assert!(parse_track_args(&["explode"]).is_err());
    }

    #[test]
    fn finds_tracks_by_id_position_or_name() {
        use crate::modules::recorder::backing::BackingTrack;
        let t = |id: &str, name: &str| BackingTrack {
            id: id.into(),
            recording_id: None,
            kind: "file".into(),
            name: name.into(),
            file_path: String::new(),
            offset_ms: 0,
            gain: 1.0,
            muted: false,
            position: 0,
            duration_ms: 0,
        };
        let list = vec![t("bk-1", "Drums · 8 bars"), t("bk-2", "Bass line")];
        assert_eq!(find_track(&list, "bk-2").unwrap().id, "bk-2");
        assert_eq!(find_track(&list, "1").unwrap().id, "bk-1");
        assert_eq!(find_track(&list, "BASS").unwrap().id, "bk-2");
        assert!(find_track(&list, "3").is_err());
        assert!(find_track(&list, "keys").is_err());
    }

    #[test]
    fn removing_a_take_lane_by_slash_is_dangerous() {
        assert!(RecordCmd.dangerous("track remove 1 take rec-1"));
        assert!(!RecordCmd.dangerous("track remove 1"));
        assert!(!RecordCmd.dangerous("track list take rec-1"));
    }

    #[test]
    fn tracks_schema_lists_every_action() {
        let s = RecordTracks.schema();
        let actions = s["properties"]["action"]["enum"].as_array().unwrap();
        for a in ["list_tracks", "add_track", "remove_track", "track_gain", "track_mute", "track_offset", "export_mix"] {
            assert!(actions.iter().any(|x| x == a), "{a}");
        }
    }

    #[test]
    fn record_keyboard_fits() {
        let rec = record_card("x".into()).keyboard.unwrap();
        assert_fits(&rec);
        assert_fits(&fx_card("x".into()).keyboard.unwrap());
    }

    fn slot(key: &str, name: &str) -> FxSlot {
        FxSlot {
            key: key.into(),
            format: "vst3".into(),
            path: String::new(),
            uid: "U".into(),
            name: name.into(),
            vendor: String::new(),
            state: None,
            bypass: false,
        }
    }

    #[test]
    fn finds_slots_by_position_or_name() {
        let chain = vec![slot("a", "Tube Screamer"), slot("b", "Reverb"), slot("c", "Reverb Plate")];
        assert_eq!(find_slot(&chain, "2").unwrap().key, "b");
        assert_eq!(find_slot(&chain, "reverb").unwrap().key, "b", "exact name wins");
        assert_eq!(find_slot(&chain, "plate").unwrap().key, "c");
        assert!(find_slot(&chain, "0").is_err());
        assert!(find_slot(&chain, "delay").is_err());
    }

    #[test]
    fn finds_plugins_by_words() {
        let list = vec![
            json!({"format":"vst3","uid":"1","name":"ValhallaRoom","vendor":"Valhalla DSP"}),
            json!({"format":"au","uid":"2","name":"AUDelay","vendor":"Apple"}),
        ];
        assert_eq!(find_plugin(&list, "auDelay").unwrap().uid, "2");
        assert_eq!(find_plugin(&list, "valhalla room").unwrap().uid, "1");
        assert!(find_plugin(&list, "fuzz").is_none());
    }
}
