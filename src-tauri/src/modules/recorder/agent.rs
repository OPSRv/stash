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
         /record track [list|add <path>|drums [bars]|remove <n|name>|gain <n|name> <0..1>|mute <n|name>|unmute <n|name>|offset <n|name> <ms>] [take <id>]\n\
         /record edit [show|open|track <n|name> gain <dB>|pan <-1..1>|mute|unmute|solo|unsolo|name <text>|master gain <dB>|master mute|master unmute|split <time> [track…]|cut <from> <to>|lift <from> <to>|delete <clip…> [ripple]|move <clip> <time> [track]|trim <clip> start|end <time> [ripple]|slip <clip> <±time>|place <track> <time>|insert <track> <source> <time>|link <clip…>|unlink <clip…>|level <clip> <dB>|fade <clip> in|out <s>|fade <clip> default|dup <clip> <time> [track]|track add audio|video [name]|track remove <t>|track move <t> <pos>|import <path> [at <time>]|unimport <media id>|fx list [t]|fx add <t> <plugin>|fx remove <t> <slot>|fx move <t> <slot> <pos>|fx bypass|enable <t> [slot]|fx open <t> <slot>|fx audition <t> [stop]|fx render [t]|render [label]|reset] [take <id>] — times in s or m:ss, clips as id or <track>#<n>"
    }
    fn dangerous(&self, args: &str) -> bool {
        // Removing a lane from a saved take (session lanes are scratch).
        let t: Vec<String> = args.split_whitespace().map(str::to_ascii_lowercase).collect();
        let lane_removal = t.first().is_some_and(|w| w == "track")
            && t.get(1).is_some_and(|w| w == "remove" || w == "rm")
            && t.iter().any(|w| w == "take");
        // Resetting a take's mixer drops every edit made in the editor;
        // `unimport` deletes an imported file (both gated like the tool).
        let edit_head = if t.first().is_some_and(|w| w == "edit") {
            let mut words = t.iter().skip(1);
            let mut head = None;
            while let Some(w) = words.next() {
                if w == "take" {
                    words.next();
                } else {
                    head = Some(w.as_str());
                    break;
                }
            }
            head
        } else {
            None
        };
        let edit_destructive = matches!(edit_head, Some("reset" | "unimport"));
        lane_removal || edit_destructive
    }
    async fn handle(&self, ctx: Ctx, args: &str) -> Reply {
        let mut toks = args.split_whitespace();
        let first = toks.next();

        // Take editor mixer: `/record edit …`.
        if first.is_some_and(|w| w.eq_ignore_ascii_case("edit")) {
            let rest: Vec<&str> = toks.collect();
            return match parse_edit_args(&rest) {
                Ok(v) => match edit_action(&ctx.app, &v).await {
                    Ok(out) => Reply::text(out.get("result").and_then(Value::as_str).unwrap_or("Done.").to_string()),
                    Err(e) => Reply::text(format!("⚠️ {e}")),
                },
                Err(e) => Reply::text(format!("⚠️ {e}\nUsage: {}", self.usage())),
            };
        }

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
    if action != "crop" {
        // The take's clock moved: an open editor refetches its timeline.
        crate::modules::recorder::timeline_store::notify(Some(app), &st, &rec.id);
    }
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
        let rec = backing::export_mix(Some(app), &st, &take.id).await?;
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

// -------------------- take editor mixer: /record edit + record_edit --------------------

/// A timeline position: `1:05`, `1:05.250`, `0:01:05`, `12.5s`, `800ms`, or a
/// bare number in `bare_ms` milliseconds (1 for the tool's `*_ms` fields,
/// 1000 for the slash command's seconds).
fn parse_clock(s: &str, bare_ms: f64) -> Option<i64> {
    let s = s.trim().to_ascii_lowercase();
    let ms = if let Some(v) = s.strip_suffix("ms") {
        v.trim().parse::<f64>().ok()?
    } else if let Some(v) = s.strip_suffix('s') {
        v.trim().parse::<f64>().ok()? * 1000.0
    } else if s.contains(':') {
        let mut total = 0.0;
        for part in s.split(':') {
            let v = part.trim().parse::<f64>().ok()?;
            if v < 0.0 {
                return None;
            }
            total = total * 60.0 + v;
        }
        total * 1000.0
    } else {
        s.parse::<f64>().ok()? * bare_ms
    };
    ms.is_finite().then(|| ms.round() as i64)
}

/// A `*_ms` tool argument: a number of ms, or a clock string ([`parse_clock`]).
pub(super) fn arg_ms(args: &Value, key: &str) -> Result<Option<i64>, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(n)) => n.as_f64().map(|v| Some(v.round() as i64)).ok_or_else(|| format!("`{key}` is not a number")),
        Some(Value::String(t)) => parse_clock(t, 1.0).map(Some).ok_or_else(|| format!("`{key}`: can't read \"{t}\" as a time")),
        Some(_) => Err(format!("`{key}` must be ms or a time like 1:05.5")),
    }
}

