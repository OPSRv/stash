//! Practice session config — mirror of the config half of
//! `src/modules/metronome/session.ts` (shapes, defaults, clamps, deck
//! levels). The session logic itself (timer, ramp, gap, mute, flash cards)
//! runs in the webview engine; Rust only stores, validates and edits it.

use serde::{Deserialize, Serialize};

use super::rhythm::FIGURES;

/// Lowercase string enum that degrades to its default on an unknown value
/// instead of failing the whole file.
macro_rules! str_enum {
    ($(#[$m:meta])* $name:ident { $($var:ident => $s:literal),+ $(,)? } default $def:ident) => {
        $(#[$m])*
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
        #[serde(rename_all = "lowercase", from = "String")]
        pub enum $name {
            $($var),+
        }

        impl Default for $name {
            fn default() -> Self {
                Self::$def
            }
        }

        impl From<String> for $name {
            fn from(s: String) -> Self {
                Self::parse(&s).unwrap_or_default()
            }
        }

        impl $name {
            pub fn parse(s: &str) -> Option<Self> {
                match s {
                    $($s => Some(Self::$var),)+
                    _ => None,
                }
            }
            #[allow(dead_code)] // not every enum is displayed
            pub fn as_str(self) -> &'static str {
                match self {
                    $(Self::$var => $s,)+
                }
            }
        }
    };
}

str_enum!(TimerMode { Time => "time", Bars => "bars" } default Time);
str_enum!(TimerEnd { Stop => "stop", Chime => "chime" } default Stop);
str_enum!(RampDirection { Up => "up", Down => "down" } default Up);
str_enum!(AtTarget { Keep => "keep", Stop => "stop" } default Keep);
str_enum!(RampUnit { Bars => "bars", Seconds => "seconds" } default Bars);
str_enum!(RhythmClick { Full => "full", Beats => "beats", Downbeat => "downbeat" } default Full);

// ---------------------------------------------------------------- timer

pub const TIMER_SECONDS_MIN: u32 = 10;
pub const TIMER_SECONDS_MAX: u32 = 120 * 60;
pub const TIMER_BARS_MIN: u32 = 1;
pub const TIMER_BARS_MAX: u32 = 999;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct TimerConfig {
    pub enabled: bool,
    pub mode: TimerMode,
    /// Session length in seconds (time mode), 10 s – 120 min.
    pub seconds: u32,
    /// Session length in bars (bars mode), 1–999.
    pub bars: u32,
    pub on_end: TimerEnd,
}

impl Default for TimerConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            mode: TimerMode::Time,
            seconds: 300,
            bars: 32,
            on_end: TimerEnd::Stop,
        }
    }
}

impl TimerConfig {
    pub fn normalize(&mut self) {
        self.seconds = self.seconds.clamp(TIMER_SECONDS_MIN, TIMER_SECONDS_MAX);
        self.bars = self.bars.clamp(TIMER_BARS_MIN, TIMER_BARS_MAX);
    }
}

// ---------------------------------------------------------------- practice

pub const RAMP_STEP_MAX: u32 = 50;
pub const RAMP_BARS_MAX: u32 = 64;
/// Time-based speed-trainer interval: 5 s – 30 min.
pub const RAMP_SECONDS_MIN: u32 = 5;
pub const RAMP_SECONDS_MAX: u32 = 30 * 60;
pub const RAMP_BPM_MIN: u32 = 40;
pub const RAMP_BPM_MAX: u32 = 960;
pub const GAP_BARS_MAX: u32 = 16;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct RampConfig {
    pub enabled: bool,
    pub direction: RampDirection,
    pub step_bpm: u32,
    /// Step interval unit: whole bars, or wall-clock seconds (the step then
    /// lands on the first bar line once the interval has elapsed).
    pub every_unit: RampUnit,
    pub every_bars: u32,
    /// Interval in seconds (`every_unit: seconds`), 5 s – 30 min.
    pub every_seconds: u32,
    pub target_bpm: u32,
    /// BPM to jump to on play; `None` = start from the current tempo.
    pub start_bpm: Option<u32>,
    /// What to do once the target has been held for one more step.
    pub at_target: AtTarget,
}

impl Default for RampConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            direction: RampDirection::Up,
            step_bpm: 4,
            every_unit: RampUnit::Bars,
            every_bars: 4,
            every_seconds: 60,
            target_bpm: 160,
            start_bpm: None,
            at_target: AtTarget::Keep,
        }
    }
}

