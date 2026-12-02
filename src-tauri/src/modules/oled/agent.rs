//! Agent surface — OLED status display: `/oled` + `oled_control`.
//! Shared helpers live in `crate::modules::telegram::agent_util`.

use std::sync::Arc;

use async_trait::async_trait;
use serde_json::{json, Value};

use super::commands::{self as oled, OledStatus};
use super::state::OledState;
use crate::modules::telegram::agent_util::now_ms;
use crate::modules::telegram::commands_registry::{
    CommandHandler, Ctx, InlineButton, InlineKeyboard, Reply,
};
use crate::modules::telegram::state::TelegramState;
use crate::modules::telegram::tools::{Tool, ToolCtx, ToolRegistry};

/// Parsed `/oled` arguments.
#[derive(Debug, Clone, PartialEq)]
pub enum OledArgs {
    Status,
    Enable(bool),
    Host(String),
    Text(String),
}

pub fn parse_oled_args(args: &str) -> Result<OledArgs, String> {
    let raw = args.trim();
    let (head, rest) = raw
        .split_once(char::is_whitespace)
        .map(|(h, r)| (h, r.trim()))
        .unwrap_or((raw, ""));
    let head_lc = head.to_lowercase();
    Ok(match (head_lc.as_str(), rest.is_empty()) {
        ("", _) | ("status", true) => OledArgs::Status,
        ("on" | "enable" | "увімкни", true) => OledArgs::Enable(true),
        ("off" | "disable" | "вимкни", true) => OledArgs::Enable(false),
        ("host", true) => return Err("вкажи адресу: /oled host <host|ip>".into()),
        ("host", false) => OledArgs::Host(rest.to_string()),
        _ => OledArgs::Text(raw.to_string()),
    })
}

fn ago(ms: i64) -> String {
    let s = ((now_ms() - ms) / 1000).max(0);
    if s < 60 {
        format!("{s} с тому")
    } else {
        format!("{} хв тому", s / 60)
    }
}

fn format_status(st: &OledStatus) -> String {
    let mut out = format!(
        "📟 OLED: {} · host `{}`",
        if st.enabled {
            "увімкнено"
        } else {
            "вимкнено"
        },
        st.host
    );
    if st.connected {
        out.push_str("\n🟢 На зв'язку");
        if let Some(ms) = st.last_ok_ms {
            out.push_str(&format!(" (остання відправка {})", ago(ms)));
        }
    } else if let Some(e) = &st.last_error {
        out.push_str(&format!("\n🔴 Недоступний: {e}"));
    } else if st.enabled {
        out.push_str("\n⏳ Підключення…");
    }
    if let Some(d) = &st.device {
        let mut bits = Vec::new();
        if let Some(fw) = &d.fw {
            bits.push(format!("fw {fw}"));
        }
        if let Some(ip) = &d.ip {
            bits.push(ip.clone());
        }
        if let Some(r) = d.rssi {
            bits.push(format!("RSSI {r} dBm"));
        }
        if !bits.is_empty() {
            out.push_str(&format!("\nℹ️ {}", bits.join(" · ")));
        }
    }
    if let Some(s) = &st.screen {
        out.push_str(&format!("\n🖥 {} | {}", s.title, s.text));
    }
    out
}

fn oled_card(text: String, enabled: bool) -> Reply {
    let toggle = if enabled {
        InlineButton::new("⏹ Вимкнути", "refresh:oled:off")
    } else {
        InlineButton::new("▶️ Увімкнути", "refresh:oled:on")
    };
    Reply {
        text,
        keyboard: Some(InlineKeyboard {
            rows: vec![vec![toggle, InlineButton::new("🔄", "refresh:oled:status")]],
        }),
        ..Default::default()
    }
}

fn oled_state(app: &tauri::AppHandle) -> Result<Arc<OledState>, String> {
    super::driver::state(app).ok_or_else(|| "oled state not initialised".to_string())
}

// -------------------- /oled --------------------

pub struct OledCmd;

#[async_trait]
impl CommandHandler for OledCmd {
    fn name(&self) -> &'static str {
        "oled"
    }
    fn description(&self) -> &'static str {
        "OLED-дисплей на ESP32: статус, on/off, адреса пристрою або будь-який текст на екран (тримається 15 с)."
    }
    fn usage(&self) -> &'static str {
        "/oled [status|on|off|host <addr>|<text>]"
    }
    async fn handle(&self, ctx: Ctx, args: &str) -> Reply {
        let state = match oled_state(&ctx.app) {
            Ok(s) => s,
            Err(e) => return Reply::text(format!("⚠️ {e}")),
        };
        let parsed = match parse_oled_args(args) {
            Ok(p) => p,
            Err(e) => return Reply::text(format!("⚠️ {e}\nВикористання: {}", self.usage())),
        };
        let result = match parsed {
            OledArgs::Status => {
                // Best-effort live probe so the card shows fresh device info.
                let _ = oled::refresh_info(&state).await;
                Ok((None, oled::status(&state)))
            }
            OledArgs::Enable(on) => oled::set_enabled(&ctx.app, &state, on).map(|s| (None, s)),
            OledArgs::Host(h) => oled::set_host(&ctx.app, &state, &h).map(|s| (None, s)),
            OledArgs::Text(t) => oled::send_text(&ctx.app, &state, None, &t, None)
                .await
                .map(|s| (Some(format!("✅ Показую на OLED: «{t}»")), s)),
        };
        match result {
            Ok((note, st)) => {
                let body = format_status(&st);
                let text = match note {
                    Some(n) => format!("{n}\n\n{body}"),
                    None => body,
                };
                oled_card(text, st.enabled)
            }
            Err(e) => {
                let st = oled::status(&state);
                oled_card(
                    format!("⚠️ OLED: {e}\n\n{}", format_status(&st)),
                    st.enabled,
                )
            }
        }
    }
}

