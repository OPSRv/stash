//! Turns the metronome's transport broadcasts (`metronome:status`) into
//! practice sessions. Pure state machine — the caller feeds it events with
//! a clock and performs the returned writes, so it's fully unit-testable.
//!
//! Rules:
//! - Runs shorter than [`MIN_RUN_SEC`] of active time are never written.
//! - A run resumed within [`MERGE_GAP_SEC`] on the same exercise continues
//!   the same session (pause → play, and the BPM re-broadcast the shell
//!   does as stop + start, both land here).
//! - BPM start / end / max are tracked across the whole run, so a speed
//!   trainer climbing the tempo shows up as growth.

use serde_json::Value;

pub const MIN_RUN_SEC: i64 = 10;
pub const MERGE_GAP_SEC: i64 = 60;

#[derive(Debug, Clone, PartialEq)]
pub struct Run {
    /// Row id once written.
    pub session_id: Option<i64>,
    pub exercise: String,
    pub meter: String,
    pub started_at: i64,
    /// Active seconds of finished segments.
    pub active_sec: i64,
    /// Start of the segment now playing.
    pub playing_since: Option<i64>,
    pub last_stop: i64,
    pub bpm_start: u32,
    pub bpm_end: u32,
    pub bpm_max: u32,
}

impl Run {
    pub fn duration_at(&self, now: i64) -> i64 {
        self.active_sec + self.playing_since.map_or(0, |s| (now - s).max(0))
    }
}

/// A write the caller must perform. `Insert` → store the returned id with
/// [`Tracker::set_session_id`].
#[derive(Debug, Clone, PartialEq)]
pub enum Persist {
    Insert { run: Run, duration_sec: i64 },
    Update { id: i64, duration_sec: i64, bpm_end: u32, bpm_max: u32 },
}

#[derive(Debug, Default)]
pub struct Tracker {
    run: Option<Run>,
}

impl Tracker {
    pub fn is_playing(&self) -> bool {
        self.run.as_ref().is_some_and(|r| r.playing_since.is_some())
    }

    /// Exercise a resumed run would continue (playing, or paused less than
    /// [`MERGE_GAP_SEC`] ago). Used as the tie-break hint when resolving
    /// the exercise and to tag recorder takes.
    pub fn live_exercise(&self, now: i64) -> Option<&str> {
        self.run
            .as_ref()
            .filter(|r| r.playing_since.is_some() || now - r.last_stop < MERGE_GAP_SEC)
            .map(|r| r.exercise.as_str())
    }

    pub fn set_session_id(&mut self, id: i64) {
        if let Some(r) = self.run.as_mut() {
            r.session_id = Some(id);
        }
    }

    fn bpm(&mut self, bpm: u32) {
        if let Some(r) = self.run.as_mut() {
            r.bpm_end = bpm;
            r.bpm_max = r.bpm_max.max(bpm);
        }
    }

    /// The metronome started (or re-broadcast while already playing).
    pub fn on_play(&mut self, now: i64, bpm: u32, exercise: String, meter: String) {
        if self.is_playing() {
            self.bpm(bpm);
            return;
        }
        let resumable = self
            .run
            .as_ref()
            .is_some_and(|r| r.exercise == exercise && now - r.last_stop < MERGE_GAP_SEC);
        if resumable {
            let r = self.run.as_mut().expect("checked");
            r.playing_since = Some(now);
            r.meter = meter;
            self.bpm(bpm);
            return;
        }
        // Anything older was already written on its stop (or was noise).
        self.run = Some(Run {
            session_id: None,
            exercise,
            meter,
            started_at: now,
            active_sec: 0,
            playing_since: Some(now),
            last_stop: now,
            bpm_start: bpm,
            bpm_end: bpm,
            bpm_max: bpm,
        });
    }

    /// The metronome stopped. Returns the write for a run long enough to
    /// keep.
    pub fn on_stop(&mut self, now: i64) -> Option<Persist> {
        let r = self.run.as_mut()?;
        let since = r.playing_since.take()?;
        r.active_sec += (now - since).max(0);
        r.last_stop = now;
        self.persist(now)
    }