/// A list argument: an array of strings, or one string.
pub(super) fn arg_list(args: &Value, key: &str) -> Option<Vec<String>> {
    match args.get(key)? {
        Value::Array(a) => Some(
            a.iter()
                .filter_map(|v| v.as_str().map(str::to_string).or_else(|| v.as_u64().map(|n| n.to_string())))
                .collect(),
        ),
        Value::String(s) => Some(vec![s.clone()]),
        _ => None,
    }
}

/// Verbs of `/record edit track <target> <verb> [value]`.
const EDIT_VERBS: &[&str] = &["gain", "volume", "pan", "mute", "unmute", "solo", "unsolo", "name", "rename"];

/// `/record edit …` → `record_edit` args.
fn parse_edit_args(rest: &[&str]) -> Result<Value, String> {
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
    let mut v = json!({ "take_id": take });
    let head = words.first().map(|w| w.to_ascii_lowercase()).unwrap_or_else(|| "show".into());
    if head == "fx" {
        return super::agent_fx::parse_words(&words[1..], &mut v).map(|_| v);
    }
    if let Some(r) = super::agent_edit::parse_words(&head, &words, &mut v, &|w| parse_clock(w, 1000.0)) {
        return r.map(|_| v);
    }
    let number = |s: Option<&&str>, what: &str| -> Result<f64, String> {
        let s = s.ok_or_else(|| format!("`{what}` needs a number"))?;
        s.trim_end_matches("dB").trim_end_matches("db").parse::<f64>().map_err(|_| format!("`{s}` is not a number"))
    };
    match head.as_str() {
        "show" | "list" | "ls" | "mixer" => v["action"] = json!("get_timeline"),
        "render" | "export" => {
            v["action"] = json!("render");
            if words.len() > 1 {
                v["label"] = json!(words[1..].join(" "));
            }
        }
        "reset" => v["action"] = json!("reset"),
        "open" | "editor" => v["action"] = json!("open_editor"),
        // Clip editing; times in seconds or m:ss.
        "split" | "razor" => {
            let at = words.get(1).and_then(|w| parse_clock(w, 1000.0)).ok_or("`split` needs a time, e.g. `split 1:05`")?;
            v["action"] = json!("split");
            v["at_ms"] = json!(at);
            if words.len() > 2 {
                v["tracks"] = json!(words[2..].iter().map(|w| w.to_string()).collect::<Vec<_>>());
            }
        }
        "cut" | "lift" => {
            let t = |i: usize| words.get(i).and_then(|w| parse_clock(w, 1000.0));
            let (Some(from), Some(to)) = (t(1), t(2)) else {
                return Err(format!("`{head}` needs a range, e.g. `{head} 0:12 0:20`"));
            };
            v["action"] = json!("delete_range");
            v["from_ms"] = json!(from);
            v["to_ms"] = json!(to);
            v["ripple"] = json!(head == "cut");
        }
        "delete" | "remove" => {
            if words.len() < 2 {
                return Err("`delete` needs clips (ids or `<track>#<n>`)".into());
            }
            let ripple = words.last().is_some_and(|w| w.eq_ignore_ascii_case("ripple"));
            let clips = &words[1..words.len() - usize::from(ripple)];
            if clips.is_empty() {
                return Err("`delete` needs clips (ids or `<track>#<n>`)".into());
            }
            v["action"] = json!("delete_clips");
            v["clips"] = json!(clips.iter().map(|w| w.to_string()).collect::<Vec<_>>());
            if ripple {
                v["ripple"] = json!(true);
            }
        }
        "move" => {
            let clip = words.get(1).ok_or("`move` needs a clip and a time, e.g. `move a1#2 0:30`")?;
            let to = words.get(2).and_then(|w| parse_clock(w, 1000.0)).ok_or("`move` needs a time after the clip")?;
            v["action"] = json!("move_clip");
            v["clip"] = json!(clip);
            v["to_ms"] = json!(to);
            if let Some(t) = words.get(3) {
                v["track"] = json!(t);
            }
        }
        "link" | "unlink" => {
            if words.len() < 2 {
                return Err(format!("`{head}` needs clips (ids or `<track>#<n>`)"));
            }
            v["action"] = json!(head);
            v["clips"] = json!(words[1..].iter().map(|w| w.to_string()).collect::<Vec<_>>());
        }
        "master" => {
            v["action"] = json!("set_master");
            match words.get(1).map(|w| w.to_ascii_lowercase()).as_deref() {
                Some("gain" | "volume") => v["gain_db"] = json!(number(words.get(2), "gain")?),
                Some("mute") => v["muted"] = json!(true),
                Some("unmute") => v["muted"] = json!(false),
                _ => return Err("`master` takes `gain <dB>`, `mute` or `unmute`".into()),
            }
        }
        "track" => {
            let body = &words[1..];
            let at = body
                .iter()
                .position(|w| EDIT_VERBS.contains(&w.to_ascii_lowercase().as_str()))
                .ok_or("`track` needs a verb: gain, pan, mute, unmute, solo, unsolo or name")?;
            if at == 0 {
                return Err("`track` needs a track (number, name or id) before the verb".into());
            }
            v["action"] = json!("set_track");
            v["track"] = json!(body[..at].join(" "));
            let value = body.get(at + 1);
            match body[at].to_ascii_lowercase().as_str() {
                "gain" | "volume" => v["gain_db"] = json!(number(value, "gain")?),
                "pan" => v["pan"] = json!(number(value, "pan")?),
                "mute" => v["muted"] = json!(true),
                "unmute" => v["muted"] = json!(false),
                "solo" => v["solo"] = json!(true),
                "unsolo" => v["solo"] = json!(false),
                _ => {
                    let name = body[at + 1..].join(" ");
                    if name.trim().is_empty() {
                        return Err("`name` needs the new name".into());
                    }
                    v["name"] = json!(name);
                }
            }
        }
        other => return Err(format!("unknown edit action `{other}`")),
    }
    Ok(v)
}

