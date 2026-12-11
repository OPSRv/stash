//! Agent surface — Tuner: `/tuner` + `tuner_control`.
//!
//! Shared helpers live in `crate::modules::telegram::agent_util`.

use std::sync::Arc;

use async_trait::async_trait;
use serde_json::{json, Value};
use tauri::Manager;

use crate::modules::telegram::agent_util::{emit_with_ack, reveal_tab, run_slash};
use crate::modules::telegram::commands_registry::{
    CommandHandler, Ctx, InlineButton, InlineKeyboard, Reply,
};
use crate::modules::telegram::state::TelegramState;
use crate::modules::telegram::tools::{Tool, ToolCtx, ToolRegistry};
use crate::modules::tuner::commands::TunerStateHandle;
use crate::modules::tuner::state::{is_valid_tuning, normalize_a4, TunerState, A4_MAX, A4_MIN};

// -------------------- /tuner --------------------

/// Payload for the `tuner:remote` event. The Studio tab expands its Tuner
/// section (mounting the shell, which applies the preset, starts listening
/// and acks); `action: "stop"` collapses the section instead, releasing the
/// microphone. Only the fields that were asked for are set.
#[derive(Debug, Clone, Default, serde::Serialize)]
pub struct TunerRemote {
    pub tuning_id: Option<String>,
    pub a4_hz: Option<f64>,
    /// Target string: 1 = highest … 6 = lowest; 0 = back to auto.
    pub string: Option<u8>,
    pub action: Option<String>,
}

/// A single note token (with flats/sharps) → the pitch-class slug used in
/// tuning ids (all sharp-based, e.g. `eb` and `d#` both map to `dsharp`).
fn note_to_slug(tok: &str) -> Option<&'static str> {
    match tok {
        "e" => Some("e"),
        "eb" | "d#" | "ds" | "dsharp" => Some("dsharp"),
        "d" => Some("d"),
        "db" | "c#" | "cs" | "csharp" => Some("csharp"),
        "c" => Some("c"),
        "b" => Some("b"),
        "bb" | "a#" | "as" | "asharp" => Some("asharp"),
        "a" => Some("a"),
        _ => None,
    }
}

/// Resolve free-form input ("drop d", "eb standard", a raw id) to a canonical
/// tuning id, or None when nothing recognisable is present.
fn resolve_tuning(raw: &str) -> Option<String> {
    let s = raw.trim().to_ascii_lowercase();
    let s = s.strip_prefix("tuning=").unwrap_or(&s).trim();
    if s.is_empty() {
        return None;
    }
    // Already a canonical id (allow spaces/underscores in place of dashes).
    let dashed = s.replace([' ', '_'], "-");
    if is_valid_tuning(&dashed) {
        return Some(dashed);
    }
    let is_drop = s.contains("drop");
    let prefix = if is_drop { "drop" } else { "standard" };
    // First note-like token wins (skips words like "drop"/"standard").
    let root = s.split([' ', '-', '_']).find_map(note_to_slug);
    let id = match root {
        Some(r) => format!("{prefix}-{r}"),
        // "drop" / "standard" with no explicit root → the canonical default.
        None if is_drop => "drop-d".to_string(),
        None if s.contains("standard") || s.contains("std") => "standard-e".to_string(),
        None => return None,
    };
    is_valid_tuning(&id).then_some(id)
}

/// Strings every built-in tuning has (string 1 = highest).
const STRING_COUNT: u8 = 6;

/// Parsed `/tuner` arguments.
#[derive(Debug, Default, PartialEq)]
struct TunerArgs {
    stop: bool,
    tuning_id: Option<String>,
    a4_hz: Option<f64>,
    string: Option<u8>,
}