    /// Periodic save while playing, so quitting mid-run loses at most one
    /// checkpoint interval.
    pub fn checkpoint(&mut self, now: i64) -> Option<Persist> {
        if !self.is_playing() {
            return None;
        }
        self.persist(now)
    }

    fn persist(&self, now: i64) -> Option<Persist> {
        let r = self.run.as_ref()?;
        let duration_sec = r.duration_at(now);
        if duration_sec < MIN_RUN_SEC {
            return None;
        }
        Some(match r.session_id {
            Some(id) => Persist::Update { id, duration_sec, bpm_end: r.bpm_end, bpm_max: r.bpm_max },
            None => Persist::Insert { run: r.clone(), duration_sec },
        })
    }
}

// -------------------- exercise resolution --------------------

/// Fields that define "the bar" — a preset is the active exercise when the
/// live metronome state still has its bar. BPM is deliberately excluded
/// (the speed trainer moves it), and so are volumes / timer.
const BAR_KEYS: [&str; 5] = ["numerator", "denominator", "grouping", "beats", "bpm_unit"];

fn bar_eq(a: &Value, b: &Value) -> bool {
    BAR_KEYS.iter().all(|k| a.get(k) == b.get(k))
}

/// `4/4`, or `7/8 (2+2+3)` when the grouping says more than the meter.
pub fn meter_label(state: &Value) -> String {
    let n = state.get("numerator").and_then(Value::as_u64).unwrap_or(4);
    let d = state.get("denominator").and_then(Value::as_u64).unwrap_or(4);
    let grouping: Vec<u64> = state
        .get("grouping")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_u64).collect())
        .unwrap_or_default();
    if grouping.len() > 1 && grouping.iter().any(|g| *g != 1) {
        let g = grouping.iter().map(u64::to_string).collect::<Vec<_>>().join("+");
        format!("{n}/{d} ({g})")
    } else {
        format!("{n}/{d}")
    }
}