// -------------------- oled_control (LLM tool) --------------------

pub struct OledControl;

#[async_trait]
impl Tool for OledControl {
    fn name(&self) -> &'static str {
        "oled_control"
    }
    fn description(&self) -> &'static str {
        "Control the small ESP32 OLED status display (128x32) that mirrors what Stash is doing \
         (Pomodoro, metronome, drums, music, else clock + CPU/RAM). Actions: `status` (connection, \
         device info, current frame), `enable` / `disable` the live status push, `set_host` \
         (device hostname or IP, default stash-oled.local), `show_text` (put custom text on the \
         screen; it overrides the live status for `hold_sec` seconds, default 15; optional \
         `title` header). The big line shows ~12 chars and scrolls longer text."
    }
    fn schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["status", "enable", "disable", "set_host", "show_text"]
                },
                "host": { "type": "string", "description": "For set_host: hostname or IP, e.g. stash-oled.local or 192.168.1.42" },
                "text": { "type": "string", "description": "For show_text: main line" },
                "title": { "type": "string", "description": "For show_text: optional header (~25 chars)" },
                "hold_sec": { "type": "integer", "minimum": 1, "maximum": 3600, "description": "For show_text: seconds the text stays (default 15)" }
            },
            "required": ["action"],
            "additionalProperties": false
        })
    }
    async fn invoke(&self, ctx: &ToolCtx, args: Value) -> Result<Value, String> {
        let app = ctx
            .app
            .clone()
            .ok_or_else(|| "oled_control requires an app handle".to_string())?;
        let state = oled_state(&app)?;
        let action = args
            .get("action")
            .and_then(Value::as_str)
            .unwrap_or("status");
        let st = match action {
            "status" => {
                let _ = oled::refresh_info(&state).await;
                oled::status(&state)
            }
            "enable" => oled::set_enabled(&app, &state, true)?,
            "disable" => oled::set_enabled(&app, &state, false)?,
            "set_host" => {
                let host = args
                    .get("host")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "set_host requires `host`".to_string())?;
                oled::set_host(&app, &state, host)?
            }
            "show_text" => {
                let text = args
                    .get("text")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "show_text requires `text`".to_string())?;
                let title = args.get("title").and_then(Value::as_str);
                let hold = args
                    .get("hold_sec")
                    .and_then(Value::as_u64)
                    .map(|h| h.min(3600) as u32);
                oled::send_text(&app, &state, title, text, hold).await?
            }
            other => return Err(format!("unknown action: {other}")),
        };
        serde_json::to_value(st).map_err(|e| e.to_string())
    }
}

/// Register this module's slash commands.
pub fn register_commands(tg: &Arc<TelegramState>, _app: &tauri::AppHandle) {
    tg.register_command(OledCmd);
}

/// Register this module's LLM tools.
pub fn register_tools(tools: &mut ToolRegistry, _app: &tauri::AppHandle) {
    tools.register(OledControl);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_oled_args() {
        assert_eq!(parse_oled_args("").unwrap(), OledArgs::Status);
        assert_eq!(parse_oled_args(" status ").unwrap(), OledArgs::Status);
        assert_eq!(parse_oled_args("ON").unwrap(), OledArgs::Enable(true));
        assert_eq!(parse_oled_args("off").unwrap(), OledArgs::Enable(false));
        assert_eq!(
            parse_oled_args("host 192.168.1.7").unwrap(),
            OledArgs::Host("192.168.1.7".into())
        );
        assert!(parse_oled_args("host").is_err());
        // Anything else — including sentences starting with a keyword — is text.
        assert_eq!(
            parse_oled_args("on air in 5").unwrap(),
            OledArgs::Text("on air in 5".into())
        );
        assert_eq!(
            parse_oled_args("Привіт, світ").unwrap(),
            OledArgs::Text("Привіт, світ".into())
        );
    }

    #[test]
    fn card_toggle_is_refresh() {
        let kb = oled_card("x".into(), false).keyboard.unwrap();
        assert_eq!(kb.rows[0][0].callback_data, "refresh:oled:on");
    }
}
