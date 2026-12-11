use serde::{Deserialize, Serialize};
use std::path::PathBuf;

use super::rhythm::{clamp_bpm_for, normalize_bar, Bar, Beat, BeatLevel, BpmUnit, UnitBar};
use super::session::{PracticeConfig, RampConfig, RhythmTrainerConfig, TimerConfig};

const SOUNDS: [&str; 3] = ["click", "wood", "beep"];

/// A stored state / preset without `bpm_unit` predates it and counted the
/// denominator note — keep that so its audible tempo is unchanged.
fn legacy_unit() -> BpmUnit {
    BpmUnit::Denominator
}

fn full_volume() -> f32 {
    1.0
}

/// A saved bar + tempo + sound (+ optional timer / practice setup; `None` =
/// the preset doesn't touch them). Old presets (`subdivision` +
/// `beat_accents`) still load: the legacy fields are read, folded into
/// `beats` by `normalize`, and never written back.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct Preset {
    pub id: String,
    pub name: String,
    /// In `bpm_unit`.
    pub bpm: u32,
    #[serde(default = "legacy_unit")]
    pub bpm_unit: BpmUnit,
    pub numerator: u8,
    pub denominator: u8,
    #[serde(default)]
    pub grouping: Vec<u8>,
    #[serde(default)]
    pub beats: Vec<Beat>,
    pub sound: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timer: Option<TimerConfig>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub practice: Option<PracticeConfig>,
    #[serde(skip_serializing)]
    pub subdivision: Option<u8>,
    #[serde(skip_serializing)]
    pub beat_accents: Option<Vec<bool>>,
}

impl Default for Preset {
    fn default() -> Self {
        let s = MetronomeState::default();
        Self {
            id: String::new(),
            name: String::new(),
            bpm: s.bpm,
            bpm_unit: s.bpm_unit,
            numerator: s.numerator,
            denominator: s.denominator,
            grouping: Vec::new(),
            beats: Vec::new(),
            sound: s.sound,
            timer: None,
            practice: None,
            subdivision: None,
            beat_accents: None,
        }
    }
}

impl Preset {
    pub fn bar(&self) -> Bar {
        Bar {
            numerator: self.numerator,
            denominator: self.denominator,
            grouping: self.grouping.clone(),
            beats: self.beats.clone(),
        }
    }

    fn normalize(&mut self) {
        if !SOUNDS.contains(&self.sound.as_str()) {
            self.sound = "click".into();
        }
        let bar = normalize_bar(
            self.numerator,
            self.denominator,
            &self.grouping,
            &self.beats,
            self.subdivision.take(),
            self.beat_accents.take().as_deref(),
        );
        self.numerator = bar.numerator;
        self.denominator = bar.denominator;
        self.grouping = bar.grouping;
        self.beats = bar.beats;
        self.bpm = clamp_bpm_for(
            UnitBar {
                denominator: self.denominator,
                grouping: &self.grouping,
                unit: self.bpm_unit,
            },
            self.bpm as f64,
        );
        if let Some(t) = &mut self.timer {
            t.normalize();
        }
        if let Some(p) = &mut self.practice {
            p.normalize();
        }
    }
}

/// Persisted metronome state. Every field has a default so a file written by
/// an older (or newer) app version never resets to defaults just because a
/// field is missing or extra. `beats` (+ `grouping`) is the single source of
/// truth for the bar; legacy `subdivision` / `beat_accents` / `trainer` are
/// read only.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct MetronomeState {
    /// In `bpm_unit` (see `rhythm::BpmUnit`).
    pub bpm: u32,
    #[serde(default = "legacy_unit")]
    pub bpm_unit: BpmUnit,
    pub numerator: u8,
    pub denominator: u8,
    /// Group sizes in denominator notes (all 1s for x/2, x/4).
    #[serde(default)]
    pub grouping: Vec<u8>,
    /// One card per group.
    #[serde(default)]
    pub beats: Vec<Beat>,
    pub sound: String,
    pub click_volume: f32,
    pub accent_volume: f32,
    /// Overall metronome level 0..1 (on top of the click / accent balance).
    /// A file without it plays at full level. Not part of presets.
    #[serde(default = "full_volume")]
    pub master_volume: f32,
    pub timer: TimerConfig,
    pub practice: PracticeConfig,
    pub rhythm: RhythmTrainerConfig,
    pub presets: Vec<Preset>,
    /// Phase-1 tempo trainer (`{enabled, step_bpm, every_bars, target_bpm}`),
    /// a subset of `RampConfig`; migrated into `practice.ramp` on load.
    #[serde(skip_serializing)]
    pub trainer: Option<RampConfig>,
    #[serde(skip_serializing)]
    pub subdivision: Option<u8>,
    #[serde(skip_serializing)]
    pub beat_accents: Option<Vec<bool>>,
}

