//! Agent surface — Practice journal: `/practice` slash command + the
//! `practice_journal` LLM tool ("how much did I practice this week?").
//! `lib.rs` / `telegram::assistant` call `register_commands` /
//! `register_tools`. `delete` / `clear` are gated in `telegram/confirm.rs`.

use std::sync::Arc;

use async_trait::async_trait;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

use super::commands::{self as svc, ManualEntry};
use super::digest::{day_chart, exercise_line, fmt_dur, weekly_text};
use super::stats::{self, week_start};
use super::PracticeState;
use crate::modules::telegram::commands_registry::{
    CommandHandler, Ctx, InlineButton, InlineKeyboard, Reply,
};
use crate::modules::telegram::state::TelegramState;
use crate::modules::telegram::tools::{Tool, ToolCtx, ToolRegistry};

pub fn register_commands(tg: &Arc<TelegramState>, app: &AppHandle) {
    if let Some(st) = app.try_state::<Arc<PracticeState>>() {
        tg.register_command(PracticeCmd { state: Arc::clone(st.inner()) });
    }
}

pub fn register_tools(tools: &mut ToolRegistry, app: &AppHandle) {
    if let Some(st) = app.try_state::<Arc<PracticeState>>() {
        tools.register(PracticeJournalTool { state: Arc::clone(st.inner()) });
    }
}

// -------------------- periods --------------------

/// Inclusive local-day range for a named period, relative to `today`.
pub fn period_range(period: &str, today: i64) -> Option<(i64, i64)> {
    let week = week_start(today);
    let (y, m, _) = stats::civil_from_days(today);
    let month = stats::days_from_civil(y, m, 1);
    Some(match period.trim().to_ascii_lowercase().as_str() {
        "today" => (today, today),
        "yesterday" => (today - 1, today - 1),
        "week" | "this_week" => (week, today),
        "last_week" => (week - 7, week - 1),
        "month" | "this_month" => (month, today),
        "last_month" => {
            let (py, pm) = if m == 1 { (y - 1, 12) } else { (y, m - 1) };
            (stats::days_from_civil(py, pm, 1), month - 1)
        }
        "7d" => (today - 6, today),
        "30d" => (today - 29, today),
        "90d" => (today - 89, today),
        "year" | "365d" => (today - 364, today),
        "all" => (i64::MIN / 4, today),
        _ => return None,
    })
}

fn resolve_range(args: &Value, today: i64, default: &str) -> Result<(i64, i64), String> {
    let date = |k: &str| -> Result<Option<i64>, String> {
        match args.get(k).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
            Some(s) => stats::parse_date(s).map(Some).ok_or_else(|| format!("invalid {k} '{s}', expected YYYY-MM-DD")),
            None => Ok(None),
        }
    };
    let (from, to) = (date("from")?, date("to")?);
    if from.is_some() || to.is_some() {
        let to = to.unwrap_or(today);
        let from = from.unwrap_or(to - 6);
        return Ok((from.min(to), from.max(to)));
    }
    let p = args.get("period").and_then(Value::as_str).unwrap_or(default);
    period_range(p, today).ok_or_else(|| format!("unknown period '{p}'"))
}

// -------------------- /practice --------------------

pub struct PracticeCmd {
    state: Arc<PracticeState>,
}

fn keyboard() -> InlineKeyboard {
    InlineKeyboard {
        rows: vec![
            vec![
                InlineButton::new("Сьогодні", "refresh:practice:today"),
                InlineButton::new("Тиждень", "refresh:practice:week"),
                InlineButton::new("Місяць", "refresh:practice:month"),
            ],
            vec![
                InlineButton::new("🔥 Серія", "refresh:practice:streak"),
                InlineButton::new("🎯 Вправи", "refresh:practice:exercises"),
                InlineButton::new("☰ Меню", "refresh:menu"),
            ],
        ],
    }
}