/// `(exercise, meter)` for the persisted metronome state (`metronome.json`
/// as JSON). The exercise is the saved preset whose bar matches the live
/// one — ties broken by `prefer` (the run being resumed), then the same
/// sound, then the closest BPM — else `Free practice · <meter>`.
pub fn resolve_exercise(state: &Value, prefer: Option<&str>) -> (String, String) {
    let meter = meter_label(state);
    let presets = state.get("presets").and_then(Value::as_array).cloned().unwrap_or_default();
    let candidates: Vec<&Value> = presets
        .iter()
        .filter(|p| bar_eq(p, state))
        .filter(|p| p.get("name").and_then(Value::as_str).is_some_and(|n| !n.trim().is_empty()))
        .collect();
    let name = |p: &Value| p.get("name").and_then(Value::as_str).unwrap_or("").trim().to_string();
    if let Some(pref) = prefer {
        if candidates.iter().any(|p| name(p) == pref) {
            return (pref.to_string(), meter);
        }
    }
    let bpm = state.get("bpm").and_then(Value::as_i64).unwrap_or(0);
    let best = candidates.into_iter().min_by_key(|p| {
        let same_sound = p.get("sound") == state.get("sound");
        let dist = (p.get("bpm").and_then(Value::as_i64).unwrap_or(0) - bpm).abs();
        (!same_sound, dist)
    });
    match best {
        Some(p) => (name(p), meter),
        None => (format!("Free practice · {meter}"), meter),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn play(t: &mut Tracker, now: i64, bpm: u32, ex: &str) {
        t.on_play(now, bpm, ex.into(), "4/4".into());
    }

    #[test]
    fn short_runs_are_dropped() {
        let mut t = Tracker::default();
        play(&mut t, 100, 120, "A");
        assert_eq!(t.on_stop(105), None);
        assert_eq!(t.checkpoint(106), None);
    }

    #[test]
    fn run_is_inserted_then_merged_within_gap() {
        let mut t = Tracker::default();
        play(&mut t, 0, 100, "A");
        let Some(Persist::Insert { run, duration_sec }) = t.on_stop(30) else { panic!() };
        assert_eq!((duration_sec, run.bpm_start, run.started_at), (30, 100, 0));
        t.set_session_id(7);
        // Paused 20 s, resumed faster: same session, pause excluded.
        play(&mut t, 50, 110, "A");
        assert_eq!(
            t.on_stop(80),
            Some(Persist::Update { id: 7, duration_sec: 60, bpm_end: 110, bpm_max: 110 })
        );
        // A different exercise inside the gap starts a new run.
        play(&mut t, 90, 90, "B");
        assert!(matches!(t.on_stop(120), Some(Persist::Insert { .. })));
    }

    #[test]
    fn gap_over_a_minute_starts_new_session() {
        let mut t = Tracker::default();
        play(&mut t, 0, 100, "A");
        t.on_stop(30);
        t.set_session_id(1);
        play(&mut t, 30 + MERGE_GAP_SEC, 100, "A");
        assert!(matches!(t.on_stop(30 + MERGE_GAP_SEC + 20), Some(Persist::Insert { .. })));
    }

    #[test]
    fn bpm_rebroadcast_tracks_end_and_max() {
        let mut t = Tracker::default();
        play(&mut t, 0, 100, "A");
        // The shell re-broadcasts a BPM change as stop + play.
        t.on_stop(5);
        play(&mut t, 5, 130, "A");
        // A plain re-broadcast while playing only moves the tempo.
        play(&mut t, 8, 120, "A");
        let Some(Persist::Insert { run, duration_sec }) = t.on_stop(40) else { panic!() };
        assert_eq!(duration_sec, 40);
        assert_eq!((run.bpm_start, run.bpm_end, run.bpm_max), (100, 120, 130));
    }

    #[test]
    fn checkpoint_persists_while_playing() {
        let mut t = Tracker::default();
        play(&mut t, 0, 100, "A");
        assert!(matches!(t.checkpoint(60), Some(Persist::Insert { duration_sec: 60, .. })));
        t.set_session_id(3);
        assert!(matches!(t.checkpoint(120), Some(Persist::Update { id: 3, duration_sec: 120, .. })));
        assert_eq!(t.live_exercise(120), Some("A"));
        t.on_stop(130);
        assert_eq!(t.live_exercise(130 + MERGE_GAP_SEC), None);
    }

    fn state(presets: Value) -> Value {
        json!({
            "bpm": 120, "bpm_unit": "group", "numerator": 4, "denominator": 4,
            "grouping": [1, 1, 1, 1], "beats": [{"level": "accent"}, {"level": "normal"}],
            "sound": "click", "presets": presets
        })
    }

    fn preset(name: &str, bpm: i64, sound: &str, numerator: i64) -> Value {
        json!({
            "id": name, "name": name, "bpm": bpm, "bpm_unit": "group", "numerator": numerator,
            "denominator": 4, "grouping": vec![1; numerator as usize],
            "beats": [{"level": "accent"}, {"level": "normal"}], "sound": sound
        })
    }

    #[test]
    fn resolve_matches_preset_by_bar() {
        let s = state(json!([preset("Waltz", 90, "click", 3), preset("Scales", 100, "click", 4)]));
        assert_eq!(resolve_exercise(&s, None), ("Scales".into(), "4/4".into()));
    }

    #[test]
    fn resolve_tie_breaks() {
        let s = state(json!([
            preset("Far", 200, "click", 4),
            preset("Near", 118, "wood", 4),
            preset("Same sound", 150, "click", 4)
        ]));
        assert_eq!(resolve_exercise(&s, None).0, "Same sound");
        assert_eq!(resolve_exercise(&s, Some("Near")).0, "Near");
        // A hint that isn't a candidate is ignored.
        assert_eq!(resolve_exercise(&s, Some("Gone")).0, "Same sound");
    }

    #[test]
    fn resolve_falls_back_to_free_practice() {
        let mut s = state(json!([preset("Waltz", 90, "click", 3)]));
        assert_eq!(resolve_exercise(&s, None), ("Free practice · 4/4".into(), "4/4".into()));
        s["numerator"] = json!(7);
        s["denominator"] = json!(8);
        s["grouping"] = json!([2, 2, 3]);
        assert_eq!(resolve_exercise(&s, None).0, "Free practice · 7/8 (2+2+3)");
        assert_eq!(resolve_exercise(&json!({}), None).0, "Free practice · 4/4");
    }
}
