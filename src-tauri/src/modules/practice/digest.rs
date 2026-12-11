//! Text renderings of the journal for Telegram (bot replies are Ukrainian,
//! like the rest of the bot): the morning-digest section, the weekly
//! summary and the `/practice` cards. Pure over `stats` output.

use super::stats::{self, ExerciseStat, PeriodSummary};

const WEEKDAY_SHORT: [&str; 7] = ["пн", "вт", "ср", "чт", "пт", "сб", "нд"];
const BAR_WIDTH: usize = 8;
const PARTIAL: [char; 8] = [' ', '▏', '▎', '▍', '▌', '▋', '▊', '▉'];

/// `1 год 05 хв`, `34 хв`, `<1 хв`.
pub fn fmt_dur(sec: i64) -> String {
    let sec = sec.max(0);
    if sec == 0 {
        return "0 хв".into();
    }
    if sec < 60 {
        return "<1 хв".into();
    }
    let min = (sec + 30) / 60;
    match (min / 60, min % 60) {
        (0, m) => format!("{m} хв"),
        (h, 0) => format!("{h} год"),
        (h, m) => format!("{h} год {m} хв"),
    }
}

/// Horizontal bar with ⅛ resolution, `width` cells at `max`.
pub fn bar(value: i64, max: i64, width: usize) -> String {
    if max <= 0 || value <= 0 {
        return " ".repeat(width);
    }
    let eighths = ((value as f64 / max as f64) * (width * 8) as f64).round().max(1.0) as usize;
    let full = (eighths / 8).min(width);
    let mut s = "█".repeat(full);
    if full < width {
        s.push(PARTIAL[eighths % 8]);
        s.push_str(&" ".repeat(width - full - 1));
    }
    s
}

/// Markdown-safe exercise label.
fn label(name: &str) -> String {
    let clean: String = name.chars().filter(|c| !matches!(c, '*' | '_' | '`' | '[' | ']')).collect();
    clean.chars().take(48).collect()
}

fn signed(v: i64, unit: impl Fn(i64) -> String) -> String {
    match v.signum() {
        1 => format!("▲ +{}", unit(v)),
        -1 => format!("▼ −{}", unit(-v)),
        _ => "= без змін".into(),
    }
}

/// `Scales — 100 → 112 BPM (▲ +12)`.
pub fn exercise_line(e: &ExerciseStat) -> String {
    let mut s = format!("• {}", label(&e.name));
    match (e.points.first(), e.points.last(), e.delta) {
        (Some(a), Some(b), Some(d)) => {
            s.push_str(&format!(" — {} → {} BPM ({})", a.bpm, b.bpm, signed(d as i64, |v| v.to_string())));
        }
        _ => {
            if let Some(b) = e.last_bpm {
                s.push_str(&format!(" — {b} BPM"));
            }
        }
    }
    s.push_str(&format!(" · {}", fmt_dur(e.total_sec)));
    s
}