fn card(state: &PracticeState, verb: &str) -> Result<String, String> {
    let today = svc::today();
    let all = state.repo.lock().map_err(|e| e.to_string())?.list_all().map_err(|e| e.to_string())?;
    let secs = stats::daily_seconds(&all);
    let (cur, best) = stats::streaks(&secs, today);
    Ok(match verb {
        "" | "today" | "сьогодні" => {
            let s = stats::period_summary(&all, today, today);
            let mut t = format!("🎸 *Практика сьогодні:* {}", fmt_dur(s.total_sec));
            if s.takes > 0 {
                t.push_str(&format!(" · дублів: {}", s.takes));
            }
            t.push_str(&format!("\n🔥 Серія: {cur} дн. · рекорд {best}"));
            let ex: Vec<String> = s.exercises.iter().take(5).map(exercise_line).collect();
            if !ex.is_empty() {
                t.push_str("\n\n");
                t.push_str(&ex.join("\n"));
            }
            t
        }
        "week" | "тиждень" => {
            let from = week_start(today);
            let s = stats::period_summary(&all, from, from + 6);
            let prev: i64 = secs.range(from - 7..=from - 1).map(|(_, v)| *v).sum();
            weekly_text(&s, prev, (cur, best), from)
                .unwrap_or_else(|| "🎸 Цього тижня практики ще не було.".into())
        }
        "month" | "місяць" => {
            let (from, to) = period_range("month", today).expect("known period");
            let s = stats::period_summary(&all, from, to);
            if s.total_sec <= 0 {
                "🎸 Цього місяця практики ще не було.".into()
            } else {
                let mut t = format!(
                    "🎸 *Практика за місяць:* {}\nДнів із практикою: {} · дублів: {}\n🔥 Серія: {cur} дн. · рекорд {best}",
                    fmt_dur(s.total_sec),
                    s.days_practiced,
                    s.takes
                );
                let ex: Vec<String> = s.exercises.iter().take(8).map(exercise_line).collect();
                if !ex.is_empty() {
                    t.push_str("\n🎯 *Вправи:*\n");
                    t.push_str(&ex.join("\n"));
                }
                t
            }
        }
        "streak" | "серія" => {
            let last7 = stats::period_summary(&all, today - 6, today);
            format!("🔥 *Серія:* {cur} дн. поспіль · рекорд {best}\n\n{}", day_chart(&last7))
        }
        "exercises" | "вправи" => {
            let ex = stats::exercise_stats(&all, today - 29, today);
            if ex.is_empty() {
                "🎯 За останні 30 днів вправ не записано.".into()
            } else {
                let lines: Vec<String> = ex.iter().take(12).map(exercise_line).collect();
                format!("🎯 *Вправи за 30 днів:*\n{}", lines.join("\n"))
            }
        }
        other => return Err(format!("невідома підкоманда `{other}`")),
    })
}

#[async_trait]
impl CommandHandler for PracticeCmd {
    fn name(&self) -> &'static str {
        "practice"
    }
    fn description(&self) -> &'static str {
        "Журнал практики: хвилини з метрономом, дублі, ріст BPM по вправах, серія днів"
    }
    fn usage(&self) -> &'static str {
        "/practice [today|week|month|streak|exercises]"
    }
    async fn handle(&self, _ctx: Ctx, args: &str) -> Reply {
        let verb = args.trim().to_lowercase();
        match card(&self.state, &verb) {
            Ok(text) => Reply { text, keyboard: Some(keyboard()), ..Default::default() },
            Err(e) => Reply::text(format!("⚠️ {e}\nВикористання: {}", self.usage())),
        }
    }
}

// -------------------- practice_journal tool --------------------

pub struct PracticeJournalTool {
    state: Arc<PracticeState>,
}

fn session_json(s: &super::repo::Session) -> Value {
    json!({
        "id": s.id,
        "kind": s.kind,
        "date": stats::fmt_date(stats::local_day(s.started_at, s.tz_offset_sec)),
        "started_at": s.started_at,
        "duration_min": (s.duration_sec as f64 / 60.0 * 10.0).round() / 10.0,
        "exercise": s.exercise,
        "bpm_start": s.bpm_start,
        "bpm_end": s.bpm_end,
        "bpm_max": s.bpm_max,
        "meter": s.meter,
        "takes": s.takes,
        "note": s.note,
    })
}

fn minutes(sec: i64) -> f64 {
    (sec as f64 / 60.0 * 10.0).round() / 10.0
}

