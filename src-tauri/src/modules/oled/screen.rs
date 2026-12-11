//! Pure screen composition: what Stash is doing → one OLED frame.
//!
//! Priority: Pomodoro → Metronome → Drums → Music → clock/system idle.
//! No I/O here — `sources.rs` gathers the inputs, the driver ships the
//! result. Kept pure so the priority/format rules are unit-tested.

use serde::Serialize;

/// Visible width of the small header line on the 128x32 panel.
pub const TITLE_MAX: usize = 25;
/// The device scrolls long text, but there is no point shipping a novel.
pub const TEXT_MAX: usize = 120;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Screen {
    pub title: String,
    pub text: String,
    /// 0..=1 → thin bar at the bottom. `None` = no bar.
    pub progress: Option<f32>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PomodoroView {
    pub paused: bool,
    /// Block name, or the posture label when the block is unnamed.
    pub label: String,
    pub remaining_ms: i64,
    pub block_ms: i64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct MetronomeView {
    pub bpm: u32,
    pub numerator: u8,
    pub denominator: u8,
    /// BPM counts the dotted group (6/8 ♩. = 120).
    pub dotted: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct DrumsView {
    pub bpm: u32,
    pub preset: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct MusicView {
    pub title: String,
    pub artist: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct ClockView {
    pub hour: u8,
    pub minute: u8,
    /// 0 = Sunday … 6 = Saturday (`tm_wday`).
    pub weekday: u8,
}

#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct SysView {
    pub cpu_percent: Option<u8>,
    pub ram_percent: Option<u8>,
    pub battery_percent: Option<u8>,
    /// `Some(true)` while on AC/charging; battery is only shown when
    /// running on battery.
    pub charging: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct Inputs {
    pub pomodoro: Option<PomodoroView>,
    pub metronome: Option<MetronomeView>,
    pub drums: Option<DrumsView>,
    pub music: Option<MusicView>,
    pub clock: ClockView,
    pub sys: SysView,
}

const WEEKDAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/// Char-safe truncation (titles may carry Cyrillic / emoji).
pub fn clip(s: &str, max: usize) -> String {
    s.chars().take(max).collect()
}

pub fn format_mm_ss(ms: i64) -> String {
    let total = ms.max(0) / 1000;
    format!("{:02}:{:02}", total / 60, total % 60)
}

/// `120 BPM`, or — when BPM counts the dotted group — the counted note in
/// plain-text tempo notation: `Q.=120` (dotted quarter, x/8) / `E.=120`
/// (dotted eighth, x/16). ASCII only: the device font has no note glyphs.
fn metronome_tempo(m: &MetronomeView) -> String {
    if !m.dotted {
        return format!("{} BPM", m.bpm);
    }
    let note = if m.denominator == 16 { 'E' } else { 'Q' };
    format!("{note}.={}", m.bpm)
}

pub fn compose(i: &Inputs) -> Screen {
    if let Some(p) = &i.pomodoro {
        let suffix = if p.paused { " ||" } else { "" };
        let head = format!("POMODORO · {}", p.label.trim());
        // Truncate the name, never the pause marker.
        let title = format!(
            "{}{suffix}",
            clip(head.trim_end(), TITLE_MAX - suffix.chars().count())
        );
        let progress = if p.block_ms > 0 {
            let elapsed = (p.block_ms - p.remaining_ms.max(0)) as f32 / p.block_ms as f32;
            Some(elapsed.clamp(0.0, 1.0))
        } else {
            None
        };
        return Screen {
            title,
            text: format_mm_ss(p.remaining_ms),
            progress,
        };
    }
    if let Some(m) = &i.metronome {
        return Screen {
            title: format!("METRONOME {}/{}", m.numerator, m.denominator),
            text: metronome_tempo(m),
            progress: None,
        };
    }
    if let Some(d) = &i.drums {
        let title = match d.preset.as_deref().map(str::trim) {
            Some(p) if !p.is_empty() => clip(&format!("DRUMS {p}"), TITLE_MAX),
            _ => "DRUMS".into(),
        };
        return Screen {
            title,
            text: format!("{} BPM", d.bpm),
            progress: None,
        };
    }
    if let Some(m) = &i.music {
        let title = m.title.trim();
        let artist = m.artist.trim();
        let text = if artist.is_empty() {
            title.to_string()
        } else {
            format!("{artist} — {title}")
        };
        return Screen {
            title: "NOW PLAYING".into(),
            text: clip(&text, TEXT_MAX),
            progress: None,
        };
    }
    idle_screen(&i.clock, &i.sys)
}

fn idle_screen(c: &ClockView, s: &SysView) -> Screen {
    let day = WEEKDAYS[(c.weekday as usize) % 7];
    let mut title = format!("{:02}:{:02}  {day}", c.hour, c.minute);
    if let (Some(b), Some(false)) = (s.battery_percent, s.charging) {
        title.push_str(&format!("  BAT {b}%"));
    }
    let mut parts = Vec::new();
    if let Some(cpu) = s.cpu_percent {
        parts.push(format!("CPU {cpu}%"));
    }
    if let Some(ram) = s.ram_percent {
        parts.push(format!("RAM {ram}%"));
    }
    let text = if parts.is_empty() {
        "Stash".to_string()
    } else {
        parts.join(" ")
    };
    Screen {
        title: clip(&title, TITLE_MAX),
        text,
        progress: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pomo(paused: bool, label: &str, remaining_ms: i64, block_ms: i64) -> PomodoroView {
        PomodoroView {
            paused,
            label: label.into(),
            remaining_ms,
            block_ms,
        }
    }

    fn everything() -> Inputs {
        Inputs {
            pomodoro: Some(pomo(false, "Deep work", 15 * 60_000, 25 * 60_000)),
            metronome: Some(MetronomeView {
                bpm: 120,
                numerator: 6,
                denominator: 8,
                dotted: false,
            }),
            drums: Some(DrumsView {
                bpm: 98,
                preset: Some("Funk".into()),
            }),
            music: Some(MusicView {
                title: "Song".into(),
                artist: "Band".into(),
            }),
            clock: ClockView {
                hour: 9,
                minute: 5,
                weekday: 3,
            },
            sys: SysView {
                cpu_percent: Some(12),
                ram_percent: Some(61),
                battery_percent: Some(87),
                charging: Some(false),
            },
        }
    }

    #[test]
    fn pomodoro_wins_and_reports_progress() {
        let s = compose(&everything());
        assert_eq!(s.title, "POMODORO · Deep work");
        assert_eq!(s.text, "15:00");
        assert!((s.progress.unwrap() - 0.4).abs() < 1e-6);
    }

    #[test]
    fn paused_pomodoro_keeps_marker_when_truncated() {
        let mut i = Inputs::default();
        i.pomodoro = Some(pomo(true, "A very long block name indeed", 5_000, 0));
        let s = compose(&i);
        assert!(s.title.ends_with(" ||"), "{}", s.title);
        assert_eq!(s.title.chars().count(), TITLE_MAX);
        assert_eq!(s.text, "00:05");
        assert_eq!(s.progress, None);
    }

    #[test]
    fn progress_is_clamped() {
        let mut i = Inputs::default();
        i.pomodoro = Some(pomo(false, "Sit", -500, 60_000));
        assert_eq!(compose(&i).progress, Some(1.0));
        i.pomodoro = Some(pomo(false, "Sit", 90_000, 60_000));
        assert_eq!(compose(&i).progress, Some(0.0));
    }

    #[test]
    fn priority_falls_through_in_order() {
        let mut i = everything();
        i.pomodoro = None;
        let s = compose(&i);
        assert_eq!(
            (s.title.as_str(), s.text.as_str()),
            ("METRONOME 6/8", "120 BPM")
        );
        i.metronome = None;
        let s = compose(&i);
        assert_eq!(
            (s.title.as_str(), s.text.as_str()),
            ("DRUMS Funk", "98 BPM")
        );
        i.drums = None;
        let s = compose(&i);
        assert_eq!(
            (s.title.as_str(), s.text.as_str()),
            ("NOW PLAYING", "Band — Song")
        );
        i.music = None;
        let s = compose(&i);
        assert_eq!(s.title, "09:05  Wed  BAT 87%");
        assert_eq!(s.text, "CPU 12% RAM 61%");
        assert_eq!(s.progress, None);
    }

    #[test]
    fn drums_without_preset_and_music_without_artist() {
        let mut i = Inputs::default();
        i.drums = Some(DrumsView {
            bpm: 100,
            preset: None,
        });
        assert_eq!(compose(&i).title, "DRUMS");
        i.drums = None;
        i.music = Some(MusicView {
            title: "Пісня".into(),
            artist: " ".into(),
        });
        assert_eq!(compose(&i).text, "Пісня");
    }

    #[test]
    fn idle_hides_battery_on_ac_and_handles_missing_stats() {
        let i = Inputs {
            clock: ClockView {
                hour: 23,
                minute: 59,
                weekday: 0,
            },
            sys: SysView {
                cpu_percent: None,
                ram_percent: Some(40),
                battery_percent: Some(100),
                charging: Some(true),
            },
            ..Inputs::default()
        };
        let s = compose(&i);
        assert_eq!(s.title, "23:59  Sun");
        assert_eq!(s.text, "RAM 40%");
        let blank = compose(&Inputs::default());
        assert_eq!(blank.title, "00:00  Sun");
        assert_eq!(blank.text, "Stash");
    }

    #[test]
    fn mm_ss_handles_long_and_negative() {
        assert_eq!(format_mm_ss(125 * 60_000), "125:00");
        assert_eq!(format_mm_ss(-1), "00:00");
    }

    #[test]
    fn dotted_metronome_shows_the_counted_note() {
        let mut i = Inputs::default();
        let view = |denominator: u8, dotted: bool| MetronomeView {
            bpm: 120,
            numerator: 6,
            denominator,
            dotted,
        };
        i.metronome = Some(view(8, true));
        let s = compose(&i);
        assert_eq!((s.title.as_str(), s.text.as_str()), ("METRONOME 6/8", "Q.=120"));
        assert!(s.text.is_ascii() && s.text.len() <= "120 BPM".len());
        i.metronome = Some(view(16, true));
        assert_eq!(compose(&i).text, "E.=120");
        i.metronome = Some(view(8, false));
        assert_eq!(compose(&i).text, "120 BPM");
    }

    #[test]
    fn metronome_live_reads_old_and_new_broadcasts() {
        use crate::modules::oled::state::MetronomeLive;
        let old: MetronomeLive =
            serde_json::from_str(r#"{"playing":true,"bpm":90,"numerator":4,"denominator":4}"#).unwrap();
        assert!(!old.dotted);
        let new: MetronomeLive = serde_json::from_str(
            r#"{"playing":true,"bpm":120,"numerator":6,"denominator":8,"dotted":true}"#,
        )
        .unwrap();
        assert!(new.dotted);
    }
}
