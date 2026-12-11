//! Bar model — pure mirror of `src/modules/metronome/rhythm.ts`.
//!
//! A bar is `numerator / denominator` split into `grouping` (sizes in
//! denominator notes; all 1s for x/2 and x/4, e.g. 2+2+3 for 7/8). Each group
//! is one beat card `{ level, figure }`; a figure is a stable library id
//! (`eighths`, `triplet-rest-2`, …) or a custom hit pattern (`x-xx`). BPM
//! counts the denominator note, or the dotted group (`BpmUnit::Group`) in
//! meters grouped all in 3s (6/8 ♩. = 120 ⇄ ♪ = 360).
//! Keep the figure library and grouping rules in sync with the TS side.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase", from = "String")]
pub enum BeatLevel {
    Accent,
    #[default]
    Normal,
    Mute,
}

impl From<String> for BeatLevel {
    /// Unknown levels degrade to `normal` instead of failing the whole file.
    fn from(s: String) -> Self {
        match s.as_str() {
            "accent" => Self::Accent,
            "mute" => Self::Mute,
            _ => Self::Normal,
        }
    }
}

impl BeatLevel {
    /// `levels=` / `accents=` alphabet: accent `1 x > a`, normal `0 . - n o`,
    /// mute `m _`. `Ok(None)` = keep (`*`).
    pub fn parse_char(c: char) -> Result<Option<Self>, char> {
        match c.to_ascii_lowercase() {
            '1' | 'x' | '>' | 'a' => Ok(Some(Self::Accent)),
            '0' | '.' | '-' | 'n' | 'o' => Ok(Some(Self::Normal)),
            'm' | '_' => Ok(Some(Self::Mute)),
            '*' | '?' => Ok(None),
            other => Err(other),
        }
    }
    pub fn as_char(self) -> char {
        match self {
            Self::Accent => 'x',
            Self::Normal => '.',
            Self::Mute => 'm',
        }
    }
}

fn default_figure_string() -> String {
    "quarter".into()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Beat {
    #[serde(default)]
    pub level: BeatLevel,
    #[serde(default = "default_figure_string")]
    pub figure: String,
}

impl Beat {
    pub fn new(level: BeatLevel, figure: &str) -> Self {
        Self {
            level,
            figure: figure.to_string(),
        }
    }
}

/// Built-in figure library: (stable id, hit pattern).
pub const FIGURES: &[(&str, &str)] = &[
    ("quarter", "x"),
    ("eighths", "xx"),
    ("offbeat-eighth", "-x"),
    ("rest", "-"),
    ("triplet", "xxx"),
    ("triplet-rest-1", "-xx"),
    ("triplet-rest-2", "x-x"),
    ("triplet-rest-3", "xx-"),
    ("sixteenths", "xxxx"),
    ("sixteenth-offbeats", "-x-x"),
    ("two-sixteenths-eighth", "xxx-"),
    ("eighth-two-sixteenths", "x-xx"),
    ("dotted-eighth-sixteenth", "x--x"),
    ("sixteenth-dotted-eighth", "xx--"),
    ("sixteenth-eighth-sixteenth", "xx-x"),
    ("sextuplet", "xxxxxx"),
];

/// `sub=1..4` → the "apply to all" figure.
pub const SUBDIVISION_FIGURES: [&str; 4] = ["quarter", "eighths", "triplet", "sixteenths"];

const PATTERN_LENGTHS: [usize; 5] = [1, 2, 3, 4, 6];

/// Canonical figure string (library id, or an `x`/`-` pattern of 1/2/3/4/6
/// steps; patterns equal to a library figure collapse to its id), or None.
pub fn parse_figure(raw: &str) -> Option<String> {
    let s = raw.trim().to_ascii_lowercase();
    if FIGURES.iter().any(|(id, _)| *id == s) {
        return Some(s);
    }
    if !PATTERN_LENGTHS.contains(&s.chars().count()) {
        return None;
    }
    let mut pattern = String::with_capacity(6);
    for c in s.chars() {
        match c {
            'x' | '1' => pattern.push('x'),
            '-' | '.' | '0' | '_' => pattern.push('-'),
            _ => return None,
        }
    }
    Some(
        FIGURES
            .iter()
            .find(|(_, p)| *p == pattern)
            .map(|(id, _)| id.to_string())
            .unwrap_or(pattern),
    )
}

pub fn normalize_figure(raw: &str) -> String {
    parse_figure(raw).unwrap_or_else(default_figure_string)
}

fn figure_from_hits(steps: usize) -> String {
    parse_figure(&"x".repeat(steps)).unwrap_or_else(default_figure_string)
}

/// Default figure for a card spanning `size` denominator notes.
pub fn default_figure(size: u8) -> &'static str {
    match size {
        2 => "eighths",
        3 => "triplet",
        4 => "sixteenths",
        _ => "quarter",
    }
}