/// `/tuner [<tuning>] [a4=<432-446>] [string=<1-6|auto>]` or `/tuner stop`.
/// Key/value tokens may appear anywhere; whatever is left is the tuning.
fn parse_args(raw: &str) -> Result<TunerArgs, String> {
    let mut out = TunerArgs::default();
    let mut rest: Vec<&str> = Vec::new();
    for tok in raw.split_whitespace() {
        let low = tok.to_ascii_lowercase();
        if matches!(low.as_str(), "stop" | "off" | "close") {
            out.stop = true;
        } else if let Some(v) = low.strip_prefix("a4=") {
            let hz = v.trim_end_matches("hz").parse::<f64>().map_err(|_| format!("невірне A4 `{v}`"))?;
            if !(A4_MIN..=A4_MAX).contains(&hz) {
                return Err(format!("A4 має бути {A4_MIN}–{A4_MAX} Hz"));
            }
            out.a4_hz = Some(normalize_a4(hz));
        } else if let Some(v) = low.strip_prefix("string=").or_else(|| low.strip_prefix("s=")) {
            out.string = Some(match v {
                "auto" | "0" => 0,
                _ => match v.parse::<u8>() {
                    Ok(n) if (1..=STRING_COUNT).contains(&n) => n,
                    _ => return Err(format!("невірна струна `{v}` (1–{STRING_COUNT} або auto)")),
                },
            });
        } else {
            rest.push(tok);
        }
    }
    let tuning = rest.join(" ");
    if !tuning.trim().is_empty() {
        out.tuning_id = Some(resolve_tuning(&tuning).ok_or_else(|| format!("невідомий стрій `{}`", tuning.trim()))?);
    }
    if out.stop && (out.tuning_id.is_some() || out.a4_hz.is_some() || out.string.is_some()) {
        return Err("`stop` не поєднується з іншими параметрами".into());
    }
    Ok(out)
}

fn tuner_path(app: &tauri::AppHandle) -> Option<std::path::PathBuf> {
    let handle = app.try_state::<TunerStateHandle>()?;
    let fallback = handle.path.lock().unwrap().clone();
    Some(
        app.path()
            .app_data_dir()
            .map(|d| d.join("tuner.json"))
            .unwrap_or(fallback),
    )
}

/// Persist the chosen tuning / A4 so they survive even when the Tuner
/// section is closed (the live `tuner:remote` event only reaches a mounted
/// shell — the shell also re-reads these on mount).
fn persist_tuner(app: &tauri::AppHandle, tuning_id: Option<&str>, a4_hz: Option<f64>) {
    if tuning_id.is_none() && a4_hz.is_none() {
        return;
    }
    if let Some(path) = tuner_path(app) {
        let mut st = TunerState::load(&path);
        if let Some(id) = tuning_id {
            st.tuning_id = id.to_string();
        }
        if let Some(hz) = a4_hz {
            st.a4_hz = hz;
        }
        st.normalize();
        let _ = st.save(&path);
    }
}

fn read_tuner_state(app: &tauri::AppHandle) -> TunerState {
    tuner_path(app).map(|p| TunerState::load(&p)).unwrap_or_default()
}

pub struct TunerCmd;

#[async_trait]
impl CommandHandler for TunerCmd {
    fn name(&self) -> &'static str {
        "tuner"
    }
    fn description(&self) -> &'static str {
        "Тюнер у Studio: стрій, калібрування A4, фіксація струни; `stop` вимикає мікрофон. Приклади: `drop d`, `eb standard a4=442`, `string=6`."
    }
    fn usage(&self) -> &'static str {
        "/tuner [<tuning>] [a4=<432-446>] [string=<1-6|auto>]  напр. `drop d`, `e standard a4=442`, `string=5`\n/tuner stop"
    }
    async fn handle(&self, ctx: Ctx, args: &str) -> Reply {
        let parsed = match parse_args(args) {
            Ok(p) => p,
            Err(e) => return Reply::text(format!("⚠️ {e}\nВикористання: {}", self.usage())),
        };
        persist_tuner(&ctx.app, parsed.tuning_id.as_deref(), parsed.a4_hz);
        // Reveal Studio and keep re-emitting: the first emit that lands
        // expands the Tuner section, and the shell (mounted mid-wait) applies
        // the preset and acks. `stop` is acked by Studio itself.
        if !parsed.stop {
            reveal_tab(&ctx.app, "studio");
        }
        let payload = serde_json::to_value(TunerRemote {
            tuning_id: parsed.tuning_id.clone(),
            a4_hz: parsed.a4_hz,
            string: parsed.string,
            action: parsed.stop.then(|| "stop".to_string()),
        })
        .unwrap_or_default();
        let ack = emit_with_ack(
            &ctx.app,
            "tuner:remote",
            payload,
            std::time::Duration::from_secs(4),
        )
        .await;
        let st = read_tuner_state(&ctx.app);
        let current = parsed.tuning_id.clone().unwrap_or(st.tuning_id);
        let a4 = parsed.a4_hz.unwrap_or(st.a4_hz);
        let text = if parsed.stop {
            if ack.is_some() {
                "🎸 Тюнер вимкнено — мікрофон звільнено".to_string()
            } else {
                "⚠️ Studio не відповів — тюнер, ймовірно, вже закритий".to_string()
            }
        } else if ack.is_some() {
            let string = match parsed.string {
                Some(0) => " · струна: авто".to_string(),
                Some(n) => format!(" · струна {n}"),
                None => String::new(),
            };
            format!("🎸 Тюнер слухає (Studio) · стрій {current} · A4 {a4} Hz{string}")
        } else {
            format!(
                "⚠️ Тюнер не відповів — відкрий Stash → Studio → Tuner. Стрій {current}, A4 {a4} Hz збережено."
            )
        };
        Reply {
            text,
            keyboard: Some(tuner_keyboard(&current)),
            ..Default::default()
        }
    }
}