impl RampConfig {
    pub fn normalize(&mut self) {
        self.step_bpm = self.step_bpm.clamp(1, RAMP_STEP_MAX);
        self.every_bars = self.every_bars.clamp(1, RAMP_BARS_MAX);
        self.every_seconds = self.every_seconds.clamp(RAMP_SECONDS_MIN, RAMP_SECONDS_MAX);
        self.target_bpm = self.target_bpm.clamp(RAMP_BPM_MIN, RAMP_BPM_MAX);
        self.start_bpm = self.start_bpm.map(|b| b.clamp(RAMP_BPM_MIN, RAMP_BPM_MAX));
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct GapConfig {
    pub enabled: bool,
    pub on_bars: u32,
    pub off_bars: u32,
    pub keep_downbeat: bool,
}

impl Default for GapConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            on_bars: 2,
            off_bars: 2,
            keep_downbeat: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct RandomMuteConfig {
    pub enabled: bool,
    pub percent: u32,
    pub allow_downbeat: bool,
}

impl Default for RandomMuteConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            percent: 30,
            allow_downbeat: false,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct PracticeConfig {
    pub ramp: RampConfig,
    pub gap: GapConfig,
    pub random_mute: RandomMuteConfig,
}

impl PracticeConfig {
    pub fn normalize(&mut self) {
        self.ramp.normalize();
        self.gap.on_bars = self.gap.on_bars.clamp(1, GAP_BARS_MAX);
        self.gap.off_bars = self.gap.off_bars.clamp(1, GAP_BARS_MAX);
        self.random_mute.percent = self.random_mute.percent.min(100);
    }

    /// Any practice tool switched on.
    pub fn any_enabled(&self) -> bool {
        self.ramp.enabled || self.gap.enabled || self.random_mute.enabled
    }
}

// ---------------------------------------------------------------- rhythm trainer

pub const RHYTHM_EVERY: [u32; 4] = [1, 2, 4, 8];

/// Cumulative difficulty decks, like the rings of a physical flash-card set.
pub const DECK_LEVELS: [&[&str]; 4] = [
    &["quarter", "eighths", "rest"],
    &["offbeat-eighth", "sixteenths", "two-sixteenths-eighth", "eighth-two-sixteenths"],
    &[
        "dotted-eighth-sixteenth",
        "sixteenth-dotted-eighth",
        "sixteenth-eighth-sixteenth",
        "sixteenth-offbeats",
    ],
    &["triplet", "triplet-rest-1", "triplet-rest-2", "triplet-rest-3", "sextuplet"],
];

/// Figures of deck `level` (1–4, clamped): every ring up to that level.
pub fn deck_for_level(level: u8) -> Vec<String> {
    let n = (level as usize).clamp(1, DECK_LEVELS.len());
    DECK_LEVELS[..n]
        .iter()
        .flat_map(|ring| ring.iter().map(|f| f.to_string()))
        .collect()
}

/// Library figure ids only (flash cards never deal custom patterns).
pub fn is_figure_id(id: &str) -> bool {
    FIGURES.iter().any(|(f, _)| *f == id)
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct RhythmTrainerConfig {
    pub enabled: bool,
    /// Deck difficulty 1–4; 0 = custom `deck`.
    pub level: u8,
    /// Figures in play (used when `level` is 0).
    pub deck: Vec<String>,
    pub every_bars: u32,
    pub click: RhythmClick,
    /// Bar A plays the figures (listen), bar B the pulse only (your turn).
    pub call_response: bool,
}

impl Default for RhythmTrainerConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            level: 1,
            deck: deck_for_level(1),
            every_bars: 2,
            click: RhythmClick::Full,
            call_response: false,
        }
    }
}

