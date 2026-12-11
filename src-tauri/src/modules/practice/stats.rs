//! Pure aggregation over practice sessions: local-day bucketing, streaks,
//! per-exercise BPM progression and the dashboard payload. No I/O — the
//! clock and the UTC offset are always passed in, so everything here is
//! testable across midnight and time zones.
//!
//! Day numbers are "days since 1970-01-01 in local time". A session is
//! bucketed with the UTC offset that was in effect when it was logged
//! (`tz_offset_sec`), so travelling never re-dates old practice; "today"
//! uses the current offset.

use std::collections::{BTreeMap, BTreeSet};

use serde::Serialize;

use super::repo::Session;

pub const DAY_SECS: i64 = 86_400;
/// A day counts toward the streak with at least this much practice.
pub const STREAK_MIN_SEC: i64 = 60;

pub fn local_day(ts: i64, offset: i64) -> i64 {
    (ts + offset).div_euclid(DAY_SECS)
}

/// Monday = 0 … Sunday = 6 (1970-01-01 was a Thursday).
pub fn weekday(day: i64) -> u32 {
    (day + 3).rem_euclid(7) as u32
}

/// Monday of the week containing `day`.
pub fn week_start(day: i64) -> i64 {
    day - weekday(day) as i64
}

/// Split `[start, start + dur)` into `(local day, seconds)` pieces, so a
/// session running across midnight counts toward both days.
pub fn split_by_day(start: i64, dur: i64, offset: i64) -> Vec<(i64, i64)> {
    let mut out = Vec::new();
    let end = start + dur.max(0);
    let mut t = start;
    while t < end {
        let day = local_day(t, offset);
        let day_end = (day + 1) * DAY_SECS - offset;
        let piece_end = end.min(day_end);
        out.push((day, piece_end - t));
        t = piece_end;
    }
    out
}

/// Union of `(start, end, offset)` intervals — overlapping metronome and
/// recorder time counts once. A merged piece keeps the offset of its
/// earliest member.
pub fn union_intervals(mut v: Vec<(i64, i64, i64)>) -> Vec<(i64, i64, i64)> {
    v.retain(|(s, e, _)| e > s);
    v.sort_by_key(|(s, _, _)| *s);
    let mut out: Vec<(i64, i64, i64)> = Vec::with_capacity(v.len());
    for (s, e, o) in v {
        match out.last_mut() {
            Some(last) if s <= last.1 => last.1 = last.1.max(e),
            _ => out.push((s, e, o)),
        }
    }
    out
}

/// Practice seconds per local day (overlaps counted once).
pub fn daily_seconds(sessions: &[Session]) -> BTreeMap<i64, i64> {
    let intervals = sessions
        .iter()
        .map(|s| (s.started_at, s.started_at + s.duration_sec.max(0), s.tz_offset_sec))
        .collect();
    let mut out = BTreeMap::new();
    for (s, e, o) in union_intervals(intervals) {
        for (day, secs) in split_by_day(s, e - s, o) {
            *out.entry(day).or_insert(0) += secs;
        }
    }
    out
}

/// Recorder takes per local day (by the take's start).
pub fn daily_takes(sessions: &[Session]) -> BTreeMap<i64, i64> {
    let mut out = BTreeMap::new();
    for s in sessions.iter().filter(|s| s.takes > 0) {
        *out.entry(local_day(s.started_at, s.tz_offset_sec)).or_insert(0) += s.takes;
    }
    out
}

/// `(current, best)` streak of consecutive local days with at least
/// [`STREAK_MIN_SEC`] of practice. The current streak is still alive when
/// today has nothing yet but yesterday counted.
pub fn streaks(days: &BTreeMap<i64, i64>, today: i64) -> (u32, u32) {
    let qualifying: BTreeSet<i64> = days
        .iter()
        .filter(|(d, s)| **s >= STREAK_MIN_SEC && **d <= today)
        .map(|(d, _)| *d)
        .collect();
    let mut best = 0u32;
    let mut run = 0u32;
    let mut prev: Option<i64> = None;
    for &d in &qualifying {
        run = if prev == Some(d - 1) { run + 1 } else { 1 };
        best = best.max(run);
        prev = Some(d);
    }
    let anchor = if qualifying.contains(&today) {
        Some(today)
    } else if qualifying.contains(&(today - 1)) {
        Some(today - 1)
    } else {
        None
    };
    let current = anchor.map_or(0, |mut d| {
        let mut n = 0u32;
        while qualifying.contains(&d) {
            n += 1;
            d -= 1;
        }
        n
    });
    (current, best)
}

// -------------------- calendar dates --------------------

