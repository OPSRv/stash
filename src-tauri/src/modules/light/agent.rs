//! Agent surface — Light: `/light` + the `light` LLM tool.
//!
//! Shared helpers live in `crate::modules::telegram::agent_util`.

use std::sync::Arc;

use async_trait::async_trait;
use serde_json::{json, Value};

use super::{LightDisplay, LightPatch, LightShape, LightSnapshot, KELVIN_MAX, KELVIN_MIN};
use crate::modules::telegram::commands_registry::{
    CommandHandler, Ctx, InlineButton, InlineKeyboard, Reply,
};
use crate::modules::telegram::state::TelegramState;
use crate::modules::telegram::tools::{Tool, ToolCtx, ToolRegistry};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    On,
    Off,
    Toggle,
    Status,
}

impl Action {
    fn parse(s: &str) -> Option<Self> {
        match s.to_ascii_lowercase().as_str() {
            "on" | "start" | "enable" => Some(Self::On),
            "off" | "stop" | "disable" => Some(Self::Off),
            "toggle" => Some(Self::Toggle),
            "status" | "state" => Some(Self::Status),
            _ => None,
        }
    }
}

/// A parsed `/light …` line: an optional action plus settings. Display
/// references stay unresolved until the display list is known.
#[derive(Debug, Default, PartialEq)]
pub struct LightArgs {
    pub action: Option<Action>,
    pub patch: LightPatch,
    pub displays: Option<Vec<String>>,
}

fn parse_bool(v: Option<&str>, key: &str) -> Result<bool, String> {
    match v.map(str::to_ascii_lowercase).as_deref() {
        Some("on" | "true" | "1" | "yes") => Ok(true),
        Some("off" | "false" | "0" | "no") => Ok(false),
        _ => Err(format!("{key} must be `on` or `off`")),
    }
}

fn parse_num(v: Option<&str>, key: &str) -> Result<f64, String> {
    v.map(|s| s.trim_end_matches(['%', 'k', 'K']))
        .and_then(|s| s.parse::<f64>().ok())
        .filter(|n| n.is_finite())
        .ok_or_else(|| format!("{key} needs a number"))
}

/// `on|off|toggle|status`, `brightness N`, `kelvin N`, `shape S` (or a bare
/// shape word), `thickness N`, `boost on|off`, `auto on|off`,
/// `countin on|off`, `display all|main|<n>|<name>[,…]` — in any order.
pub fn parse_args(args: &str) -> Result<LightArgs, String> {
    let toks: Vec<&str> = args.split_whitespace().collect();
    let mut out = LightArgs::default();
    let mut i = 0;
    while i < toks.len() {
        let key = toks[i].to_ascii_lowercase();
        let val = toks.get(i + 1).copied();
        let mut take = 2;
        match key.as_str() {
            k if Action::parse(k).is_some() => {
                out.action = Action::parse(k);
                take = 1;
            }
            k if LightShape::parse(k).is_some() => {
                out.patch.shape = LightShape::parse(k);
                take = 1;
            }
            "brightness" | "bright" | "b" => out.patch.brightness = Some(parse_num(val, "brightness")?),
            "kelvin" | "k" | "temp" | "temperature" => out.patch.kelvin = Some(parse_num(val, "kelvin")?),
            "shape" => {
                out.patch.shape =
                    Some(val.and_then(LightShape::parse).ok_or("shape must be full, frame, left or right")?)
            }
            "thickness" | "frame_thickness" | "width" => {
                out.patch.frame_thickness = Some(parse_num(val, "thickness")?)
            }
            "boost" => out.patch.boost = Some(parse_bool(val, "boost")?),
            "auto" => out.patch.auto_with_rec = Some(parse_bool(val, "auto")?),
            "countin" | "count_in" | "count-in" => out.patch.auto_at_count_in = Some(parse_bool(val, "countin")?),
            "display" | "displays" | "screen" | "screens" => {
                let v = val.ok_or("display needs `all`, `main`, a number or a name")?;
                out.displays = Some(v.split(',').map(str::to_string).filter(|s| !s.is_empty()).collect());
            }
            other => return Err(format!("unknown option `{other}`")),
        }
        i += take;
    }
    Ok(out)
}