impl RhythmTrainerConfig {
    pub fn normalize(&mut self) {
        self.level = self.level.min(DECK_LEVELS.len() as u8);
        let mut deck: Vec<String> = Vec::with_capacity(self.deck.len());
        for f in &self.deck {
            if is_figure_id(f) && !deck.contains(f) {
                deck.push(f.clone());
            }
        }
        self.deck = if deck.is_empty() { deck_for_level(1) } else { deck };
        if !RHYTHM_EVERY.contains(&self.every_bars) {
            self.every_bars = 2;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_match_the_ts_side() {
        let t = TimerConfig::default();
        assert_eq!((t.enabled, t.mode, t.seconds, t.bars, t.on_end), (false, TimerMode::Time, 300, 32, TimerEnd::Stop));
        let p = PracticeConfig::default();
        assert_eq!((p.ramp.step_bpm, p.ramp.every_bars, p.ramp.target_bpm), (4, 4, 160));
        assert_eq!((p.gap.on_bars, p.gap.off_bars), (2, 2));
        assert_eq!(p.random_mute.percent, 30);
        let r = RhythmTrainerConfig::default();
        assert_eq!(r.deck, vec!["quarter", "eighths", "rest"]);
        assert_eq!(r.every_bars, 2);
    }

    #[test]
    fn decks_are_cumulative_and_valid() {
        assert_eq!(deck_for_level(2).len(), 7);
        assert_eq!(deck_for_level(4).len(), 16);
        assert_eq!(deck_for_level(0), deck_for_level(1));
        assert_eq!(deck_for_level(9), deck_for_level(4));
        assert!(deck_for_level(4).iter().all(|f| is_figure_id(f)));
    }

    #[test]
    fn normalize_clamps_like_the_ts_side() {
        let mut t: TimerConfig = serde_json::from_str(r#"{"seconds":1,"bars":5000,"mode":"laps"}"#).unwrap();
        t.normalize();
        assert_eq!((t.seconds, t.bars, t.mode), (10, 999, TimerMode::Time));

        let mut p: PracticeConfig = serde_json::from_str(
            r#"{"ramp":{"step_bpm":0,"every_bars":99,"target_bpm":5000,"start_bpm":1,"direction":"down"},
                "gap":{"on_bars":0,"off_bars":40},"random_mute":{"percent":250}}"#,
        )
        .unwrap();
        p.normalize();
        assert_eq!((p.ramp.step_bpm, p.ramp.every_bars, p.ramp.target_bpm), (1, 64, 960));
        assert_eq!(p.ramp.start_bpm, Some(40));
        assert_eq!(p.ramp.direction, RampDirection::Down);
        assert_eq!((p.ramp.every_unit, p.ramp.every_seconds), (RampUnit::Bars, 60), "missing → defaults");
        assert_eq!((p.gap.on_bars, p.gap.off_bars), (1, 16));
        assert_eq!(p.random_mute.percent, 100);

        let mut r: RhythmTrainerConfig = serde_json::from_str(
            r#"{"level":9,"deck":["triplet","nope","triplet","rest"],"every_bars":3,"click":"loud"}"#,
        )
        .unwrap();
        r.normalize();
        assert_eq!(r.level, 4);
        assert_eq!(r.deck, vec!["triplet", "rest"]);
        assert_eq!(r.every_bars, 2);
        assert_eq!(r.click, RhythmClick::Full);
        let mut empty = RhythmTrainerConfig {
            deck: vec!["x-x".into()],
            ..Default::default()
        };
        empty.normalize();
        assert_eq!(empty.deck, deck_for_level(1), "custom patterns are not deck figures");
    }

    #[test]
    fn ramp_time_interval_clamps_and_parses() {
        let mut r: RampConfig = serde_json::from_str(r#"{"every_unit":"seconds","every_seconds":1}"#).unwrap();
        r.normalize();
        assert_eq!((r.every_unit, r.every_seconds), (RampUnit::Seconds, RAMP_SECONDS_MIN));
        let mut r: RampConfig = serde_json::from_str(r#"{"every_unit":"seconds","every_seconds":99999}"#).unwrap();
        r.normalize();
        assert_eq!(r.every_seconds, RAMP_SECONDS_MAX);
        let r: RampConfig = serde_json::from_str(r#"{"every_unit":"minutes"}"#).unwrap();
        assert_eq!(r.every_unit, RampUnit::Bars, "unknown unit degrades to bars");
    }

    #[test]
    fn legacy_ramp_without_time_fields_loads_as_bars() {
        let mut r: RampConfig = serde_json::from_str(
            r#"{"enabled":true,"direction":"up","step_bpm":5,"every_bars":2,"target_bpm":140,"start_bpm":100,"at_target":"stop"}"#,
        )
        .unwrap();
        r.normalize();
        assert_eq!(r.every_unit, RampUnit::Bars);
        assert_eq!((r.step_bpm, r.every_bars, r.target_bpm, r.start_bpm), (5, 2, 140, Some(100)));
        assert_eq!(r.at_target, AtTarget::Stop);
    }

    #[test]
    fn serialises_with_ts_field_names() {
        let v = serde_json::to_value(PracticeConfig::default()).unwrap();
        assert_eq!(v["ramp"]["at_target"], "keep");
        assert!(v["ramp"]["start_bpm"].is_null());
        assert_eq!(v["ramp"]["every_unit"], "bars");
        assert_eq!(v["ramp"]["every_seconds"], 60);
        assert_eq!(v["random_mute"]["allow_downbeat"], false);
        let v = serde_json::to_value(TimerConfig::default()).unwrap();
        assert_eq!(v["on_end"], "stop");
        assert_eq!(v["mode"], "time");
    }
}
