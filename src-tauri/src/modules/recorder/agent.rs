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
        "/record [start|stop|toggle|video|audio|gain <0..2>|mode <audio|video>|backing <on|off>|channel <stereo|1|2>]"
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
        let payload = RecorderRemote {
            action: Some(action.clone()),
            mode,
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
         machine — it only takes effect while the app window is open."
    }
    fn schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["start", "stop", "toggle"]
                },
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
            out = run_slash(ctx, "record", action).await?;
        }
        Ok(out)
    }
}

/// Register this module's slash commands.
pub fn register_commands(tg: &Arc<TelegramState>, _app: &tauri::AppHandle) {
    tg.register_command(RecordCmd);
}

/// Register this module's LLM tools.
pub fn register_tools(tools: &mut ToolRegistry, _app: &tauri::AppHandle) {
    tools.register(RecordControl);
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
    fn record_keyboard_fits() {
        let rec = record_card("x".into()).keyboard.unwrap();
        assert_fits(&rec);
    }
}