/// Resolve display references: `all`, `main`, a 1-based index into `list`
/// or a (case-insensitive) name fragment.
pub fn resolve_displays(refs: &[String], list: &[LightDisplay]) -> Result<Vec<u32>, String> {
    let mut ids = Vec::new();
    for r in refs {
        let r = r.trim().to_lowercase();
        let found: Vec<u32> = if r == "all" {
            list.iter().map(|d| d.id).collect()
        } else if r == "main" || r == "primary" {
            list.iter().filter(|d| d.main).map(|d| d.id).collect()
        } else if let Ok(n) = r.parse::<usize>() {
            list.get(n.wrapping_sub(1)).map(|d| d.id).into_iter().collect()
        } else {
            list.iter().filter(|d| d.name.to_lowercase().contains(&r)).map(|d| d.id).collect()
        };
        if found.is_empty() {
            return Err(format!("no display matches `{r}`"));
        }
        for id in found {
            if !ids.contains(&id) {
                ids.push(id);
            }
        }
    }
    Ok(ids)
}

fn display_names(snap: &LightSnapshot, list: &[LightDisplay]) -> String {
    let names: Vec<&str> = list
        .iter()
        .filter(|d| snap.settings.displays.contains(&d.id))
        .map(|d| d.name.as_str())
        .collect();
    if names.is_empty() {
        list.iter().find(|d| d.main).map(|d| d.name.clone()).unwrap_or_else(|| "main display".into())
    } else {
        names.join(", ")
    }
}

pub fn status_text(snap: &LightSnapshot, list: &[LightDisplay]) -> String {
    let s = &snap.settings;
    let shape = match s.shape {
        LightShape::Frame => format!("frame {} pt", s.frame_thickness),
        other => other.as_str().to_string(),
    };
    let mut extras = Vec::new();
    if s.boost {
        extras.push("boost".to_string());
    }
    if s.auto_with_rec {
        extras.push(if s.auto_at_count_in { "auto from count-in" } else { "auto with REC" }.to_string());
    }
    format!(
        "{} Light {}{} · {}% · {} K · {} · {}{}",
        if snap.on { "💡" } else { "⚫️" },
        if snap.on { "on" } else { "off" },
        if snap.on && snap.auto { " (auto)" } else { "" },
        s.brightness,
        s.kelvin,
        shape,
        display_names(snap, list),
        if extras.is_empty() { String::new() } else { format!(" · {}", extras.join(", ")) },
    )
}

/// Apply settings + action through the same paths the UI uses. Window work
/// waits on the main thread, so it runs on a blocking worker.
async fn run(app: &tauri::AppHandle, args: LightArgs) -> Result<(LightSnapshot, Vec<LightDisplay>), String> {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let list = super::list_displays(&app);
        let mut patch = args.patch;
        if let Some(refs) = &args.displays {
            patch.displays = Some(resolve_displays(refs, &list)?);
        }
        let mut snap = if patch.is_empty() {
            app_snapshot(&app)?
        } else {
            super::update(&app, &patch)?
        };
        snap = match args.action {
            Some(Action::On) => super::set_on(&app, true, false)?,
            Some(Action::Off) => super::set_on(&app, false, false)?,
            Some(Action::Toggle) => super::toggle(&app)?,
            Some(Action::Status) | None => snap,
        };
        Ok((snap, list))
    })
    .await
    .map_err(|e| e.to_string())?
}

fn app_snapshot(app: &tauri::AppHandle) -> Result<LightSnapshot, String> {
    use tauri::Manager;
    Ok(app.try_state::<super::LightState>().ok_or("light state not initialised")?.snapshot())
}

// -------------------- /light --------------------

pub struct LightCmd;

#[async_trait]
impl CommandHandler for LightCmd {
    fn name(&self) -> &'static str {
        "light"
    }
    fn description(&self) -> &'static str {
        "Screen fill light for the camera: on/off, brightness, colour temperature, shape, displays, boost, auto with REC."
    }
    fn usage(&self) -> &'static str {
        "/light [on|off|toggle|status] [brightness <0-100>] [kelvin <2700-6500>] [shape full|frame|left|right] [thickness <pt>] [display all|main|<n>|<name>] [boost on|off] [auto on|off] [countin on|off]"
    }
    async fn handle(&self, ctx: Ctx, args: &str) -> Reply {
        let parsed = match parse_args(args) {
            Ok(p) => p,
            Err(e) => return Reply::text(format!("⚠️ {e}\nUsage: {}", self.usage())),
        };
        match run(&ctx.app, parsed).await {
            Ok((snap, list)) => light_card(status_text(&snap, &list)),
            Err(e) => Reply::text(format!("⚠️ light: {e}")),
        }
    }
}