/// Shared by `/record edit` and `record_edit`: the take editor's mixer and
/// render on a saved take (works with the window closed; an open editor
/// follows live through `recorder:timeline`).
async fn edit_action(app: &tauri::AppHandle, args: &Value) -> Result<Value, String> {
    use crate::modules::recorder::commands::{self as rc, RecorderState};
    use crate::modules::recorder::timeline::{self as tl, Op};
    use crate::modules::recorder::{render, timeline_store as store};
    let st = app.try_state::<RecorderState>().ok_or("the recorder is not available")?;
    let action = args.get("action").and_then(Value::as_str).ok_or("missing `action`")?;
    let take = rc::take_or_latest(&st, args.get("take_id").and_then(Value::as_str), false)?;
    let id = take.id.clone();
    let summary = |v: &store::TimelineView, head: String| {
        json!({
            "result": format!("{head}\n{}", tl::describe(&v.doc)),
            "take": { "id": take.id, "name": take.name },
            "rev": v.rev,
            "timeline": v.doc,
        })
    };
    let f = |k: &str| args.get(k).and_then(Value::as_f64);
    let b = |k: &str| args.get(k).and_then(Value::as_bool);
    match action {
        "get_timeline" => {
            let v = store::get(&st, &id).await?;
            let mut out = summary(&v, format!("Mixer of \"{}\"{}:", take.name, if v.stored { "" } else { " (untouched)" }));
            let mut media = super::agent_edit::describe_media(&v.media);
            if let Ok(fx) = super::track_fx::status(app, &id) {
                media.push_str(&super::agent_fx::describe_status(&fx, &v.doc));
            }
            if let Some(r) = out["result"].as_str().map(|r| format!("{r}{media}")) {
                out["result"] = json!(r);
            }
            Ok(out)
        }
        a if super::agent_fx::FX_ACTIONS.contains(&a) => {
            let (head, v) = super::agent_fx::run(app, &st, &id, a, args).await?;
            Ok(match v {
                Some(v) => summary(&v, head),
                None => json!({ "result": head, "take": { "id": take.id, "name": take.name } }),
            })
        }
        a if super::agent_edit::OP_ACTIONS.contains(&a) => {
            let doc = store::get(&st, &id).await?.doc;
            let ops = super::agent_edit::op_for(a, args, &arg_ms, &doc)?;
            let v = store::apply(Some(app), &st, &id, &ops, None).await?;
            Ok(summary(&v, format!("Edited \"{}\" ({a}; the source files are untouched).", take.name)))
        }
        "import_media" => {
            let path = args.get("path").and_then(Value::as_str).ok_or("`import_media` needs `path` (a file on this Mac)")?;
            let path = match path.trim().strip_prefix("~/") {
                Some(rest) => std::env::var("HOME").map(|h| format!("{h}/{rest}")).unwrap_or_else(|_| path.to_string()),
                None => path.trim().to_string(),
            };
            let v = super::timeline_media::import(
                Some(app),
                &st,
                &id,
                std::path::Path::new(&path),
                args.get("track").and_then(Value::as_str),
                arg_ms(args, "at_ms")?,
            )
            .await?;
            let added = v.media.iter().rev().find(|m| m.kind == tl::SourceKind::Media);
            let head = format!(
                "Imported {} into \"{}\" as media:{} and placed it on the timeline.",
                path,
                take.name,
                added.and_then(|m| m.id.as_deref()).unwrap_or("?")
            );
            Ok(summary(&v, head))
        }
        "remove_media" => {
            let media = args.get("media_id").and_then(Value::as_str).ok_or("`remove_media` needs `media_id`")?;
            let media = media.trim().trim_start_matches("media:");
            let v = super::timeline_media::remove(Some(app), &st, &id, media).await?;
            Ok(summary(&v, format!("Removed media:{media} from \"{}\" (its clips and file are gone).", take.name)))
        }
        "set_track" => {
            let track = args
                .get("track")
                .and_then(|v| v.as_str().map(str::to_string).or_else(|| v.as_u64().map(|n| n.to_string())))
                .ok_or("`set_track` needs `track` (id, 1-based number or name)")?;
            let name = args.get("name").and_then(Value::as_str).map(str::to_string);
            let op = Op::SetTrack { track: track.clone(), gain_db: f("gain_db"), pan: f("pan"), muted: b("muted"), solo: b("solo"), name };
            if matches!(&op, Op::SetTrack { gain_db: None, pan: None, muted: None, solo: None, name: None, .. }) {
                return Err("`set_track` needs at least one of `gain_db`, `pan`, `muted`, `solo`, `name`".into());
            }
            let v = store::apply(Some(app), &st, &id, &[op], None).await?;
            Ok(summary(&v, format!("Updated \"{track}\" in \"{}\".", take.name)))
        }
        "set_master" => {
            let op = Op::SetMaster { gain_db: f("gain_db"), muted: b("muted") };
            if matches!(&op, Op::SetMaster { gain_db: None, muted: None }) {
                return Err("`set_master` needs `gain_db` and/or `muted`".into());
            }
            let v = store::apply(Some(app), &st, &id, &[op], None).await?;
            Ok(summary(&v, format!("Updated the master of \"{}\".", take.name)))
        }
        "open_editor" => {
            // The Recorder shell listens for this and opens the take's editor.
            app.emit("recorder:open_take", json!({ "id": id })).map_err(|e| e.to_string())?;
            Ok(json!({ "result": format!("Opened the editor for \"{}\".", take.name) }))
        }
        "reset" => {
            let v = store::reset(Some(app), &st, &id).await?;
            Ok(summary(&v, format!("Reset the edit and mixer of \"{}\" to the take as recorded.", take.name)))
        }
        "split" | "trim_clip" | "move_clip" | "delete_clips" | "delete_range" | "link" | "unlink" => {
            let op = clip_op(action, args)?;
            let v = store::apply(Some(app), &st, &id, std::slice::from_ref(&op), None).await?;
            Ok(summary(&v, format!("Edited \"{}\" ({action}; the source files are untouched).", take.name)))
        }
        "render" => {
            let label = args.get("label").and_then(Value::as_str).map(str::to_string);
            let rec = render::render(Some(app), &st, &id, render::RenderOpts { label }).await?;
            let _ = app.emit("recorder:created", &rec);
            Ok(json!({
                "result": format!(
                    "Rendered \"{}\" ({:.2} s) as a new take with the current mix; the original is untouched.",
                    rec.name,
                    rec.duration_ms as f64 / 1000.0
                ),
                "take": { "id": rec.id, "name": rec.name, "duration_ms": rec.duration_ms, "has_video": rec.has_video }
            }))
        }
        other => Err(format!("unknown action `{other}`")),
    }
}

