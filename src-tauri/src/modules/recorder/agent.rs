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
/// takes effect once the Valeton tab (which hosts the recorder) is mounted.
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
/// `mode audio|video`, `backing on|off`, `channel stereo|1|2`. Returns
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
        "Керувати рекордером у Valeton. Приклади: `start`, `stop`, `toggle`, `gain 1.5`."
    }
    fn usage(&self) -> &'static str {
        "/record [start|stop|toggle|video|audio [count_in <0-4>] [auto_trim <on|off>]|gain <0..2>|mode <audio|video>|backing <on|off>|channel <stereo|1|2>]"
    }
    async fn handle(&self, ctx: Ctx, args: &str) -> Reply {
        let mut toks = args.split_whitespace();
        let first = toks.next();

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
            reveal_tab(&ctx.app, "valeton-editor");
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
                    reveal_tab(&ctx.app, "valeton-editor");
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
        // Reveal + mount the Valeton editor (which hosts the recorder shell)
        // so its `recorder:remote` listener is attached before we emit.
        reveal_tab(&ctx.app, "valeton-editor");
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
    "⚠️ Рекордер не відповів — відкрий Stash → Valeton (вигляд з педалями).";

/// Deliver a `recorder:remote` payload with retries until the (lazy) Valeton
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
        "Control the recorder in the Valeton tab: audio-only takes or quick \
         video takes (camera / iPhone Continuity Camera + the audio interface). \
         `action:\"start\"` begins a take, `action:\"stop\"` ends and saves it. \
         `mode` picks `audio` or `video` (applied before `action`, so \
         mode:video + action:start records a video). `backing:true` mixes the \
         Metronome / Drum machine into the take (latency-compensated); false \
         records only the input. `channel` picks the interface input: `stereo`, \
         `left` (input 1, centred) or `right` (input 2, centred) — use left/right \
         for a guitar or mic plugged into one input of a stereo interface. \
         `gain` sets the input level as a linear multiplier (1.0 = unity, range \
         0..2), live and persisted. Settings persist for later takes. Start the \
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
         window. Edits target `take_id`, or the latest take when omitted (latest \
         video take for set_av_offset / crop). With `action:\"start\"`: \
         `count_in` (0–4 bars) plays a count-in before capture, `auto_trim:true` \
         cuts the silent head/tail (reaching for the guitar / for Stop) when \
         the take is saved."
    }
    fn schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["start", "stop", "toggle", "set_av_offset", "trim", "crop"]
                },
                "take_id": {
                    "type": "string",
                    "description": "Take to edit (set_av_offset / trim / crop); omitted = latest take (latest video take for set_av_offset / crop)."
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
                "channel": { "type": "string", "enum": ["stereo", "left", "right"] }
            },
            "additionalProperties": false
        })
    }
    async fn invoke(&self, ctx: &ToolCtx, args: Value) -> Result<Value, String> {
        let action = args.get("action").and_then(|v| v.as_str());
        if let Some(a @ ("set_av_offset" | "trim" | "crop")) = action {
            let app = ctx.app.as_ref().ok_or("app handle unavailable")?;
            return edit_take(app, a, &args).await;
        }
        let gain = args.get("gain").and_then(|v| v.as_f64());
        let mode = args.get("mode").and_then(|v| v.as_str());
        let backing = args.get("backing").and_then(|v| v.as_bool());
        let channel = args.get("channel").and_then(|v| v.as_str());
        if action.is_none() && gain.is_none() && mode.is_none() && backing.is_none() && channel.is_none()
        {
            return Err("provide `action`, `mode`, `backing`, `channel` and/or `gain`".to_string());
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

/// `set_av_offset` / `trim` / `crop` on a stored take — same core fns as the
/// `recorder_set_av_offset` / `recorder_trim` / `recorder_crop` commands.
async fn edit_take(app: &tauri::AppHandle, action: &str, args: &Value) -> Result<Value, String> {
    use crate::modules::recorder::commands::{self as rc, RecorderState};
    use crate::modules::recorder::edit;
    let st = app
        .try_state::<RecorderState>()
        .ok_or("the recorder is not available")?;
    let take = rc::take_or_latest(&st, args.get("take_id").and_then(Value::as_str), action != "trim")?;
    let id = take.id;
    let int = |k: &str| args.get(k).and_then(Value::as_i64).ok_or(format!("`{action}` needs `{k}`"));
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

// -------------------- /fx + fx_chain (plugin FX) --------------------
//
// FX runs in the backend (plugin host sidecar), so unlike `/record` these
// act directly on `FxState` and work even while the popup is closed.

use crate::modules::recorder::fx::commands as fx;
use crate::modules::recorder::fx::{FxSlot, FxState};
use tauri::Manager;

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
        for k in ["aspect", "zoom", "focus_x", "focus_y", "count_in", "auto_trim"] {
            assert!(s["properties"].get(k).is_some(), "{k}");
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