/// `пн ████▌    45 хв` lines, one per day (monospace).
pub fn day_chart(summary: &PeriodSummary) -> String {
    let max = summary.per_day.iter().map(|d| d.sec).max().unwrap_or(0);
    summary
        .per_day
        .iter()
        .map(|d| {
            let wd = stats::parse_date(&d.date).map_or(0, stats::weekday) as usize;
            format!("`{} {} {}`", WEEKDAY_SHORT[wd], bar(d.sec, max, BAR_WIDTH), fmt_dur(d.sec))
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn short_date(day: i64) -> String {
    let (_, m, d) = stats::civil_from_days(day);
    format!("{d:02}.{m:02}")
}

/// Full weekly summary for `[from, from + 6]`. `None` when the week had no
/// practice at all.
pub fn weekly_text(cur: &PeriodSummary, prev_total: i64, streak: (u32, u32), from: i64) -> Option<String> {
    if cur.total_sec <= 0 {
        return None;
    }
    let mut out = format!(
        "🎸 *Практика за тиждень* ({}–{})\n{}\n\nРазом: *{}*",
        short_date(from),
        short_date(from + 6),
        day_chart(cur),
        fmt_dur(cur.total_sec),
    );
    if prev_total > 0 {
        out.push_str(&format!(" ({} до попереднього)", signed(cur.total_sec - prev_total, fmt_dur)));
    }
    out.push_str(&format!("\nДнів із практикою: {}/7", cur.days_practiced));
    if cur.takes > 0 {
        out.push_str(&format!(" · дублів: {}", cur.takes));
    }
    out.push_str(&format!("\n🔥 Серія: {} дн. · рекорд {}", streak.0, streak.1));
    let top: Vec<String> = cur.exercises.iter().take(5).map(exercise_line).collect();
    if !top.is_empty() {
        out.push_str("\n🎯 *Вправи:*\n");
        out.push_str(&top.join("\n"));
    }
    Some(out)
}

/// One-line daily recap: yesterday + this week + streak. `None` when there
/// was nothing in the last 7 days.
pub fn daily_text(yesterday_sec: i64, week_sec: i64, last7_sec: i64, streak: (u32, u32)) -> Option<String> {
    if last7_sec <= 0 {
        return None;
    }
    Some(format!(
        "🎸 *Практика:* вчора {} · цей тиждень {} · 🔥 серія {} дн.",
        fmt_dur(yesterday_sec),
        fmt_dur(week_sec),
        streak.0
    ))
}

/// Practice section of the morning digest. `weekly` (first digest day of
/// the week) → the full summary of last week, falling back to the daily
/// line; `None` when there's nothing worth saying.
pub fn digest_section(state: &super::PracticeState, weekly: bool) -> Option<String> {
    let all = state.repo.lock().ok()?.list_all().ok()?;
    let today = super::commands::today();
    let secs = stats::daily_seconds(&all);
    let streak = stats::streaks(&secs, today);
    let sum = |a: i64, b: i64| -> i64 { secs.range(a..=b).map(|(_, s)| *s).sum() };
    if weekly {
        let from = stats::week_start(today) - 7;
        let cur = stats::period_summary(&all, from, from + 6);
        if let Some(t) = weekly_text(&cur, sum(from - 7, from - 1), streak, from) {
            return Some(t);
        }
    }
    daily_text(sum(today - 1, today - 1), sum(stats::week_start(today), today), sum(today - 7, today), streak)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::modules::practice::stats::{ExercisePoint, HeatDay};

    #[test]
    fn durations() {
        assert_eq!(fmt_dur(0), "0 хв");
        assert_eq!(fmt_dur(20), "<1 хв");
        assert_eq!(fmt_dur(29 * 60 + 40), "30 хв");
        assert_eq!(fmt_dur(3600), "1 год");
        assert_eq!(fmt_dur(3600 + 5 * 60), "1 год 5 хв");
    }

    #[test]
    fn bars_scale_with_eighths() {
        assert_eq!(bar(0, 10, 4), "    ");
        assert_eq!(bar(10, 10, 4), "████");
        assert_eq!(bar(5, 10, 4), "██  ");
        assert_eq!(bar(1, 1000, 4).chars().count(), 4);
        assert!(bar(1, 1000, 4).starts_with('▏'));
    }

    fn summary(per_day: &[i64]) -> PeriodSummary {
        let from = stats::days_from_civil(2026, 12, 7); // Monday
        PeriodSummary {
            from: stats::fmt_date(from),
            to: stats::fmt_date(from + 6),
            total_sec: per_day.iter().sum(),
            metronome_sec: 0,
            recorder_sec: 0,
            manual_sec: 0,
            takes: 2,
            sessions: 3,
            days_practiced: per_day.iter().filter(|s| **s >= 60).count() as u32,
            per_day: per_day
                .iter()
                .enumerate()
                .map(|(i, s)| HeatDay { date: stats::fmt_date(from + i as i64), sec: *s })
                .collect(),
            exercises: vec![ExerciseStat {
                name: "Scales *16ths*".into(),
                sessions: 3,
                total_sec: 1800,
                last_bpm: Some(112),
                best_bpm: Some(112),
                delta: Some(12),
                last_played: 0,
                points: vec![
                    ExercisePoint { date: "2026-12-07".into(), bpm: 100 },
                    ExercisePoint { date: "2026-12-09".into(), bpm: 112 },
                ],
            }],
        }
    }

    #[test]
    fn weekly_summary_renders_chart_and_growth() {
        let s = summary(&[2700, 0, 1200, 0, 0, 600, 0]);
        let from = stats::days_from_civil(2026, 12, 7);
        let text = weekly_text(&s, 3000, (3, 9), from).unwrap();
        assert!(text.contains("07.12–13.12"), "{text}");
        assert!(text.contains("`пн ████████ 45 хв`"), "{text}");
        assert!(text.contains("`вт          0 хв`"), "{text}");
        assert!(text.contains("Разом: *1 год 15 хв* (▲ +25 хв до попереднього)"), "{text}");
        assert!(text.contains("Scales 16ths — 100 → 112 BPM (▲ +12)"), "{text}");
        assert!(text.contains("Серія: 3 дн. · рекорд 9"), "{text}");
        assert!(weekly_text(&summary(&[0; 7]), 100, (0, 0), from).is_none());
    }

    #[test]
    fn daily_line_skips_quiet_weeks() {
        assert!(daily_text(0, 0, 0, (0, 3)).is_none());
        let t = daily_text(1500, 4000, 4000, (2, 5)).unwrap();
        assert!(t.contains("вчора 25 хв") && t.contains("серія 2"), "{t}");
    }
}