/// Day number → (year, month, day). Howard Hinnant's `civil_from_days`.
pub fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// (year, month, day) → day number. Inverse of [`civil_from_days`].
pub fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let m = m as i64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// `YYYY-MM-DD` for a day number.
pub fn fmt_date(day: i64) -> String {
    let (y, m, d) = civil_from_days(day);
    format!("{y:04}-{m:02}-{d:02}")
}

/// Parse `YYYY-MM-DD` into a day number (validates the calendar date).
pub fn parse_date(s: &str) -> Option<i64> {
    let mut it = s.trim().splitn(3, '-');
    let y: i64 = it.next()?.parse().ok()?;
    let m: u32 = it.next()?.parse().ok()?;
    let d: u32 = it.next()?.parse().ok()?;
    if !(1..=12).contains(&m) || d == 0 || d > 31 {
        return None;
    }
    let day = days_from_civil(y, m, d);
    (civil_from_days(day) == (y, m, d)).then_some(day)
}

// -------------------- exercises --------------------

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct ExercisePoint {
    pub date: String,
    /// Highest BPM reached that day.
    pub bpm: u32,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct ExerciseStat {
    pub name: String,
    /// Sessions in the range.
    pub sessions: u32,
    /// Seconds in the range (sum of the exercise's own sessions).
    pub total_sec: i64,
    /// Tempo the most recent session ended at (any time).
    pub last_bpm: Option<u32>,
    /// Highest BPM ever reached on this exercise.
    pub best_bpm: Option<u32>,
    /// Last day's best minus the first day's best within the range
    /// (`None` with fewer than two days of BPM data).
    pub delta: Option<i32>,
    /// Unix seconds of the latest session (any time).
    pub last_played: i64,
    /// One point per local day in the range (day's max BPM), oldest first.
    pub points: Vec<ExercisePoint>,
}

/// Per-exercise stats for exercises practised within `[from, to]` (local
/// days). `all` is the full history — `last_bpm` / `best_bpm` look beyond
/// the range. Sessions without an exercise name (a bare recorder take) are
/// left out. Most recently played first.
pub fn exercise_stats(all: &[Session], from: i64, to: i64) -> Vec<ExerciseStat> {
    let mut by_name: BTreeMap<&str, Vec<&Session>> = BTreeMap::new();
    for s in all.iter().filter(|s| !s.exercise.trim().is_empty()) {
        by_name.entry(s.exercise.as_str()).or_default().push(s);
    }
    let mut out = Vec::new();
    for (name, mut list) in by_name {
        list.sort_by_key(|s| s.started_at);
        let in_range: Vec<&&Session> = list
            .iter()
            .filter(|s| {
                let d = local_day(s.started_at, s.tz_offset_sec);
                d >= from && d <= to
            })
            .collect();
        if in_range.is_empty() {
            continue;
        }
        let mut per_day: BTreeMap<i64, u32> = BTreeMap::new();
        for s in &in_range {
            if let Some(b) = s.peak_bpm() {
                let e = per_day.entry(local_day(s.started_at, s.tz_offset_sec)).or_insert(0);
                *e = (*e).max(b);
            }
        }
        let points: Vec<ExercisePoint> = per_day
            .iter()
            .map(|(d, b)| ExercisePoint { date: fmt_date(*d), bpm: *b })
            .collect();
        let delta = match (points.first(), points.last()) {
            (Some(a), Some(b)) if points.len() >= 2 => Some(b.bpm as i32 - a.bpm as i32),
            _ => None,
        };
        let last = list.last().expect("non-empty");
        out.push(ExerciseStat {
            name: name.to_string(),
            sessions: in_range.len() as u32,
            total_sec: in_range.iter().map(|s| s.duration_sec.max(0)).sum(),
            last_bpm: list.iter().rev().find_map(|s| s.bpm_end.or(s.bpm_max)),
            best_bpm: list.iter().filter_map(|s| s.peak_bpm()).max(),
            delta,
            last_played: last.started_at,
            points,
        });
    }
    out.sort_by(|a, b| b.last_played.cmp(&a.last_played));
    out
}

// -------------------- dashboard --------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Range {
    Days7,
    Days30,
    Weeks12,
}