pub fn is_grouped(denominator: u8) -> bool {
    matches!(denominator, 8 | 16)
}

pub fn is_valid_denominator(d: u8) -> bool {
    matches!(d, 2 | 4 | 8 | 16)
}

pub const GROUP_MAX: u8 = 4;

pub fn default_grouping(numerator: u8, denominator: u8) -> Vec<u8> {
    let n = numerator.max(1);
    if !is_grouped(denominator) {
        return vec![1; n as usize];
    }
    if n <= 3 {
        return vec![n];
    }
    if n == 7 {
        return vec![2, 2, 3];
    }
    let threes = (n / 3) as usize;
    match n % 3 {
        0 => vec![3; threes],
        2 => {
            let mut v = vec![3; threes];
            v.push(2);
            v
        }
        _ => {
            let mut v = vec![3; threes - 1];
            v.extend([2, 2]);
            v
        }
    }
}

pub fn is_valid_grouping(grouping: &[u8], numerator: u8) -> bool {
    !grouping.is_empty()
        && grouping.iter().all(|g| (1..=GROUP_MAX).contains(g))
        && grouping.iter().map(|&g| g as u32).sum::<u32>() == numerator as u32
}

/// `2+2+3` / `2,2,3` / `223` → [2,2,3].
pub fn parse_grouping(raw: &str) -> Option<Vec<u8>> {
    let s = raw.trim();
    let parts: Vec<u8> = if s.contains(['+', ',', ' ']) {
        s.split(['+', ',', ' '])
            .filter(|p| !p.is_empty())
            .map(|p| p.parse::<u8>().ok())
            .collect::<Option<_>>()?
    } else {
        s.chars()
            .map(|c| c.to_digit(10).map(|d| d as u8))
            .collect::<Option<_>>()?
    };
    (!parts.is_empty() && parts.iter().all(|g| (1..=GROUP_MAX).contains(g))).then_some(parts)
}

pub fn format_grouping(g: &[u8]) -> String {
    g.iter().map(|v| v.to_string()).collect::<Vec<_>>().join("+")
}

/// Re-fit beats onto `next`. Kept cards keep level/figure, except one still
/// on the default figure of its old size, which follows the new size. New
/// cards copy a figure every old card shared (same size), else the default.
pub fn reshape_beats(beats: &[Beat], prev_grouping: &[u8], next: &[u8]) -> Vec<Beat> {
    let shared = beats
        .first()
        .filter(|f| beats.iter().all(|b| b.figure == f.figure))
        .map(|b| b.figure.clone());
    next.iter()
        .enumerate()
        .map(|(i, &size)| match beats.get(i) {
            Some(prev) => {
                let old = prev_grouping.get(i).copied().unwrap_or(size);
                let figure = if old != size && prev.figure == default_figure(old) {
                    default_figure(size).to_string()
                } else {
                    prev.figure.clone()
                };
                Beat {
                    level: prev.level,
                    figure,
                }
            }
            None => {
                let same_sizes =
                    !prev_grouping.is_empty() && prev_grouping.iter().all(|&g| g == size);
                let level = if i == 0 { BeatLevel::Accent } else { BeatLevel::Normal };
                let figure = match (&shared, same_sizes) {
                    (Some(f), true) => f.clone(),
                    _ => default_figure(size).to_string(),
                };
                Beat { level, figure }
            }
        })
        .collect()
}