/// `record_edit` clip-editing args → the timeline op.
fn clip_op(action: &str, args: &Value) -> Result<crate::modules::recorder::timeline::Op, String> {
    use crate::modules::recorder::timeline::{Edge, Op};
    let need_ms = |k: &str| arg_ms(args, k)?.ok_or_else(|| format!("`{action}` needs `{k}`"));
    let clip = || {
        args.get("clip").and_then(Value::as_str).map(str::to_string).ok_or_else(|| format!("`{action}` needs `clip` (id or `<track>#<n>`)"))
    };
    let clips = || arg_list(args, "clips").filter(|l| !l.is_empty()).ok_or_else(|| format!("`{action}` needs `clips`"));
    let ripple = args.get("ripple").and_then(Value::as_bool).unwrap_or(false);
    let tracks = arg_list(args, "tracks").filter(|l| !l.is_empty());
    Ok(match action {
        "split" => Op::SplitAt { at_ms: need_ms("at_ms")?, tracks, clip: args.get("clip").and_then(Value::as_str).map(str::to_string) },
        "trim_clip" => Op::TrimClip {
            clip: clip()?,
            edge: match args.get("edge").and_then(Value::as_str) {
                Some("start") => Edge::Start,
                Some("end") => Edge::End,
                _ => return Err("`trim_clip` needs `edge`: \"start\" or \"end\"".into()),
            },
            to_ms: need_ms("to_ms")?,
            ripple,
        },
        "move_clip" => Op::MoveClip {
            clip: clip()?,
            to_ms: need_ms("to_ms")?,
            track: args.get("track").and_then(Value::as_str).map(str::to_string),
        },
        "delete_clips" => Op::DeleteClips { clips: clips()?, ripple, only: args.get("only").and_then(Value::as_bool).unwrap_or(false) },
        "delete_range" => Op::DeleteRange { from_ms: need_ms("from_ms")?, to_ms: need_ms("to_ms")?, tracks, ripple },
        "link" | "unlink" => Op::SetLink { clips: clips()?, linked: action == "link" },
        other => return Err(format!("unknown action `{other}`")),
    })
}