/// Explicit on/off (idempotent) rather than toggle — a stale card must never
/// flip the light.
fn light_card(text: String) -> Reply {
    let b = |text: &str, args: &str| InlineButton::new(text, format!("refresh:light:{args}"));
    Reply {
        text,
        keyboard: Some(InlineKeyboard {
            rows: vec![
                vec![b("💡 On", "on"), b("⚫️ Off", "off")],
                vec![b("🕯 3200 K", "kelvin 3200"), b("◻️ 4300 K", "kelvin 4300"), b("☀️ 5600 K", "kelvin 5600")],
                vec![b("50%", "brightness 50"), b("80%", "brightness 80"), b("100%", "brightness 100")],
            ],
        }),
        ..Default::default()
    }
}

// -------------------- light tool --------------------

pub struct LightTool;

#[async_trait]
impl Tool for LightTool {
    fn name(&self) -> &'static str {
        "light"
    }
    fn description(&self) -> &'static str {
        "Screen fill light for the camera (Studio): paints the chosen displays white, \
         tinted by colour temperature, so the user's face/guitar is lit while recording. \
         `action`: `on`, `off`, `toggle`, `status`, or `set` (only change settings; also \
         implied when settings are given without an action — they apply live while the \
         light is on). `displays`: which monitors to light — names (fragment, \
         case-insensitive), 1-based indexes as listed by `status`, `main`, or `all`. \
         `brightness` 0–100 %, `kelvin` 2700 (warm, tungsten) … 6500 (cool daylight); \
         5600 matches camera daylight balance. `shape`: `full` screen, `frame` (a border \
         of `frame_thickness` points — softer, leaves the middle usable), `left` / \
         `right` half (side light). `boost:true` raises the display's own backlight to \
         max while the light is on and restores it afterwards (built-in / Apple displays \
         only). `auto:true` turns the light on when a recording starts and off after \
         Stop; with `auto_at_count_in:true` it comes on already at the count-in. The \
         floating camera preview always stays above the light. Settings persist."
    }
    fn schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "action": { "type": "string", "enum": ["on", "off", "toggle", "set", "status"] },
                "displays": {
                    "type": "array",
                    "items": { "type": "string" },
                    "description": "Display names / 1-based indexes / `main` / `all`."
                },
                "brightness": { "type": "number", "minimum": 0, "maximum": 100 },
                "kelvin": { "type": "number", "minimum": KELVIN_MIN, "maximum": KELVIN_MAX },
                "shape": { "type": "string", "enum": ["full", "frame", "left", "right"] },
                "frame_thickness": {
                    "type": "number",
                    "minimum": super::THICKNESS_MIN,
                    "maximum": super::THICKNESS_MAX,
                    "description": "Frame width in points (shape `frame`)."
                },
                "boost": { "type": "boolean" },
                "auto": { "type": "boolean", "description": "On with REC, off after Stop." },
                "auto_at_count_in": { "type": "boolean", "description": "With auto: turn on at count-in start." }
            },
            "additionalProperties": false
        })
    }
    async fn invoke(&self, ctx: &ToolCtx, args: Value) -> Result<Value, String> {
        let app = ctx.app.as_ref().ok_or("app handle unavailable")?;
        let parsed = tool_args(&args)?;
        let (snap, list) = run(app, parsed).await?;
        Ok(json!({
            "result": status_text(&snap, &list),
            "on": snap.on,
            "settings": snap.settings,
            "displays": list.iter().enumerate().map(|(i, d)| json!({
                "index": i + 1,
                "name": d.name,
                "main": d.main,
                "lit": snap.settings.displays.contains(&d.id),
                "boost_supported": d.supports_brightness,
            })).collect::<Vec<_>>(),
        }))
    }
}

/// Tool JSON → the same `LightArgs` the slash command builds.
pub fn tool_args(args: &Value) -> Result<LightArgs, String> {
    let num = |k: &str| args.get(k).and_then(Value::as_f64);
    let flag = |k: &str| args.get(k).and_then(Value::as_bool);
    let action = match args.get("action").and_then(Value::as_str) {
        None | Some("set") => None,
        Some(a) => Some(Action::parse(a).ok_or_else(|| format!("unknown action `{a}`"))?),
    };
    let shape = match args.get("shape").and_then(Value::as_str) {
        None => None,
        Some(s) => Some(LightShape::parse(s).ok_or_else(|| format!("unknown shape `{s}`"))?),
    };
    let displays = args.get("displays").and_then(Value::as_array).map(|a| {
        a.iter()
            .filter_map(|v| v.as_str().map(str::to_string).or_else(|| v.as_u64().map(|n| n.to_string())))
            .collect::<Vec<_>>()
    });
    Ok(LightArgs {
        action,
        displays,
        patch: LightPatch {
            displays: None,
            brightness: num("brightness"),
            kelvin: num("kelvin"),
            shape,
            frame_thickness: num("frame_thickness"),
            boost: flag("boost"),
            auto_with_rec: flag("auto"),
            auto_at_count_in: flag("auto_at_count_in"),
        },
    })
}