/// Legacy (pre-figure) bar: `subdivision` 1..4 + per-counted-beat accents.
/// Grouped meters fold accents onto group starts and scale the subdivision
/// across the group when a step count exists (6/8 sub=2 → sextuplets).
pub fn migrate_legacy(grouping: &[u8], subdivision: Option<u8>, accents: Option<&[bool]>) -> Vec<Beat> {
    let sub = subdivision.unwrap_or(1).clamp(1, 4) as usize;
    let accents = accents.unwrap_or(&[]);
    let mut start = 0usize;
    grouping
        .iter()
        .enumerate()
        .map(|(i, &size)| {
            let steps = size as usize * sub;
            let figure = if PATTERN_LENGTHS.contains(&steps) {
                figure_from_hits(steps)
            } else {
                default_figure(size).to_string()
            };
            let accent = if accents.is_empty() {
                i == 0
            } else {
                accents.get(start).copied().unwrap_or(false)
            };
            start += size as usize;
            Beat {
                level: if accent { BeatLevel::Accent } else { BeatLevel::Normal },
                figure,
            }
        })
        .collect()
}

/// A fully valid bar.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Bar {
    pub numerator: u8,
    pub denominator: u8,
    pub grouping: Vec<u8>,
    pub beats: Vec<Beat>,
}

/// Coerce stored bar fields (current or legacy shape) into a valid bar.
pub fn normalize_bar(
    numerator: u8,
    denominator: u8,
    grouping: &[u8],
    beats: &[Beat],
    legacy_sub: Option<u8>,
    legacy_accents: Option<&[bool]>,
) -> Bar {
    let numerator = numerator.clamp(1, 16);
    let denominator = if is_valid_denominator(denominator) { denominator } else { 4 };
    let grouping = if is_grouped(denominator) && is_valid_grouping(grouping, numerator) {
        grouping.to_vec()
    } else {
        default_grouping(numerator, denominator)
    };
    let beats = if beats.is_empty() {
        migrate_legacy(&grouping, legacy_sub, legacy_accents)
    } else {
        let parsed: Vec<Beat> = beats
            .iter()
            .map(|b| Beat {
                level: b.level,
                figure: normalize_figure(&b.figure),
            })
            .collect();
        if parsed.len() == grouping.len() {
            parsed
        } else {
            reshape_beats(&parsed, &grouping, &grouping)
        }
    };
    Bar {
        numerator,
        denominator,
        grouping,
        beats,
    }
}

impl Bar {
    /// Change meter and/or grouping: a new meter resets the grouping to its
    /// default (unless given); switching simple ↔ grouped restarts cards from
    /// their size's default figure; beats are re-fitted.
    pub fn with_meter(&self, numerator: u8, denominator: u8, grouping: Option<&[u8]>) -> Result<Bar, String> {
        let meter_changed = numerator != self.numerator || denominator != self.denominator;
        let next_grouping = match grouping {
            Some(g) => {
                if !is_grouped(denominator) {
                    return Err(format!(
                        "групування лише для розмірів x/8 та x/16 (зараз {numerator}/{denominator})"
                    ));
                }
                if !is_valid_grouping(g, numerator) {
                    return Err(format!(
                        "групування {} не дає {numerator} (частини 1–{GROUP_MAX})",
                        format_grouping(g)
                    ));
                }
                g.to_vec()
            }
            None if meter_changed => default_grouping(numerator, denominator),
            None => self.grouping.clone(),
        };
        let source: Vec<Beat> = if is_grouped(denominator) != is_grouped(self.denominator) {
            self.beats
                .iter()
                .enumerate()
                .map(|(i, b)| Beat::new(b.level, default_figure(self.grouping.get(i).copied().unwrap_or(1))))
                .collect()
        } else {
            self.beats.clone()
        };
        Ok(Bar {
            numerator,
            denominator,
            beats: reshape_beats(&source, &self.grouping, &next_grouping),
            grouping: next_grouping,
        })
    }
}