pub struct RecordEdit;

#[async_trait]
impl Tool for RecordEdit {
    fn name(&self) -> &'static str {
        "record_edit"
    }
    fn description(&self) -> &'static str {
        "Non-destructive edit + mixer + render of a SAVED recorder take — the same timeline the \
         take editor in the Studio tab shows (an open editor updates live; every edit there is \
         undoable; the take's files are never touched). Every take has tracks: `v1` (the picture, \
         video takes only), `a1` (the take's own audio), `ref` (the reference mic recorded beside \
         the take — muted by default) and one `b:<lane id>` per backing lane; each track holds \
         clips (windows of a source placed on the timeline, gaps between them are silence / \
         black). `action:\"get_timeline\"` lists tracks with level, pan, mute, solo and every \
         clip (`#n [id] start–end ← src in–out, linked (group)`). A clip is named by its id or \
         `<track>#<n>` (n-th clip of the track in time order, e.g. `a1#2`, `Guitar#1`). Times: \
         ms, or strings like \"1:05\", \"1:05.250\", \"12.5s\". Linked clips (the take's picture \
         + sound by default) split, trim, move and delete together. Clip actions: \
         `split` (`at_ms`; optional `clip` = that clip and its links, or `tracks`; default every \
         track) — \"split at 1:05\"; `delete_range` (`from_ms`, `to_ms`, optional `tracks`, \
         `ripple`: true closes the gap — \"cut out 0:12–0:20\" = ripple true on every track; \
         false leaves silence / black); `delete_clips` (`clips`, `ripple`, `only`: true = not \
         their linked clips) — \"split at 1:05 and delete the second half\" = split then \
         delete_clips the clip that starts at 1:05; `move_clip` (`clip`, `to_ms` = new start, \
         optional `track` of the same kind; whatever it lands on is overwritten); `trim_clip` \
         (`clip`, `edge` start|end, `to_ms` = new edge position, `ripple`: later clips follow; \
         clamped to the source and neighbours); `slip_clip` (`clip`, `delta_ms` signed: the clip \
         and its linked clips keep their place and length on the timeline while the material \
         inside shifts — + shows later material, − earlier; clamped to the sources); `link` / `unlink` (`clips`) — \"unlink audio \
         from video\" = unlink [`v1#1`, `a1#1`] (or the clips at that time). Mixer: \
         `action:\"set_track\"` with `track` (id, 1-based number or name fragment) changes any \
         of `gain_db` (−60…+12 dB; −60 = silent), `pan` (−1 left … 0 centre … 1 right), \
         `muted`, `solo` (solo overrides mute: when any track is soloed only soloed tracks \
         play) and `name`. `action:\"set_master\"` changes the master `gain_db` / `muted`. \
         `action:\"render\"` writes the current edit + mix as a NEW take \"<name> (<label>)\" \
         (label default `edit`; the picture is stream-copied when untouched, re-encoded when \
         cut; the programme runs to the end of the take's own clips; original untouched). \
         `action:\"reset\"` drops every edit of the take (asks the user to confirm). \
         Clip level + fades: `set_clip` (`clip`, any of `gain_db` −60…+12 = the clip's own level \
         on top of the track fader, sound clips only; `fade_in_ms` / `fade_out_ms`: linear fades — \
         sound from / to silence, picture from / to black — clamped to fit the clip; `linked`: \
         the whole link group); `default_fades` (`clip`, `linked`): 10 ms on sound, 500 ms on a \
         picture. Tracks: `add_track` (`kind` audio|video, optional `name`, `index` among the \
         tracks of that kind, 0 = top; a new picture track goes on top of the stack — the top \
         video track wins wherever it has a clip, others show through its gaps); `remove_track` \
         (`track`; only tracks that were added — the take's own, `ref` and backing tracks stay); \
         `move_track` (`track`, `index`); `place_track` (`track`, `offset_ms`) slides a whole \
         track (a backing lane's or the reference's sync) so its source t = 0 sits at `offset_ms`. Placing: `insert_clip` (`track`, `source` = \"take\", \
         \"reference\", \"backing:<lane id>\" or \"media:<id>\", `at_ms`, optional `src_in_ms` / \
         `src_out_ms` window, `linked_track` = a track of the other kind for the source's other \
         stream; overwrites); `duplicate_clips` (`clips`, `at_ms` = where the earliest copy starts, \
         optional `track` for the first clip's copies, `only`: without their linked clips; \
         copies keep level and fades). Media: `import_media` (`path` of an audio or video file on \
         this Mac; optional `track` to place it on, `at_ms` default 0) copies it into the take \
         (other formats are converted) and places it — a video on a new picture track on top plus \
         its sound linked on a new audio track; it is listed as `media:<id>` by get_timeline and \
         renders with the take (an audio take that gains a picture renders as an mp4 video). \
         `remove_media` (`media_id`) deletes the imported file and its clips (asks to confirm). \
         Track FX (VST3 / AU insert chains on sound tracks, up to 8 plugins, processed before the \
         track fader / pan / mute — the mixer stays post-FX): `fx_list` (optional `track`) shows each \
         chain and whether its render is ready; `fx_add` (`track`, `plugin` name fragment, optional \
         `position`); `fx_remove` / `fx_move` (`track`, `slot`, `position`); `fx_bypass` (`track`, \
         optional `slot` — without it the whole chain; `on` false re-enables); `fx_open` (`track`, \
         `slot`) opens the plugin's own window on the Mac (tweaks are saved into the timeline and \
         the track re-renders a second or two later); `fx_audition` (`track`, optional `at_ms` = \
         where to start, `from_ms` + `to_ms` = a range to loop, default the whole track; `stop`: \
         true stops) plays the track's sound through its plugins LIVE on the Mac's output, looping, \
         so tweaks in an open plugin window are heard at once; `fx_freeze` (optional `track`, `force`) \
         renders the plugins now — this also happens automatically after every edit and before a \
         render, which fails (naming the track and plugin) when a plugin is missing. \
         Targets \
         `take_id`, or the latest take when omitted. Backing lanes themselves (add / remove \
         files) are managed with `record_tracks`; destructive trims / A/V sync of the file with \
         `record_control`."
    }
    fn schema(&self) -> Value {
        let mut v = self.schema_base();
        // Past `json!`'s recursion limit in one literal.
        v["properties"]["delta_ms"] = json!({ "type": ["integer", "string"], "description": "slip_clip: how far the material shifts inside the clip (ms or \"-0:01.5\"; + = later material)." });
        v["properties"]["stop"] = json!({ "type": "boolean", "description": "fx_audition: stop the live audition." });
        v
    }
    async fn invoke(&self, ctx: &ToolCtx, args: Value) -> Result<Value, String> {
        let app = ctx.app.as_ref().ok_or("app handle unavailable")?;
        edit_action(app, &args).await
    }
}