impl Default for MetronomeState {
    fn default() -> Self {
        Self {
            bpm: 100,
            bpm_unit: BpmUnit::Group,
            numerator: 4,
            denominator: 4,
            grouping: vec![1; 4],
            beats: vec![
                Beat::new(BeatLevel::Accent, "quarter"),
                Beat::new(BeatLevel::Normal, "quarter"),
                Beat::new(BeatLevel::Normal, "quarter"),
                Beat::new(BeatLevel::Normal, "quarter"),
            ],
            sound: "click".into(),
            click_volume: 0.7,
            accent_volume: 0.9,
            master_volume: 1.0,
            timer: TimerConfig::default(),
            practice: PracticeConfig::default(),
            rhythm: RhythmTrainerConfig::default(),
            presets: Vec::new(),
            trainer: None,
            subdivision: None,
            beat_accents: None,
        }
    }
}

impl MetronomeState {
    pub fn load(path: &PathBuf) -> Self {
        std::fs::read_to_string(path)
            .ok()
            .and_then(|s| serde_json::from_str::<MetronomeState>(&s).ok())
            .map(|mut s| {
                s.normalize();
                s
            })
            .unwrap_or_default()
    }

    pub fn save(&self, path: &PathBuf) -> Result<(), String> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let json = serde_json::to_string_pretty(self).map_err(|e| e.to_string())?;
        std::fs::write(path, json).map_err(|e| e.to_string())
    }

    pub fn bar(&self) -> Bar {
        Bar {
            numerator: self.numerator,
            denominator: self.denominator,
            grouping: self.grouping.clone(),
            beats: self.beats.clone(),
        }
    }

    pub fn set_bar(&mut self, bar: Bar) {
        self.numerator = bar.numerator;
        self.denominator = bar.denominator;
        self.grouping = bar.grouping;
        self.beats = bar.beats;
    }

    /// Meter + unit — what the BPM range and its glyph depend on.
    pub fn unit_bar(&self) -> UnitBar<'_> {
        UnitBar {
            denominator: self.denominator,
            grouping: &self.grouping,
            unit: self.bpm_unit,
        }
    }

    /// Clamp values into safe ranges, migrate a legacy bar into `beats` and a
    /// legacy `trainer` into `practice.ramp`, and re-fit `beats` /
    /// `grouping` to the meter. BPM is clamped per meter + unit. Presets
    /// without an id or name are dropped; any other preset is repaired.
    pub fn normalize(&mut self) {
        if !SOUNDS.contains(&self.sound.as_str()) {
            self.sound = "click".into();
        }
        self.click_volume = self.click_volume.clamp(0.0, 1.0);
        self.accent_volume = self.accent_volume.clamp(0.0, 1.0);
        self.master_volume = if self.master_volume.is_finite() {
            self.master_volume.clamp(0.0, 1.0)
        } else {
            1.0
        };
        let bar = normalize_bar(
            self.numerator,
            self.denominator,
            &self.grouping,
            &self.beats,
            self.subdivision.take(),
            self.beat_accents.take().as_deref(),
        );
        self.set_bar(bar);
        self.bpm = clamp_bpm_for(self.unit_bar(), self.bpm as f64);
        // Only phase-1 files carry `trainer`, and they never had `practice`
        // (still at its default here) — never clobber a configured practice.
        if let Some(legacy) = self.trainer.take() {
            if self.practice == PracticeConfig::default() {
                self.practice.ramp = legacy;
            }
        }
        self.timer.normalize();
        self.practice.normalize();
        self.rhythm.normalize();
        self.presets.retain(|p| !p.id.is_empty() && !p.name.is_empty());
        for p in &mut self.presets {
            p.normalize();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::modules::metronome::session::{RampDirection, TimerMode};

    fn tmp_path(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "stash-metronome-{}-{name}.json",
            std::process::id()
        ))
    }

    fn beat(level: BeatLevel, figure: &str) -> Beat {
        Beat::new(level, figure)
    }

    fn preset(id: &str, name: &str) -> Preset {
        Preset {
            id: id.into(),
            name: name.into(),
            bpm: 120,
            numerator: 7,
            denominator: 8,
            grouping: vec![2, 2, 3],
            beats: vec![
                beat(BeatLevel::Accent, "eighths"),
                beat(BeatLevel::Mute, "x-"),
                beat(BeatLevel::Normal, "triplet-rest-2"),
            ],
            sound: "wood".into(),
            ..Default::default()
        }
    }

    #[test]
    fn defaults_are_sane() {
        let s = MetronomeState::default();
        assert_eq!(s.bpm, 100);
        assert_eq!(s.numerator, 4);
        assert_eq!(s.grouping, vec![1, 1, 1, 1]);
        assert_eq!(s.beats[0], beat(BeatLevel::Accent, "quarter"));
        assert_eq!(s.bpm_unit, BpmUnit::Group);
        assert!(!s.practice.ramp.enabled && !s.timer.enabled && !s.rhythm.enabled);
        assert!(s.presets.is_empty());
        let mut n = s.clone();
        n.normalize();
        assert_eq!(n, s, "defaults are already normal");
    }

    #[test]
    fn round_trip_to_disk() {
        let p = tmp_path("rt");
        let mut s = MetronomeState::default();
        s.bpm = 142;
        s.numerator = 7;
        s.denominator = 8;
        s.grouping = vec![3, 2, 2];
        s.beats = vec![
            beat(BeatLevel::Accent, "triplet"),
            beat(BeatLevel::Normal, "x-"),
            beat(BeatLevel::Mute, "eighths"),
        ];
        s.practice.ramp.enabled = true;
        s.practice.ramp.step_bpm = 8;
        s.practice.gap.enabled = true;
        s.timer.enabled = true;
        s.timer.mode = TimerMode::Bars;
        s.rhythm.level = 3;
        s.presets.push(preset("a", "Fast"));
        let mut with_timer = preset("b", "Timed");
        with_timer.timer = Some(TimerConfig::default());
        s.presets.push(with_timer);
        s.save(&p).unwrap();
        let raw = std::fs::read_to_string(&p).unwrap();
        assert!(!raw.contains("beat_accents") && !raw.contains("subdivision"));
        assert!(!raw.contains("\"trainer\""), "legacy trainer is never written");
        let loaded = MetronomeState::load(&p);
        assert_eq!(loaded, s);
        std::fs::remove_file(&p).ok();
    }

    #[test]
    fn missing_file_returns_default() {
        let p = tmp_path("missing");
        std::fs::remove_file(&p).ok();
        let loaded = MetronomeState::load(&p);
        assert_eq!(loaded, MetronomeState::default());
    }

    #[test]
    fn legacy_state_migrates_into_beats() {
        let p = tmp_path("legacy");
        let legacy = r#"{
            "bpm": 120,
            "numerator": 3,
            "denominator": 4,
            "subdivision": 3,
            "sound": "click",
            "click_volume": 0.7,
            "accent_volume": 0.9,
            "track_volume": 0.8,
            "beat_accents": [true, false, true],
            "presets": [{
                "id": "old", "name": "Old waltz", "bpm": 90, "numerator": 6,
                "denominator": 8, "subdivision": 1, "sound": "wood",
                "beat_accents": [true, false, false, false, false, false]
            }]
        }"#;
        std::fs::write(&p, legacy).unwrap();
        let loaded = MetronomeState::load(&p);
        assert_eq!(loaded.bpm, 120);
        assert_eq!(loaded.practice, PracticeConfig::default());
        assert_eq!(loaded.bpm_unit, BpmUnit::Denominator, "phase-1 files counted the note");
        assert_eq!(loaded.presets[0].bpm_unit, BpmUnit::Denominator);
        assert_eq!(loaded.presets[0].bpm, 90, "6/8 ♪ = 90 stays ♪ = 90");
        assert_eq!(
            loaded.beats,
            vec![
                beat(BeatLevel::Accent, "triplet"),
                beat(BeatLevel::Normal, "triplet"),
                beat(BeatLevel::Accent, "triplet"),
            ]
        );
        let old = &loaded.presets[0];
        assert_eq!(old.grouping, vec![3, 3]);
        assert_eq!(
            old.beats,
            vec![beat(BeatLevel::Accent, "triplet"), beat(BeatLevel::Normal, "triplet")]
        );
        // Written back in the new shape only, and stable on reload.
        loaded.save(&p).unwrap();
        assert_eq!(MetronomeState::load(&p), loaded);
        std::fs::remove_file(&p).ok();
    }

    #[test]
    fn partial_file_keeps_what_it_has() {
        let p = tmp_path("partial");
        std::fs::write(&p, r#"{"bpm": 77, "future_field": 1}"#).unwrap();
        let loaded = MetronomeState::load(&p);
        assert_eq!(loaded.bpm, 77, "a missing field must not reset the file");
        assert_eq!(loaded.beats.len(), 4);
        std::fs::remove_file(&p).ok();
    }

    #[test]
    fn normalize_clamps_bpm_and_refits_beats() {
        let mut s = MetronomeState::default();
        s.bpm = 9999;
        s.numerator = 6;
        s.beats.truncate(2);
        s.normalize();
        assert_eq!(s.bpm, 240);
        assert_eq!(s.beats.len(), 6);
        assert_eq!(s.beats[0].level, BeatLevel::Accent);
        assert_eq!(s.beats[2].level, BeatLevel::Normal);
    }

    #[test]
    fn normalize_truncates_when_numerator_shrinks() {
        let mut s = MetronomeState::default();
        s.numerator = 2;
        s.normalize();
        assert_eq!(s.beats.len(), 2);
        assert_eq!(s.grouping, vec![1, 1]);
    }

    #[test]
    fn normalize_resets_invalid_grouping() {
        let mut s = MetronomeState::default();
        s.numerator = 7;
        s.denominator = 8;
        s.grouping = vec![3, 3];
        s.normalize();
        assert_eq!(s.grouping, vec![2, 2, 3]);
        assert_eq!(s.beats.len(), 3);
        s.denominator = 3;
        s.normalize();
        assert_eq!(s.denominator, 4);
        assert_eq!(s.grouping, vec![1; 7]);
    }

    #[test]
    fn normalize_clamps_practice_ranges() {
        let mut s = MetronomeState::default();
        s.practice.ramp.step_bpm = 500;
        s.practice.ramp.every_bars = 0;
        s.practice.ramp.target_bpm = 5;
        s.timer.seconds = 99_999;
        s.normalize();
        assert_eq!(s.practice.ramp.step_bpm, 50);
        assert_eq!(s.practice.ramp.every_bars, 1);
        assert_eq!(s.practice.ramp.target_bpm, 40);
        assert_eq!(s.timer.seconds, 7200);
    }

    #[test]
    fn phase1_file_keeps_bpm_and_counts_the_note() {
        let raw = r#"{
            "bpm": 360, "numerator": 6, "denominator": 8, "grouping": [3, 3],
            "beats": [{"level":"accent","figure":"triplet"},{"level":"normal","figure":"triplet"}],
            "sound": "click", "click_volume": 0.7, "accent_volume": 0.9,
            "trainer": {"enabled": true, "step_bpm": 6, "every_bars": 2, "target_bpm": 200},
            "presets": [{"id":"p","name":"Jig","bpm":300,"numerator":6,"denominator":8,
                         "grouping":[3,3],"sound":"wood"}]
        }"#;
        let mut s: MetronomeState = serde_json::from_str(raw).unwrap();
        s.normalize();
        assert_eq!(s.bpm_unit, BpmUnit::Denominator);
        assert_eq!(s.bpm, 360, "♪ = 360 is in range when counting the eighth");
        let r = &s.practice.ramp;
        assert!(r.enabled);
        assert_eq!((r.step_bpm, r.every_bars, r.target_bpm), (6, 2, 200));
        assert_eq!(r.direction, RampDirection::Up);
        assert!(s.trainer.is_none());
        let p = &s.presets[0];
        assert_eq!((p.bpm, p.bpm_unit), (300, BpmUnit::Denominator));
        assert!(p.timer.is_none() && p.practice.is_none());
        // A current file with its own practice ignores a stray legacy trainer.
        let raw = r#"{"trainer":{"enabled":true},"practice":{"gap":{"enabled":true}}}"#;
        let mut s: MetronomeState = serde_json::from_str(raw).unwrap();
        s.normalize();
        assert!(!s.practice.ramp.enabled && s.practice.gap.enabled);
    }

    #[test]
    fn master_volume_defaults_clamps_and_stays_out_of_presets() {
        let mut s: MetronomeState = serde_json::from_str(r#"{"bpm": 90, "click_volume": 0.5}"#).unwrap();
        s.normalize();
        assert_eq!(s.master_volume, 1.0, "a file without master_volume plays at full level");
        assert_eq!(MetronomeState::default().master_volume, 1.0);
        s.master_volume = 3.0;
        s.normalize();
        assert_eq!(s.master_volume, 1.0);
        s.master_volume = -0.5;
        s.normalize();
        assert_eq!(s.master_volume, 0.0);
        s.master_volume = f32::NAN;
        s.normalize();
        assert_eq!(s.master_volume, 1.0);
        let json = serde_json::to_value(preset("a", "A")).unwrap();
        assert!(json.get("master_volume").is_none(), "presets never carry the master level");
    }

    #[test]
    fn bpm_clamps_per_meter_and_unit() {
        let at = |n: u8, d: u8, g: &[u8], unit: BpmUnit, bpm: u32| {
            let mut s = MetronomeState {
                bpm,
                bpm_unit: unit,
                numerator: n,
                denominator: d,
                grouping: g.to_vec(),
                beats: Vec::new(),
                ..Default::default()
            };
            s.normalize();
            s.bpm
        };
        assert_eq!(at(7, 8, &[2, 2, 3], BpmUnit::Group, 480), 480, "7/8 allows 480");
        assert_eq!(at(7, 8, &[2, 2, 3], BpmUnit::Group, 999), 480);
        assert_eq!(at(6, 8, &[3, 3], BpmUnit::Group, 360), 240, "6/8 counting groups caps at 240");
        assert_eq!(at(6, 8, &[3, 3], BpmUnit::Denominator, 360), 360);
        assert_eq!(at(7, 16, &[2, 2, 3], BpmUnit::Group, 960), 960, "7/16 allows 960");
        assert_eq!(at(4, 4, &[1; 4], BpmUnit::Denominator, 300), 240);
    }

    #[test]
    fn normalize_drops_nameless_presets_and_repairs_the_rest() {
        let mut s = MetronomeState::default();
        let mut short = preset("bad", "Beats len mismatch");
        short.beats.truncate(1);
        short.bpm = 5;
        s.presets = vec![preset("", "No id"), preset("ok", "Valid"), short];
        s.normalize();
        assert_eq!(s.presets.len(), 2);
        assert_eq!(s.presets[0], preset("ok", "Valid"));
        assert_eq!(s.presets[1].beats.len(), 3);
        assert_eq!(s.presets[1].bpm, 40);
        assert!(s.presets[0].timer.is_none() && s.presets[0].practice.is_none());
    }
}