// ---------------------------------------------------------------- timing

/// What BPM counts: the written denominator note, or (all-3 groupings only)
/// the dotted group note.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase", from = "String")]
pub enum BpmUnit {
    /// Phase-1 files predate the unit and counted the denominator note, so
    /// an unknown value falls back to it (audible tempo stays identical).
    Denominator,
    #[default]
    Group,
}

impl From<String> for BpmUnit {
    fn from(s: String) -> Self {
        match s.as_str() {
            "group" => Self::Group,
            _ => Self::Denominator,
        }
    }
}

/// The meter facts BPM depends on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UnitBar<'a> {
    pub denominator: u8,
    pub grouping: &'a [u8],
    pub unit: BpmUnit,
}

pub const BPM_FLOOR: u32 = 40;

/// True when this meter can count dotted groups (6/8, 9/8, 12/8, 6/16 …).
pub fn can_count_groups(denominator: u8, grouping: &[u8]) -> bool {
    is_grouped(denominator) && !grouping.is_empty() && grouping.iter().all(|&g| g == 3)
}

/// Denominator notes per counted BPM beat: 3 when counting dotted groups.
pub fn notes_per_beat(bar: UnitBar) -> u32 {
    if can_count_groups(bar.denominator, bar.grouping) && bar.unit == BpmUnit::Group {
        3
    } else {
        1
    }
}

/// Allowed BPM for a meter + unit: 40–240 for counted beats, raised to
/// 40–480 (x/8) and 40–960 (x/16) when BPM counts the short note.
pub fn bpm_range(bar: UnitBar) -> (u32, u32) {
    if notes_per_beat(bar) > 1 || !is_grouped(bar.denominator) {
        return (BPM_FLOOR, 240);
    }
    (BPM_FLOOR, if bar.denominator == 16 { 960 } else { 480 })
}

pub fn clamp_bpm_for(bar: UnitBar, bpm: f64) -> u32 {
    let (min, max) = bpm_range(bar);
    if !bpm.is_finite() {
        return min;
    }
    (bpm.round().max(min as f64).min(max as f64)) as u32
}

/// BPM after a meter / unit change. Within one denominator a unit switch
/// keeps the audible note rate (6/8 ♩. = 120 ⇄ ♪ = 360, 7/8 ♪ = 360 → 6/8
/// ♩. = 120); across denominators the number is kept. Always clamped to the
/// new meter's range.
pub fn retempo(prev: UnitBar, next: UnitBar, next_bpm: u32) -> u32 {
    let mut bpm = next_bpm as f64;
    if prev.denominator == next.denominator {
        let a = notes_per_beat(prev);
        let b = notes_per_beat(next);
        if a != b {
            bpm = bpm * a as f64 / b as f64;
        }
    }
    clamp_bpm_for(next, bpm)
}

/// The note BPM counts, as a glyph: `♩.` / `♪.` when counting dotted groups.
pub fn tempo_unit_glyph(bar: UnitBar) -> &'static str {
    if notes_per_beat(bar) == 3 {
        return if bar.denominator == 16 { "♪." } else { "♩." };
    }
    match bar.denominator {
        2 => "𝅗𝅥",
        8 => "♪",
        16 => "𝅘𝅥𝅯",
        _ => "♩",
    }
}