impl RecordEdit {
    fn schema_base(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["get_timeline", "open_editor", "split", "delete_range", "delete_clips", "move_clip", "trim_clip", "slip_clip", "link", "unlink", "set_track", "set_master", "set_clip", "default_fades", "add_track", "remove_track", "move_track", "place_track", "insert_clip", "duplicate_clips", "import_media", "remove_media", "render", "reset", "fx_list", "fx_add", "fx_remove", "fx_move", "fx_bypass", "fx_open", "fx_audition", "fx_freeze"]
                },
                "take_id": { "type": "string", "description": "Saved take; omitted = the latest take." },
                "track": { "type": "string", "description": "set_track / remove_track / move_track / insert_clip: track id (v1, a1, ref, b:<lane id>, added v2 / a2 …), 1-based number or name fragment. move_clip / duplicate_clips: destination track (same kind). import_media: track to place the file on." },
                "tracks": { "type": "array", "items": { "type": "string" }, "description": "split / delete_range: only these tracks (default: every track)." },
                "clip": { "type": "string", "description": "split / move_clip / trim_clip / slip_clip / set_clip / default_fades: clip id or `<track>#<n>`." },
                "clips": { "type": "array", "items": { "type": "string" }, "description": "delete_clips / link / unlink / duplicate_clips: clip ids or `<track>#<n>`." },
                "at_ms": { "type": ["integer", "string"], "description": "split: where to cut (ms or \"1:05.5\"); insert_clip / import_media / duplicate_clips: where it starts; fx_audition: where playback starts." },
                "from_ms": { "type": ["integer", "string"], "description": "delete_range: start (ms or \"0:12\"); fx_audition: start of the loop." },
                "to_ms": { "type": ["integer", "string"], "description": "delete_range: end; move_clip: new start; trim_clip: new edge position (ms or \"0:20\"); fx_audition: end of the loop." },
                "edge": { "type": "string", "enum": ["start", "end"], "description": "trim_clip: which edge moves." },
                "ripple": { "type": "boolean", "description": "delete_range / delete_clips / trim_clip: close the gap / later clips follow (default false)." },
                "only": { "type": "boolean", "description": "delete_clips / duplicate_clips: leave the linked clips (default false — they go too)." },
                "gain_db": { "type": "number", "minimum": -60, "maximum": 12, "description": "set_track / set_master: fader level in dB (0 = unity, −60 = silent); set_clip: the clip's own level." },
                "pan": { "type": "number", "minimum": -1, "maximum": 1, "description": "set_track: −1 hard left, 0 centre, 1 hard right." },
                "muted": { "type": "boolean", "description": "set_track / set_master: mute." },
                "solo": { "type": "boolean", "description": "set_track: solo (overrides mute)." },
                "name": { "type": "string", "description": "set_track: new track name." },
                "label": { "type": "string", "description": "render: suffix of the new take's name (default `edit`)." },
                "fade_in_ms": { "type": ["integer", "string"], "description": "set_clip: fade-in length (0 = none)." },
                "fade_out_ms": { "type": ["integer", "string"], "description": "set_clip: fade-out length (0 = none)." },
                "linked": { "type": "boolean", "description": "set_clip / default_fades: apply to the clip's whole link group (default false)." },
                "kind": { "type": "string", "enum": ["audio", "video"], "description": "add_track: track kind." },
                "offset_ms": { "type": ["integer", "string"], "description": "place_track: where the track's source t = 0 lands on the timeline (ms, may be negative = starts part-way in) — every clip of the track shifts together." },
                "index": { "type": "integer", "minimum": 0, "description": "add_track / move_track: position among tracks of the same kind (0 = top)." },
                "source": { "type": "string", "description": "insert_clip: take | reference | backing:<lane id> | media:<id>." },
                "src_in_ms": { "type": ["integer", "string"], "description": "insert_clip: start of the source window (default 0)." },
                "src_out_ms": { "type": ["integer", "string"], "description": "insert_clip: end of the source window (default the source's end)." },
                "linked_track": { "type": "string", "description": "insert_clip: track of the other kind that gets the source's other stream, linked." },
                "path": { "type": "string", "description": "import_media: absolute path (or ~/…) of an audio / video file." },
                "media_id": { "type": "string", "description": "remove_media: the imported file's id (media:<id> from get_timeline)." },
                "plugin": { "type": "string", "description": "fx_add: installed VST3 / AU effect, name fragment (\"valhalla room\", \"AUDelay\")." },
                "slot": { "type": "string", "description": "fx_remove / fx_move / fx_bypass / fx_open: plugin in the track's chain — key, 1-based position or name fragment." },
                "position": { "type": "integer", "minimum": 1, "description": "fx_add / fx_move: 1-based place in the chain (1 = processes first; default: last)." },
                "on": { "type": "boolean", "description": "fx_bypass: true = bypass (default), false = re-enable." },
                "force": { "type": "boolean", "description": "fx_freeze: re-render even an up-to-date track." }
            },
            "required": ["action"],
            "additionalProperties": false
        })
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