/// Common tunings as one-tap picks; the current one is marked with `•`.
fn tuner_keyboard(current: &str) -> InlineKeyboard {
    let b = |label: &str, id: &str| {
        let text = if id == current {
            format!("• {label}")
        } else {
            label.to_string()
        };
        InlineButton::new(text, format!("refresh:tuner:{id}"))
    };
    InlineKeyboard {
        rows: vec![
            vec![
                b("E std", "standard-e"),
                b("E♭ std", "standard-dsharp"),
                b("D std", "standard-d"),
            ],
            vec![
                b("Drop D", "drop-d"),
                b("Drop C♯", "drop-csharp"),
                b("Drop C", "drop-c"),
            ],
            vec![
                InlineButton::new("🔄 Відкрити знову", "refresh:tuner"),
                InlineButton::new("⏹ Вимкнути", "refresh:tuner:stop"),
            ],
        ],
    }
}

// -------------------- tuner_control tool --------------------

pub struct TunerControl;

#[async_trait]
impl Tool for TunerControl {
    fn name(&self) -> &'static str {
        "tuner_control"
    }
    fn description(&self) -> &'static str {
        "Open the guitar tuner (a mic-based chromatic tuner in the Studio tab) and \
         start listening, optionally selecting a tuning, the A4 reference and a \
         target string; or stop it (releases the microphone). Standard-shape \
         tunings run from E down to A; drop-shape tunings from Drop D down to \
         Drop A. Omit `tuning` to keep the saved one. Map the user's words \
         (\"drop D\", \"half-step down / Eb\", \"D standard\", \"tune to 432\", \
         \"low E string\" = string 6, \"high E\" = string 1) to the args."
    }
    fn schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["open", "stop"],
                    "description": "`open` (default) shows the tuner and starts listening; `stop` closes it and frees the mic."
                },
                "tuning": {
                    "type": "string",
                    "description": "Canonical tuning id to switch to.",
                    "enum": [
                        "standard-e", "standard-dsharp", "standard-d", "standard-csharp",
                        "standard-c", "standard-b", "standard-asharp", "standard-a",
                        "drop-d", "drop-csharp", "drop-c", "drop-b", "drop-asharp", "drop-a"
                    ]
                },
                "a4_hz": {
                    "type": "integer",
                    "minimum": 432,
                    "maximum": 446,
                    "description": "A4 calibration in Hz (concert pitch is 440)."
                },
                "string": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": 6,
                    "description": "Lock the target to one string: 1 = highest (thin e) … 6 = lowest (thick E); 0 = back to auto (nearest string)."
                }
            },
            "additionalProperties": false
        })
    }
    async fn invoke(&self, ctx: &ToolCtx, args: Value) -> Result<Value, String> {
        if args.get("action").and_then(|v| v.as_str()) == Some("stop") {
            return run_slash(ctx, "tuner", "stop").await;
        }
        let mut parts: Vec<String> = Vec::new();
        if let Some(t) = args.get("tuning").and_then(|v| v.as_str()) {
            parts.push(t.to_string());
        }
        if let Some(hz) = args.get("a4_hz").and_then(|v| v.as_f64()) {
            parts.push(format!("a4={}", normalize_a4(hz)));
        }
        if let Some(n) = args.get("string").and_then(|v| v.as_u64()) {
            parts.push(if n == 0 { "string=auto".into() } else { format!("string={n}") });
        }
        run_slash(ctx, "tuner", &parts.join(" ")).await
    }
}