impl Range {
    pub fn parse(s: &str) -> Self {
        match s.trim().to_ascii_lowercase().as_str() {
            "30d" | "month" => Range::Days30,
            "12w" | "quarter" => Range::Weeks12,
            _ => Range::Days7,
        }
    }
    pub fn as_str(self) -> &'static str {
        match self {
            Range::Days7 => "7d",
            Range::Days30 => "30d",
            Range::Weeks12 => "12w",
        }
    }
    /// First local day covered, given today.
    pub fn first_day(self, today: i64) -> i64 {
        match self {
            Range::Days7 => today - 6,
            Range::Days30 => today - 29,
            Range::Weeks12 => week_start(today) - 77,
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Bucket {
    /// First local day of the bucket, `YYYY-MM-DD`.
    pub start: String,
    /// 1 (daily ranges) or 7 (12-week range).
    pub days: u32,
    pub sec: i64,
    pub takes: i64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct HeatDay {
    pub date: String,
    pub sec: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct Dashboard {
    pub today: String,
    pub range: &'static str,
    pub today_sec: i64,
    /// Calendar week (Monday → today).
    pub week_sec: i64,
    pub prev_week_sec: i64,
    pub takes_week: i64,
    pub total_sec: i64,
    pub streak_current: u32,
    pub streak_best: u32,
    pub buckets: Vec<Bucket>,
    pub exercises: Vec<ExerciseStat>,
    /// 12 whole weeks, Monday first, ending with the current week (future
    /// days of this week are omitted).
    pub heatmap: Vec<HeatDay>,
    pub recent: Vec<Session>,
}

fn sum_days(days: &BTreeMap<i64, i64>, from: i64, to: i64) -> i64 {
    days.range(from..=to).map(|(_, s)| *s).sum()
}

pub fn build_dashboard(all: &[Session], recent: Vec<Session>, now: i64, offset: i64, range: Range) -> Dashboard {
    let today = local_day(now, offset);
    let secs = daily_seconds(all);
    let takes = daily_takes(all);
    let week = week_start(today);
    let (streak_current, streak_best) = streaks(&secs, today);
    let first = range.first_day(today);
    let buckets = match range {
        Range::Weeks12 => (0..12)
            .map(|i| {
                let start = first + i * 7;
                Bucket {
                    start: fmt_date(start),
                    days: 7,
                    sec: sum_days(&secs, start, start + 6),
                    takes: sum_days(&takes, start, start + 6),
                }
            })
            .collect(),
        _ => (first..=today)
            .map(|d| Bucket {
                start: fmt_date(d),
                days: 1,
                sec: secs.get(&d).copied().unwrap_or(0),
                takes: takes.get(&d).copied().unwrap_or(0),
            })
            .collect(),
    };
    let heat_from = week - 77;
    Dashboard {
        today: fmt_date(today),
        range: range.as_str(),
        today_sec: secs.get(&today).copied().unwrap_or(0),
        week_sec: sum_days(&secs, week, today),
        prev_week_sec: sum_days(&secs, week - 7, week - 1),
        takes_week: sum_days(&takes, week, today),
        total_sec: secs.values().sum(),
        streak_current,
        streak_best,
        buckets,
        exercises: exercise_stats(all, first, today),
        heatmap: (heat_from..=today)
            .map(|d| HeatDay { date: fmt_date(d), sec: secs.get(&d).copied().unwrap_or(0) })
            .collect(),
        recent,
    }
}

/// Totals for an arbitrary local-day range — used by the agent surface.
#[derive(Debug, Clone, Serialize)]
pub struct PeriodSummary {
    pub from: String,
    pub to: String,
    /// Union of all practice (overlaps counted once).
    pub total_sec: i64,
    pub metronome_sec: i64,
    pub recorder_sec: i64,
    pub manual_sec: i64,
    pub takes: i64,
    pub sessions: u32,
    pub days_practiced: u32,
    pub per_day: Vec<HeatDay>,
    pub exercises: Vec<ExerciseStat>,
}

pub fn period_summary(all: &[Session], from: i64, to: i64) -> PeriodSummary {
    let in_range: Vec<&Session> = all
        .iter()
        .filter(|s| {
            let d = local_day(s.started_at, s.tz_offset_sec);
            d >= from && d <= to
        })
        .collect();
    let secs = daily_seconds(all);
    let kind_sec = |k: &str| -> i64 {
        in_range.iter().filter(|s| s.kind == k).map(|s| s.duration_sec.max(0)).sum()
    };
    PeriodSummary {
        from: fmt_date(from),
        to: fmt_date(to),
        total_sec: sum_days(&secs, from, to),
        metronome_sec: kind_sec("metronome"),
        recorder_sec: kind_sec("recorder"),
        manual_sec: kind_sec("manual"),
        takes: in_range.iter().map(|s| s.takes).sum(),
        sessions: in_range.len() as u32,
        days_practiced: secs.range(from..=to).filter(|(_, s)| **s >= STREAK_MIN_SEC).count() as u32,
        per_day: (from..=to)
            .map(|d| HeatDay { date: fmt_date(d), sec: secs.get(&d).copied().unwrap_or(0) })
            .collect(),
        exercises: exercise_stats(all, from, to),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sess(kind: &str, start: i64, dur: i64, offset: i64) -> Session {
        Session {
            id: 0,
            kind: kind.into(),
            started_at: start,
            duration_sec: dur,
            tz_offset_sec: offset,
            exercise: String::new(),
            bpm_start: None,
            bpm_end: None,
            bpm_max: None,
            meter: None,
            takes: if kind == "recorder" { 1 } else { 0 },
            note: None,
        }
    }

    fn ex(name: &str, start: i64, bpm_start: u32, bpm_end: u32) -> Session {
        Session {
            exercise: name.into(),
            bpm_start: Some(bpm_start),
            bpm_end: Some(bpm_end),
            bpm_max: Some(bpm_start.max(bpm_end)),
            ..sess("metronome", start, 600, 0)
        }
    }

    const D: i64 = DAY_SECS;

    #[test]
    fn local_day_respects_offset() {
        // 2026-12-12 23:30 UTC is already the 13th in Kyiv (+2h)…
        let ts = days_from_civil(2026, 12, 12) * D + 23 * 3600 + 1800;
        assert_eq!(fmt_date(local_day(ts, 0)), "2026-12-12");
        assert_eq!(fmt_date(local_day(ts, 7200)), "2026-12-13");
        // …and still the 12th in New York (-5h) even at 03:00 UTC on the 13th.
        let early = days_from_civil(2026, 12, 13) * D + 3 * 3600;
        assert_eq!(fmt_date(local_day(early, -5 * 3600)), "2026-12-12");
    }

    #[test]
    fn split_by_day_cuts_at_local_midnight() {
        // 23:50 → 00:20 local (+2h): 10 min on day one, 20 on day two.
        let offset = 7200;
        let midnight_local = days_from_civil(2026, 3, 1) * D - offset;
        let parts = split_by_day(midnight_local - 600, 1800, offset);
        let d = days_from_civil(2026, 3, 1);
        assert_eq!(parts, vec![(d - 1, 600), (d, 1200)]);
        assert!(split_by_day(100, 0, 0).is_empty());
        // A session that sits inside one day stays one piece.
        assert_eq!(split_by_day(D * 10 + 60, 120, 0), vec![(10, 120)]);
    }

    #[test]
    fn overlapping_kinds_count_once() {
        let day = 20_000 * D;
        let all = vec![
            sess("metronome", day + 1000, 600, 0),
            // Take recorded while the click ran: fully inside.
            sess("recorder", day + 1200, 120, 0),
            // Take overlapping the tail and running past it.
            sess("recorder", day + 1500, 300, 0),
        ];
        assert_eq!(daily_seconds(&all).get(&20_000), Some(&800));
        assert_eq!(daily_takes(&all).get(&20_000), Some(&2));
    }

    #[test]
    fn streak_current_and_best() {
        let mut days = BTreeMap::new();
        for d in [1, 2, 3, 5, 6, 7, 8, 10, 11] {
            days.insert(d, 600);
        }
        days.insert(12, 30); // under a minute: doesn't count
        // Today = 12 (nothing qualifying yet) → yesterday's run of 2 is alive.
        assert_eq!(streaks(&days, 12), (2, 4));
        // Today = 11 (practised) → run of 2.
        assert_eq!(streaks(&days, 11), (2, 4));
        // Today = 13 → yesterday (12) didn't count → broken.
        assert_eq!(streaks(&days, 13), (0, 4));
        assert_eq!(streaks(&BTreeMap::new(), 5), (0, 0));
        // Future-dated days (clock skew) never extend a streak.
        days.insert(14, 600);
        assert_eq!(streaks(&days, 11).1, 4);
    }

    #[test]
    fn streak_across_midnight_counts_both_days() {
        // One session 23:30 → 00:40 local: 30 min yesterday + 40 min today.
        let offset = -4 * 3600;
        let today = days_from_civil(2026, 6, 2);
        let start = today * D - offset - 1800;
        let all = vec![sess("metronome", start, 70 * 60, offset)];
        let days = daily_seconds(&all);
        assert_eq!(days.get(&(today - 1)), Some(&1800));
        assert_eq!(days.get(&today), Some(&2400));
        assert_eq!(streaks(&days, today), (2, 2));
    }

    #[test]
    fn dates_round_trip() {
        for d in [-1000, 0, 1, 19_000, 20_434, 60_000] {
            assert_eq!(parse_date(&fmt_date(d)), Some(d));
        }
        assert_eq!(fmt_date(0), "1970-01-01");
        assert_eq!(parse_date("2024-02-29").map(fmt_date).as_deref(), Some("2024-02-29"));
        assert_eq!(parse_date("2023-02-29"), None);
        assert_eq!(parse_date("2023-13-01"), None);
        assert_eq!(parse_date("nope"), None);
        // 2026-12-14 is a Monday.
        assert_eq!(weekday(days_from_civil(2026, 12, 14)), 0);
        assert_eq!(week_start(days_from_civil(2026, 12, 20)), days_from_civil(2026, 12, 14));
    }

    #[test]
    fn exercise_progression_per_day() {
        let d0 = 20_000;
        let all = vec![
            ex("Scales", d0 * D + 100, 100, 104),
            ex("Scales", d0 * D + 5000, 104, 108), // same day: day max = 108
            ex("Scales", (d0 + 2) * D + 100, 110, 118),
            ex("Chords", (d0 - 40) * D, 80, 80), // outside the range
            sess("recorder", (d0 + 2) * D + 50, 60, 0), // no exercise: skipped
        ];
        let stats = exercise_stats(&all, d0 - 6, d0 + 2);
        assert_eq!(stats.len(), 1);
        let s = &stats[0];
        assert_eq!(s.name, "Scales");
        assert_eq!(s.sessions, 3);
        assert_eq!(s.points.iter().map(|p| p.bpm).collect::<Vec<_>>(), vec![108, 118]);
        assert_eq!(s.delta, Some(10));
        assert_eq!(s.last_bpm, Some(118));
        assert_eq!(s.best_bpm, Some(118));
        // A wider range picks up Chords too; most recent first.
        let wide = exercise_stats(&all, d0 - 60, d0 + 2);
        assert_eq!(wide.iter().map(|s| s.name.as_str()).collect::<Vec<_>>(), vec!["Scales", "Chords"]);
        assert_eq!(wide[1].delta, None);
    }

    #[test]
    fn dashboard_buckets_and_week() {
        // Today = Wednesday 2026-12-16, UTC.
        let today = days_from_civil(2026, 12, 16);
        let now = today * D + 12 * 3600;
        let all = vec![
            sess("metronome", today * D + 3600, 1200, 0),         // today 20 min
            sess("metronome", (today - 2) * D + 3600, 600, 0),    // Monday
            sess("metronome", (today - 3) * D + 3600, 900, 0),    // last Sunday
            sess("recorder", (today - 1) * D + 3600, 90, 0),      // Tuesday take
        ];
        let d = build_dashboard(&all, vec![], now, 0, Range::Days7);
        assert_eq!(d.today, "2026-12-16");
        assert_eq!(d.buckets.len(), 7);
        assert_eq!(d.buckets.last().unwrap().sec, 1200);
        assert_eq!(d.today_sec, 1200);
        assert_eq!(d.week_sec, 1200 + 600 + 90);
        assert_eq!(d.prev_week_sec, 900);
        assert_eq!(d.takes_week, 1);
        assert_eq!((d.streak_current, d.streak_best), (4, 4));
        // Heatmap: 11 whole weeks + Mon..Wed.
        assert_eq!(d.heatmap.len(), 77 + 3);
        assert_eq!(weekday(parse_date(&d.heatmap[0].date).unwrap()), 0);

        let w = build_dashboard(&all, vec![], now, 0, Range::Weeks12);
        assert_eq!(w.buckets.len(), 12);
        assert!(w.buckets.iter().all(|b| b.days == 7));
        assert_eq!(w.buckets[11].sec, 1200 + 600 + 90);
        assert_eq!(w.buckets[10].sec, 900);
        assert_eq!(build_dashboard(&all, vec![], now, 0, Range::Days30).buckets.len(), 30);
    }

    #[test]
    fn period_summary_splits_kinds() {
        let d0 = 20_100;
        let all = vec![
            sess("metronome", d0 * D, 600, 0),
            sess("recorder", d0 * D + 100, 60, 0),
            sess("manual", (d0 + 1) * D, 1200, 0),
            sess("metronome", (d0 + 9) * D, 600, 0), // outside
        ];
        let s = period_summary(&all, d0, d0 + 6);
        assert_eq!(s.total_sec, 1800);
        assert_eq!((s.metronome_sec, s.recorder_sec, s.manual_sec), (600, 60, 1200));
        assert_eq!((s.takes, s.sessions, s.days_practiced), (1, 3, 2));
        assert_eq!(s.per_day.len(), 7);
    }
}