use crate::modules::recorder::fx::commands::find_plugin;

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
    tools.register(RecordEdit);
    tools.register(FxChain);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::modules::telegram::agent_util::test_support::assert_fits;

    #[test]
    fn parses_edit_subcommands() {
        assert_eq!(parse_edit_args(&[]).unwrap()["action"], "get_timeline");
        let v = parse_edit_args(&["track", "Drum", "loop", "gain", "-4.5dB", "take", "rec-1"]).unwrap();
        assert_eq!((v["action"].as_str(), v["track"].as_str(), v["gain_db"].as_f64()), (Some("set_track"), Some("Drum loop"), Some(-4.5)));
        assert_eq!(v["take_id"], "rec-1");
        let v = parse_edit_args(&["track", "2", "pan", "-0.5"]).unwrap();
        assert_eq!(v["pan"].as_f64(), Some(-0.5));
        assert_eq!(parse_edit_args(&["track", "ref", "unmute"]).unwrap()["muted"], false);
        assert_eq!(parse_edit_args(&["track", "a1", "solo"]).unwrap()["solo"], true);
        assert_eq!(parse_edit_args(&["track", "3", "name", "Lead", "gtr"]).unwrap()["name"], "Lead gtr");
        let v = parse_edit_args(&["master", "gain", "-3"]).unwrap();
        assert_eq!((v["action"].as_str(), v["gain_db"].as_f64()), (Some("set_master"), Some(-3.0)));
        assert_eq!(parse_edit_args(&["master", "mute"]).unwrap()["muted"], true);
        let v = parse_edit_args(&["render", "short", "mix"]).unwrap();
        assert_eq!((v["action"].as_str(), v["label"].as_str()), (Some("render"), Some("short mix")));
        assert_eq!(parse_edit_args(&["reset"]).unwrap()["action"], "reset");
        assert!(parse_edit_args(&["track", "gain", "3"]).is_err(), "no target");
        assert!(parse_edit_args(&["track", "a1"]).is_err(), "no verb");
        assert!(parse_edit_args(&["track", "a1", "gain", "loud"]).is_err());
        assert!(parse_edit_args(&["master", "pan"]).is_err());
        assert!(parse_edit_args(&["take"]).is_err());
        assert!(parse_edit_args(&["wobble"]).is_err());
    }

    #[test]
    fn clock_times_and_clip_ops() {
        use crate::modules::recorder::timeline::{Edge, Op};
        assert_eq!(parse_clock("1:05", 1.0), Some(65_000));
        assert_eq!(parse_clock("1:05.250", 1.0), Some(65_250));
        assert_eq!(parse_clock("0:01:05", 1.0), Some(65_000));
        assert_eq!(parse_clock("12.5s", 1.0), Some(12_500));
        assert_eq!(parse_clock("800ms", 1.0), Some(800));
        assert_eq!(parse_clock("1200", 1.0), Some(1_200));
        assert_eq!(parse_clock("12", 1000.0), Some(12_000));
        assert_eq!(parse_clock("soon", 1.0), None);
        let op = clip_op("delete_range", &json!({ "from_ms": "0:12", "to_ms": 20000, "ripple": true })).unwrap();
        assert_eq!(op, Op::DeleteRange { from_ms: 12_000, to_ms: 20_000, tracks: None, ripple: true });
        let op = clip_op("trim_clip", &json!({ "clip": "a1#2", "edge": "end", "to_ms": "1:00" })).unwrap();
        assert_eq!(op, Op::TrimClip { clip: "a1#2".into(), edge: Edge::End, to_ms: 60_000, ripple: false });
        let op = clip_op("move_clip", &json!({ "clip": "Guitar#2", "to_ms": "0:30", "track": "ref" })).unwrap();
        assert_eq!(op, Op::MoveClip { clip: "Guitar#2".into(), to_ms: 30_000, track: Some("ref".into()) });
        let op = clip_op("unlink", &json!({ "clips": ["v1#1", "a1#1"] })).unwrap();
        assert_eq!(op, Op::SetLink { clips: vec!["v1#1".into(), "a1#1".into()], linked: false });
        assert_eq!(clip_op("split", &json!({ "at_ms": 65000, "tracks": "a1" })).unwrap(), Op::SplitAt { at_ms: 65_000, tracks: Some(vec!["a1".into()]), clip: None });
        assert!(clip_op("split", &json!({})).is_err());
        assert!(clip_op("trim_clip", &json!({ "clip": "a1#1", "to_ms": 5 })).is_err(), "edge missing");
        assert!(clip_op("delete_clips", &json!({ "clips": [] })).is_err());
        // Slash forms.
        let v = parse_edit_args(&["cut", "0:12", "0:20"]).unwrap();
        assert_eq!((v["action"].as_str(), v["from_ms"].as_i64(), v["to_ms"].as_i64(), v["ripple"].as_bool()), (Some("delete_range"), Some(12_000), Some(20_000), Some(true)));
        assert_eq!(parse_edit_args(&["lift", "1", "2.5"]).unwrap()["ripple"], false);
        let v = parse_edit_args(&["split", "1:05", "a1"]).unwrap();
        assert_eq!((v["at_ms"].as_i64(), v["tracks"][0].as_str()), (Some(65_000), Some("a1")));
        let v = parse_edit_args(&["move", "Guitar#2", "30"]).unwrap();
        assert_eq!((v["clip"].as_str(), v["to_ms"].as_i64()), (Some("Guitar#2"), Some(30_000)));
        assert_eq!(parse_edit_args(&["unlink", "v1#1", "a1#1"]).unwrap()["action"], "unlink");
        assert!(parse_edit_args(&["cut", "0:12"]).is_err());
        assert!(parse_edit_args(&["split"]).is_err());
    }

    #[test]
    fn edit_reset_by_slash_is_dangerous() {
        assert!(RecordCmd.dangerous("edit reset"));
        assert!(RecordCmd.dangerous("edit reset take rec-1"));
        assert!(!RecordCmd.dangerous("edit track a1 gain -3"));
        assert!(!RecordCmd.dangerous("edit render"));
    }

    #[test]
    fn edit_schema_lists_every_action() {
        let s = RecordEdit.schema();
        let actions = s["properties"]["action"]["enum"].as_array().unwrap();
        for a in ["get_timeline", "set_track", "set_master", "render", "reset", "split", "delete_range", "delete_clips", "move_clip", "trim_clip", "link", "unlink"] {
            assert!(actions.iter().any(|x| x == a), "{a}");
        }
    }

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