/// Shared figure when every card uses the same one.
pub fn common_figure(beats: &[Beat]) -> Option<&str> {
    let first = beats.first()?;
    beats
        .iter()
        .all(|b| b.figure == first.figure)
        .then_some(first.figure.as_str())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn b(level: BeatLevel, figure: &str) -> Beat {
        Beat::new(level, figure)
    }

    #[test]
    fn figures_parse_and_canonicalise() {
        assert_eq!(parse_figure("Eighths").as_deref(), Some("eighths"));
        assert_eq!(parse_figure("x-x").as_deref(), Some("triplet-rest-2"));
        assert_eq!(parse_figure("1.11").as_deref(), Some("eighth-two-sixteenths"));
        assert_eq!(parse_figure("x-x--x").as_deref(), Some("x-x--x"));
        assert_eq!(parse_figure("xxxxx"), None);
        assert_eq!(parse_figure("swing"), None);
        assert_eq!(normalize_figure("nope"), "quarter");
        let ids: std::collections::HashSet<_> = FIGURES.iter().map(|f| f.0).collect();
        let pats: std::collections::HashSet<_> = FIGURES.iter().map(|f| f.1).collect();
        assert_eq!(ids.len(), FIGURES.len());
        assert_eq!(pats.len(), FIGURES.len());
    }

    #[test]
    fn default_groupings_match_the_ts_side() {
        assert_eq!(default_grouping(6, 8), vec![3, 3]);
        assert_eq!(default_grouping(7, 8), vec![2, 2, 3]);
        assert_eq!(default_grouping(5, 8), vec![3, 2]);
        assert_eq!(default_grouping(12, 8), vec![3, 3, 3, 3]);
        assert_eq!(default_grouping(16, 16), vec![3, 3, 3, 3, 2, 2]);
        assert_eq!(default_grouping(3, 8), vec![3]);
        assert_eq!(default_grouping(4, 4), vec![1, 1, 1, 1]);
    }

    #[test]
    fn grouping_parse_and_validate() {
        assert_eq!(parse_grouping("2+2+3"), Some(vec![2, 2, 3]));
        assert_eq!(parse_grouping("3,2"), Some(vec![3, 2]));
        assert_eq!(parse_grouping("223"), Some(vec![2, 2, 3]));
        assert_eq!(parse_grouping("9"), None);
        assert_eq!(parse_grouping("2+x"), None);
        assert!(is_valid_grouping(&[2, 2, 3], 7));
        assert!(!is_valid_grouping(&[3, 3], 7));
        assert!(!is_valid_grouping(&[5, 2], 7));
    }

    #[test]
    fn legacy_bars_migrate() {
        let bar = normalize_bar(3, 4, &[], &[], Some(2), Some(&[true, false, true]));
        assert_eq!(
            bar.beats,
            vec![
                b(BeatLevel::Accent, "eighths"),
                b(BeatLevel::Normal, "eighths"),
                b(BeatLevel::Accent, "eighths")
            ]
        );
        let six = normalize_bar(6, 8, &[], &[], Some(2), Some(&[true, false, false, true, false, false]));
        assert_eq!(six.grouping, vec![3, 3]);
        assert_eq!(six.beats, vec![b(BeatLevel::Accent, "sextuplet"); 2]);
        let odd = normalize_bar(6, 8, &[], &[], Some(3), None);
        assert_eq!(odd.beats[0], b(BeatLevel::Accent, "triplet"), "9 steps → group default");
    }

    #[test]
    fn meter_changes_refit_cards() {
        let four = normalize_bar(4, 4, &[], &[], Some(2), None);
        let five = four.with_meter(5, 4, None).unwrap();
        assert_eq!(five.beats[4], b(BeatLevel::Normal, "eighths"));
        let seven = four.with_meter(7, 8, None).unwrap();
        assert_eq!(seven.grouping, vec![2, 2, 3]);
        let figs: Vec<_> = seven.beats.iter().map(|b| b.figure.as_str()).collect();
        assert_eq!(figs, ["eighths", "eighths", "triplet"]);
        let mut custom = seven.clone();
        custom.beats[1].figure = "x-".into();
        let regrouped = custom.with_meter(7, 8, Some(&[3, 2, 2])).unwrap();
        let figs: Vec<_> = regrouped.beats.iter().map(|b| b.figure.as_str()).collect();
        assert_eq!(figs, ["triplet", "x-", "eighths"]);
        assert!(four.with_meter(4, 4, Some(&[2, 2])).is_err());
        assert!(seven.with_meter(7, 8, Some(&[3, 3])).is_err());
    }

    fn ub(denominator: u8, grouping: &[u8], unit: BpmUnit) -> UnitBar<'_> {
        UnitBar {
            denominator,
            grouping,
            unit,
        }
    }

    #[test]
    fn bpm_ranges_follow_meter_and_unit() {
        use BpmUnit::*;
        assert!(can_count_groups(8, &[3, 3]));
        assert!(!can_count_groups(8, &[2, 2, 3]));
        assert!(!can_count_groups(4, &[1, 1, 1]));
        assert_eq!(bpm_range(ub(4, &[1; 4], Group)), (40, 240));
        assert_eq!(bpm_range(ub(8, &[2, 2, 3], Group)), (40, 480), "7/8 counts the eighth");
        assert_eq!(bpm_range(ub(8, &[3, 3], Group)), (40, 240), "6/8 counts ♩.");
        assert_eq!(bpm_range(ub(8, &[3, 3], Denominator)), (40, 480));
        assert_eq!(bpm_range(ub(16, &[3, 2, 2], Group)), (40, 960), "7/16 counts the 16th");
        assert_eq!(clamp_bpm_for(ub(8, &[2, 2, 3], Group), 480.0), 480);
        assert_eq!(clamp_bpm_for(ub(8, &[3, 3], Group), 360.0), 240);
        assert_eq!(clamp_bpm_for(ub(16, &[3, 2, 2], Denominator), 960.0), 960);
        assert_eq!(clamp_bpm_for(ub(4, &[1], Group), 10.4), 40);
    }

    #[test]
    fn retempo_keeps_the_audible_rate_on_unit_switch() {
        use BpmUnit::*;
        let six = [3u8, 3];
        assert_eq!(retempo(ub(8, &six, Group), ub(8, &six, Denominator), 120), 360);
        assert_eq!(retempo(ub(8, &six, Denominator), ub(8, &six, Group), 360), 120);
        // 7/8 ♪ = 360 → 6/8 counting groups → ♩. = 120.
        assert_eq!(retempo(ub(8, &[2, 2, 3], Group), ub(8, &six, Group), 360), 120);
        // Across denominators the number is kept (and clamped).
        assert_eq!(retempo(ub(4, &[1; 4], Group), ub(8, &six, Group), 100), 100);
        assert_eq!(retempo(ub(8, &[2, 2, 3], Group), ub(4, &[1; 4], Group), 400), 240);
        assert_eq!(tempo_unit_glyph(ub(8, &six, Group)), "♩.");
        assert_eq!(tempo_unit_glyph(ub(16, &six, Group)), "♪.");
        assert_eq!(tempo_unit_glyph(ub(8, &six, Denominator)), "♪");
        assert_eq!(tempo_unit_glyph(ub(4, &[1], Group)), "♩");
    }

    #[test]
    fn bpm_unit_serde_degrades_to_denominator() {
        assert_eq!(serde_json::from_str::<BpmUnit>(r#""group""#).unwrap(), BpmUnit::Group);
        assert_eq!(serde_json::from_str::<BpmUnit>(r#""what""#).unwrap(), BpmUnit::Denominator);
        assert_eq!(serde_json::to_string(&BpmUnit::Denominator).unwrap(), r#""denominator""#);
    }

    #[test]
    fn unknown_level_and_figure_degrade() {
        let beat: Beat = serde_json::from_str(r#"{"level":"loud","figure":"zzz"}"#).unwrap();
        assert_eq!(beat.level, BeatLevel::Normal);
        let bar = normalize_bar(1, 4, &[], &[beat], None, None);
        assert_eq!(bar.beats, vec![b(BeatLevel::Normal, "quarter")]);
        let missing: Beat = serde_json::from_str("{}").unwrap();
        assert_eq!(missing, b(BeatLevel::Normal, "quarter"));
    }
}