#[async_trait]
impl Tool for PracticeJournalTool {
    fn name(&self) -> &'static str {
        "practice_journal"
    }
    fn description(&self) -> &'static str {
        "Musical practice journal, filled automatically from the metronome \
         (minutes, BPM per exercise; the exercise is the active metronome \
         preset) and recorder takes. Actions: `summary` — totals for a period \
         (minutes overall / by source, takes, days practised, per-day minutes, \
         exercises); `exercises` — per-exercise BPM progression (last, best, \
         growth, day-by-day points), optionally filtered by `exercise`; \
         `streak` — current and best run of consecutive days; `list` — raw \
         sessions newest first; `log` — record practice done away from the \
         metronome (e.g. 'log 20 minutes of scales at 120'); `delete` — remove \
         one session by id; `clear` — wipe the whole journal. Periods are \
         local calendar periods; `week` = Monday → today."
    }
    fn schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "action": { "type": "string", "enum": ["summary", "exercises", "streak", "list", "log", "delete", "clear"] },
                "period": {
                    "type": "string",
                    "enum": ["today", "yesterday", "week", "last_week", "month", "last_month", "7d", "30d", "90d", "year", "all"],
                    "description": "Named period (summary / exercises / list). Default: week for summary, 30d for exercises."
                },
                "from": { "type": "string", "description": "Range start YYYY-MM-DD (inclusive); overrides period." },
                "to": { "type": "string", "description": "Range end YYYY-MM-DD (inclusive); default today." },
                "exercise": { "type": "string", "description": "exercises: case-insensitive name filter. log: exercise label (default 'Practice')." },
                "minutes": { "type": "number", "minimum": 1, "maximum": 720, "description": "log: practice length in minutes." },
                "bpm": { "type": "integer", "minimum": 20, "maximum": 400, "description": "log: tempo reached." },
                "date": { "type": "string", "description": "log: local day YYYY-MM-DD (default today)." },
                "note": { "type": "string", "description": "log: optional free-text note." },
                "limit": { "type": "integer", "minimum": 1, "maximum": 200, "description": "list: max sessions (default 20)." },
                "id": { "type": "integer", "description": "delete: session id from `list`." }
            },
            "required": ["action"],
            "additionalProperties": false
        })
    }
    async fn invoke(&self, ctx: &ToolCtx, args: Value) -> Result<Value, String> {
        let st = &self.state;
        let app = ctx.app.as_ref();
        let today = svc::today();
        let action = args.get("action").and_then(Value::as_str).unwrap_or("summary").trim().to_ascii_lowercase();
        match action.as_str() {
            "summary" => {
                let (from, to) = resolve_range(&args, today, "week")?;
                let s = svc::summary(st, from, to)?;
                Ok(json!({
                    "from": s.from, "to": s.to,
                    "total_min": minutes(s.total_sec),
                    "metronome_min": minutes(s.metronome_sec),
                    "recorder_min": minutes(s.recorder_sec),
                    "manual_min": minutes(s.manual_sec),
                    "takes": s.takes,
                    "sessions": s.sessions,
                    "days_practiced": s.days_practiced,
                    "per_day_min": s.per_day.iter().filter(|d| d.sec > 0).map(|d| json!({ "date": d.date, "min": minutes(d.sec) })).collect::<Vec<_>>(),
                    "exercises": s.exercises.iter().take(10).map(|e| json!({
                        "name": e.name, "min": minutes(e.total_sec), "last_bpm": e.last_bpm, "best_bpm": e.best_bpm, "bpm_delta": e.delta,
                    })).collect::<Vec<_>>(),
                }))
            }
            "exercises" => {
                let (from, to) = resolve_range(&args, today, "30d")?;
                let filter = args.get("exercise").and_then(Value::as_str).map(|s| s.trim().to_lowercase()).filter(|s| !s.is_empty());
                let s = svc::summary(st, from, to)?;
                let items: Vec<Value> = s
                    .exercises
                    .iter()
                    .filter(|e| filter.as_ref().is_none_or(|f| e.name.to_lowercase().contains(f.as_str())))
                    .map(|e| json!({
                        "name": e.name, "sessions": e.sessions, "min": minutes(e.total_sec),
                        "last_bpm": e.last_bpm, "best_bpm": e.best_bpm, "bpm_delta": e.delta,
                        "points": e.points,
                    }))
                    .collect();
                Ok(json!({ "from": s.from, "to": s.to, "exercises": items }))
            }
            "streak" => {
                let all = st.repo.lock().map_err(|e| e.to_string())?.list_all().map_err(|e| e.to_string())?;
                let secs = stats::daily_seconds(&all);
                let (current, best) = stats::streaks(&secs, today);
                Ok(json!({
                    "current_days": current, "best_days": best,
                    "practiced_today": secs.get(&today).is_some_and(|s| *s >= stats::STREAK_MIN_SEC),
                    "min_minutes_per_day": stats::STREAK_MIN_SEC / 60,
                }))
            }
            "list" => {
                let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(20).clamp(1, 200) as u32;
                let ranged = args.get("from").is_some() || args.get("to").is_some() || args.get("period").is_some();
                let (from, to) = if ranged { resolve_range(&args, today, "all").map(|(a, b)| (Some(a), Some(b)))? } else { (None, None) };
                let rows = svc::list(st, limit, from, to)?;
                Ok(json!({ "sessions": rows.iter().map(session_json).collect::<Vec<_>>() }))
            }
            "log" => {
                let entry = ManualEntry {
                    minutes: args.get("minutes").and_then(Value::as_f64).ok_or("log needs `minutes`")?,
                    exercise: args.get("exercise").and_then(Value::as_str).map(str::to_string),
                    bpm: args.get("bpm").and_then(Value::as_u64).map(|b| b as u32),
                    date: args.get("date").and_then(Value::as_str).map(str::to_string),
                    note: args.get("note").and_then(Value::as_str).map(str::to_string),
                };
                let row = svc::log_manual(app, st, entry)?;
                Ok(json!({ "logged": session_json(&row) }))
            }
            "delete" => {
                let id = args.get("id").and_then(Value::as_i64).ok_or("delete needs `id`")?;
                Ok(json!({ "deleted": svc::delete(app, st, id)?, "id": id }))
            }
            "clear" => Ok(json!({ "cleared": svc::clear(app, st)? })),
            other => Err(format!("unknown action '{other}'")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::modules::practice::repo::PracticeRepo;
    use crate::modules::telegram::agent_util::test_support::tool_ctx;
    use rusqlite::Connection;

    fn tool() -> PracticeJournalTool {
        let repo = PracticeRepo::new(Connection::open_in_memory().unwrap()).unwrap();
        PracticeJournalTool { state: Arc::new(PracticeState::new(repo, "/nonexistent".into())) }
    }

    #[test]
    fn periods() {
        let today = stats::days_from_civil(2026, 3, 4); // Wednesday
        assert_eq!(period_range("week", today), Some((today - 2, today)));
        assert_eq!(period_range("last_week", today), Some((today - 9, today - 3)));
        assert_eq!(
            period_range("last_month", today),
            Some((stats::days_from_civil(2026, 2, 1), stats::days_from_civil(2026, 2, 28)))
        );
        let jan = stats::days_from_civil(2026, 1, 10);
        assert_eq!(period_range("last_month", jan).unwrap().0, stats::days_from_civil(2025, 12, 1));
        assert_eq!(period_range("bogus", today), None);
    }

    #[tokio::test]
    async fn log_then_summarise_and_delete() {
        let t = tool();
        let ctx = tool_ctx();
        let logged = t
            .invoke(&ctx, json!({ "action": "log", "minutes": 20, "exercise": "Scales", "bpm": 120 }))
            .await
            .unwrap();
        let id = logged["logged"]["id"].as_i64().unwrap();
        let s = t.invoke(&ctx, json!({ "action": "summary", "period": "today" })).await.unwrap();
        assert_eq!(s["total_min"], json!(20.0));
        assert_eq!(s["manual_min"], json!(20.0));
        assert_eq!(s["exercises"][0]["name"], json!("Scales"));
        let ex = t.invoke(&ctx, json!({ "action": "exercises", "exercise": "scal" })).await.unwrap();
        assert_eq!(ex["exercises"][0]["best_bpm"], json!(120));
        let streak = t.invoke(&ctx, json!({ "action": "streak" })).await.unwrap();
        assert_eq!(streak["current_days"], json!(1));
        let list = t.invoke(&ctx, json!({ "action": "list" })).await.unwrap();
        assert_eq!(list["sessions"].as_array().unwrap().len(), 1);
        let del = t.invoke(&ctx, json!({ "action": "delete", "id": id })).await.unwrap();
        assert_eq!(del["deleted"], json!(true));
        assert!(t.invoke(&ctx, json!({ "action": "log", "minutes": 0 })).await.is_err());
        assert!(t.invoke(&ctx, json!({ "action": "log", "minutes": 5, "date": "2999-01-01" })).await.is_err());
        assert!(t.invoke(&ctx, json!({ "action": "summary", "from": "nope" })).await.is_err());
    }

    #[test]
    fn slash_cards_render_without_data() {
        let t = tool();
        for verb in ["", "week", "month", "streak", "exercises"] {
            assert!(card(&t.state, verb).is_ok(), "{verb}");
        }
        assert!(card(&t.state, "bogus").is_err());
    }
}