/// Register this module's slash commands.
pub fn register_commands(tg: &Arc<TelegramState>, _app: &tauri::AppHandle) {
    tg.register_command(TunerCmd);
}

/// Register this module's LLM tools.
pub fn register_tools(tools: &mut ToolRegistry, _app: &tauri::AppHandle) {
    tools.register(TunerControl);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::modules::telegram::agent_util::test_support::{all_callbacks, assert_fits};

    #[test]
    fn resolve_tuning_accepts_canonical_ids() {
        assert_eq!(resolve_tuning("standard-e").as_deref(), Some("standard-e"));
        assert_eq!(resolve_tuning("drop-a").as_deref(), Some("drop-a"));
        // spaces/underscores stand in for dashes
        assert_eq!(resolve_tuning("drop a").as_deref(), Some("drop-a"));
    }

    #[test]
    fn resolve_tuning_parses_free_text() {
        assert_eq!(resolve_tuning("drop d").as_deref(), Some("drop-d"));
        assert_eq!(resolve_tuning("Drop D").as_deref(), Some("drop-d"));
        assert_eq!(resolve_tuning("e standard").as_deref(), Some("standard-e"));
        assert_eq!(resolve_tuning("standard e").as_deref(), Some("standard-e"));
        // flats map onto the sharp-based slugs
        assert_eq!(resolve_tuning("eb standard").as_deref(), Some("standard-dsharp"));
        assert_eq!(resolve_tuning("drop c#").as_deref(), Some("drop-csharp"));
        // tuning= prefix is stripped
        assert_eq!(resolve_tuning("tuning=drop b").as_deref(), Some("drop-b"));
    }

    #[test]
    fn resolve_tuning_defaults_and_rejects() {
        // bare category words fall back to the canonical default of that shape
        assert_eq!(resolve_tuning("drop").as_deref(), Some("drop-d"));
        assert_eq!(resolve_tuning("standard").as_deref(), Some("standard-e"));
        // nothing recognisable
        assert_eq!(resolve_tuning("half step down"), None);
        assert_eq!(resolve_tuning(""), None);
    }

    #[test]
    fn parse_args_reads_every_field() {
        assert_eq!(parse_args("").unwrap(), TunerArgs::default());
        let p = parse_args("drop d a4=442 string=6").unwrap();
        assert_eq!(p.tuning_id.as_deref(), Some("drop-d"));
        assert_eq!(p.a4_hz, Some(442.0));
        assert_eq!(p.string, Some(6));
        assert!(!p.stop);
        // key/value tokens anywhere, tuning words around them
        let p = parse_args("a4=432hz eb standard").unwrap();
        assert_eq!(p.tuning_id.as_deref(), Some("standard-dsharp"));
        assert_eq!(p.a4_hz, Some(432.0));
        assert_eq!(parse_args("string=auto").unwrap().string, Some(0));
        assert_eq!(parse_args("s=1").unwrap().string, Some(1));
        assert!(parse_args("stop").unwrap().stop);
        assert!(parse_args("OFF").unwrap().stop);
    }

    #[test]
    fn parse_args_rejects_bad_values() {
        assert!(parse_args("a4=500").is_err());
        assert!(parse_args("a4=abc").is_err());
        assert!(parse_args("string=7").is_err());
        assert!(parse_args("half step down").is_err());
        assert!(parse_args("stop drop d").is_err());
    }

    #[test]
    fn tuner_keyboard_fits() {
        let kb = tuner_keyboard("drop-csharp");
        assert_fits(&kb);
        assert!(all_callbacks(&kb).iter().all(|d| d.starts_with("refresh:")));
        for d in all_callbacks(&tuner_keyboard("standard-e")) {
            if let Some(id) = d.strip_prefix("refresh:tuner:") {
                assert!(id == "stop" || is_valid_tuning(id), "bad tuning id: {id}");
            }
        }
    }
}