/// Register this module's slash commands.
pub fn register_commands(tg: &Arc<TelegramState>, _app: &tauri::AppHandle) {
    tg.register_command(LightCmd);
}

/// Register this module's LLM tools.
pub fn register_tools(tools: &mut ToolRegistry, _app: &tauri::AppHandle) {
    tools.register(LightTool);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::modules::telegram::agent_util::test_support::assert_fits;

    fn disp(id: u32, name: &str, main: bool) -> LightDisplay {
        LightDisplay {
            id,
            name: name.into(),
            main,
            builtin: main,
            x: 0.0,
            y: 0.0,
            width: 100.0,
            height: 100.0,
            supports_brightness: main,
        }
    }

    #[test]
    fn parses_actions_and_settings_in_any_order() {
        let a = parse_args("on brightness 60% kelvin 3200K frame thickness 40 boost on").unwrap();
        assert_eq!(a.action, Some(Action::On));
        assert_eq!(a.patch.brightness, Some(60.0));
        assert_eq!(a.patch.kelvin, Some(3200.0));
        assert_eq!(a.patch.shape, Some(LightShape::Frame));
        assert_eq!(a.patch.frame_thickness, Some(40.0));
        assert_eq!(a.patch.boost, Some(true));

        let b = parse_args("shape left display 2,studio auto on countin off").unwrap();
        assert_eq!(b.action, None);
        assert_eq!(b.patch.shape, Some(LightShape::Left));
        assert_eq!(b.displays, Some(vec!["2".to_string(), "studio".to_string()]));
        assert_eq!(b.patch.auto_with_rec, Some(true));
        assert_eq!(b.patch.auto_at_count_in, Some(false));

        assert_eq!(parse_args("").unwrap(), LightArgs::default());
        assert!(parse_args("brightness").is_err());
        assert!(parse_args("shape round").is_err());
        assert!(parse_args("dance").is_err());
    }

    #[test]
    fn resolves_display_references() {
        let list = [disp(7, "Built-in Display", true), disp(9, "Studio Display", false)];
        assert_eq!(resolve_displays(&["all".into()], &list).unwrap(), vec![7, 9]);
        assert_eq!(resolve_displays(&["main".into()], &list).unwrap(), vec![7]);
        assert_eq!(resolve_displays(&["2".into()], &list).unwrap(), vec![9]);
        assert!(resolve_displays(&["studio".into(), "1".into(), "9".into()], &list).is_err());
        assert_eq!(resolve_displays(&["STUDIO".into(), "1".into()], &list).unwrap(), vec![9, 7]);
        assert!(resolve_displays(&["0".into()], &list).is_err());
    }

    #[test]
    fn tool_args_map_onto_the_patch() {
        let a = tool_args(&json!({
            "action": "set", "kelvin": 4300, "shape": "right", "displays": ["all"], "auto": true
        }))
        .unwrap();
        assert_eq!(a.action, None);
        assert_eq!(a.patch.kelvin, Some(4300.0));
        assert_eq!(a.patch.shape, Some(LightShape::Right));
        assert_eq!(a.patch.auto_with_rec, Some(true));
        assert_eq!(a.displays, Some(vec!["all".to_string()]));
        assert_eq!(tool_args(&json!({ "action": "toggle" })).unwrap().action, Some(Action::Toggle));
        assert!(tool_args(&json!({ "action": "blink" })).is_err());
        assert!(tool_args(&json!({ "shape": "round" })).is_err());
    }

    #[test]
    fn status_mentions_the_essentials() {
        let list = [disp(7, "Built-in Display", true)];
        let snap = LightSnapshot { on: true, auto: true, settings: Default::default() };
        let t = status_text(&snap, &list);
        assert!(t.contains("on (auto)") && t.contains("5600 K") && t.contains("Built-in Display"), "{t}");
    }

    #[test]
    fn card_callbacks_fit() {
        assert_fits(&light_card("x".into()).keyboard.unwrap());
    }
}
