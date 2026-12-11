//! Agent surface — Metronome: `/metronome` + `metronome_control`.
//!
//! Shared helpers live in `crate::modules::telegram::agent_util`.

use std::sync::Arc;

use async_trait::async_trait;
use serde_json::{json, Map, Value};
use tauri::Manager;

use crate::modules::metronome::commands::MetronomeStateHandle;
use crate::modules::metronome::rhythm::{
    clamp_bpm_for, common_figure, format_grouping, is_valid_denominator, notes_per_beat,
    parse_figure, parse_grouping, retempo, tempo_unit_glyph, Beat, BeatLevel, BpmUnit, UnitBar,
    SUBDIVISION_FIGURES,
};
use crate::modules::metronome::session::{
    is_figure_id, AtTarget, PracticeConfig, RampConfig, RampDirection, RampUnit, RhythmClick,
    RhythmTrainerConfig, TimerConfig, TimerEnd, TimerMode, DECK_LEVELS, GAP_BARS_MAX,
    RAMP_BARS_MAX, RAMP_BPM_MAX, RAMP_BPM_MIN, RAMP_SECONDS_MAX, RAMP_SECONDS_MIN,
    RAMP_STEP_MAX, RHYTHM_EVERY, TIMER_BARS_MAX, TIMER_BARS_MIN, TIMER_SECONDS_MAX,
    TIMER_SECONDS_MIN,
};
use crate::modules::metronome::state::{MetronomeState, Preset as MetronomePreset};
use crate::modules::telegram::agent_util::{
    emit_with_ack, now_ms, reveal_tab, run_slash, tokenize_quoted,
};
use crate::modules::telegram::commands_registry::{
    CommandHandler, Ctx, InlineButton, InlineKeyboard, Reply,
};
use crate::modules::telegram::state::TelegramState;
use crate::modules::telegram::tools::{Tool, ToolCtx, ToolRegistry};

// -------------------- /metronome --------------------

/// Payload for the `metronome:remote` event. Frontend applies the patch
/// (any `Some` field), then reacts to `action`. Fields are already resolved
/// against the persisted state (relative BPM, unit switch, presets, session
/// merges), so the listener only has to copy them in.
#[derive(Debug, Clone, Default, serde::Serialize)]
pub struct MetronomeRemote {
    pub action: Option<String>,
    /// In `bpm_unit`; both travel together whenever the tempo, its unit or
    /// the meter changed.
    pub bpm: Option<u32>,
    pub bpm_unit: Option<BpmUnit>,
    /// Bar fields travel together: whenever any of them changed, all four
    /// carry the full resolved bar (`sub=` / `figure=` / `accents=` are
    /// already folded into `beats`).
    pub numerator: Option<u8>,
    pub denominator: Option<u8>,
    pub grouping: Option<Vec<u8>>,
    pub beats: Option<Vec<Beat>>,
    pub sound: Option<String>,
    /// Linear 0..1, same unit as the tab's slider.
    pub click_volume: Option<f32>,
    pub accent_volume: Option<f32>,
    /// Overall metronome level, linear 0..1.
    pub master_volume: Option<f32>,
    /// Full, normalized session configs — sent whenever any field was touched.
    pub timer: Option<TimerConfig>,
    pub practice: Option<PracticeConfig>,
    pub rhythm: Option<RhythmTrainerConfig>,
    /// Full preset list, sent only when a preset was saved or deleted.
    pub presets: Option<Vec<MetronomePreset>>,
}

/// Parsed `/metronome` arguments — raw user intent before it is resolved
/// against the persisted state (see `resolve_metronome`).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct MetronomeArgs {
    pub action: Option<String>,
    /// Absolute BPM in the resulting unit (clamped per meter on resolve).
    pub bpm: Option<u32>,
    /// Relative BPM change (`bpm=+5` / `bpm=-1`).
    pub bpm_delta: Option<i32>,
    /// `unit=beat|note` → what BPM counts (dotted group vs denominator note).
    pub unit: Option<BpmUnit>,
    pub numerator: Option<u8>,
    pub denominator: Option<u8>,
    /// Group sizes for x/8, x/16 (`grouping=2+2+3`).
    pub grouping: Option<Vec<u8>>,
    /// `sub=1..4` → apply quarter/eighths/triplet/sixteenths to all beats.
    pub subdivision: Option<u8>,
    /// `figure=<id|pattern>` → apply to all beats.
    pub figure: Option<String>,
    /// `figures=a,b,…` per beat; `None` entries (`*` / empty) keep the beat's figure.
    pub figures: Option<Vec<Option<String>>>,
    pub sound: Option<String>,
    /// Percent 0..100.
    pub click_volume: Option<u8>,
    /// Percent 0..100.
    pub accent_volume: Option<u8>,
    /// Overall level, percent 0..100 (`master=` / `volume=`).
    pub master_volume: Option<u8>,
    /// `levels=` / `accents=` per beat; `None` entries (`*`) keep the level.
    pub levels: Option<Vec<Option<BeatLevel>>>,
    // Countdown timer.
    pub timer_enabled: Option<bool>,
    pub timer_seconds: Option<u32>,
    pub timer_bars: Option<u32>,
    pub timer_mode: Option<TimerMode>,
    pub timer_end: Option<TimerEnd>,
    // Speed trainer (`practice.ramp`; `trainer*` names kept from phase 1).
    pub trainer_enabled: Option<bool>,
    pub trainer_step: Option<u32>,
    pub trainer_bars: Option<u32>,
    /// Time-based step interval (seconds).
    pub ramp_seconds: Option<u32>,
    /// Explicit interval unit; otherwise implied by `ramp_seconds` / `trainer_bars`.
    pub ramp_unit: Option<RampUnit>,
    pub trainer_target: Option<u32>,
    pub ramp_direction: Option<RampDirection>,
    /// `Some(None)` = start from the current tempo.
    pub ramp_from: Option<Option<u32>>,
    pub ramp_end: Option<AtTarget>,
    // Gap click.
    pub gap_enabled: Option<bool>,
    pub gap_on: Option<u32>,
    pub gap_off: Option<u32>,
    pub gap_downbeat: Option<bool>,
    // Random mute.
    pub mute_enabled: Option<bool>,
    pub mute_percent: Option<u32>,
    pub mute_downbeat: Option<bool>,
    // Rhythm trainer (flash cards).
    pub rhythm_enabled: Option<bool>,
    /// 1–4 = level deck, 0 = custom `rhythm_deck`.
    pub rhythm_level: Option<u8>,
    pub rhythm_deck: Option<Vec<String>>,
    pub rhythm_every: Option<u32>,
    pub rhythm_click: Option<RhythmClick>,
    pub call_response: Option<bool>,
    /// Apply a saved preset (by id or case-insensitive name).
    pub preset: Option<String>,
    /// Save the resulting state as a preset with this name.
    pub save_preset: Option<String>,
    /// Delete a saved preset (by id or case-insensitive name).
    pub delete_preset: Option<String>,
}

pub struct MetronomeCmd;

#[async_trait]
impl CommandHandler for MetronomeCmd {
    fn name(&self) -> &'static str {
        "metronome"
    }
    fn description(&self) -> &'static str {
        "Керувати метрономом. Приклади: `start bpm=140 sig=6/8`, `sig=6/8 unit=note bpm=360`, \
         `sig=7/8 grouping=2+2+3`, `figures=quarter,eighths,x-xx,rest`, `levels=x.m.`, `stop`, \
         `bpm=+5`, `timer=5m timer_end=chime`, `ramp=up step=4 bars=2 target=120 ramp_from=80`, \
         `ramp=+5/2m:100-140` (тренер швидкості: +5 bpm кожні 2 хв від 100 до 140), \
         `ramp=-4/8bars:90`, `ramp_every=30s`, `gap=2/2`, `mute=30%`, `rhythm=on deck=2 rhythm_every=2`, `preset=\"Slow blues\"`. \
         unit=beat рахує долю групи (♩. у 6/8), unit=note — ноту знаменника (♪). \
         volume=/master= — загальна гучність метронома; vol=/click_vol= — баланс кліку й акценту."
    }
    fn usage(&self) -> &'static str {
        "/metronome [start|stop|toggle|status] [bpm=N|+N|-N] [unit=beat|note] [sig=N/2|4|8|16] \
         [grouping=2+2+3] [sub=1..4] [figure=<id|x-x>] [figures=<id|x-x>,…] [levels=x.m.] \
         [sound=click|wood|beep] [master=0..100|volume=0..100] [vol=0..100] [accent_vol=0..100] \
         [timer=off|on|5m|90s|1m30s|16bars] [timer_end=stop|chime] [timer_mode=time|bars] \
         [ramp=up|down|on|off|±STEP/EVERY[:FROM-TO|:TO]] [step=N] [bars=N] \
         [ramp_every=4bars|4|30s|2m|1m30s] [ramp_unit=bars|seconds] [target=N] \
         [ramp_from=current|N] [ramp_end=keep|stop] \
         [gap=2/2|on|off] [gap_downbeat=on|off] [mute=30%|on|off] [mute_downbeat=on|off] \
         [rhythm=on|off] [deck=1..4|<id>,…] [rhythm_every=1|2|4|8] [rhythm_click=full|beats|downbeat] \
         [call_response=on|off] [preset=<name>] [save=<name>] [delete=<name>]"
    }
    async fn handle(&self, ctx: Ctx, args: &str) -> Reply {
        let parsed = match parse_metronome_args(args) {
            Ok(p) => p,
            Err(e) => return Reply::text(format!("⚠️ {e}\nВикористання: {}", self.usage())),
        };
        let path = metronome_state_path(&ctx.app);
        let current = path
            .as_ref()
            .map(MetronomeState::load)
            .unwrap_or_default();
        let (mut remote, next) = match resolve_metronome(&parsed, &current, now_ms()) {
            Ok(r) => r,
            Err(e) => {
                return metronome_card(&current, None, Some(&format!("⚠️ {e}")));
            }
        };
        // Persist first so the change sticks even when the Studio tab isn't
        // mounted — the shell hydrates from disk on mount.
        if next != current {
            if let Some(p) = &path {
                if let Err(e) = next.save(p) {
                    tracing::warn!(error = %e, "metronome: persist failed");
                }
            }
        }
        // Bare `/metronome` (and the 🔄 button) is a status probe — ask the
        // shell whether it's playing without touching anything.
        if remote.action.is_none() && parsed == MetronomeArgs::default() {
            remote.action = Some("status".into());
        }
        // Playback needs the audio engine, which lives in the Studio tab —
        // reveal it and keep re-emitting until the lazy chunk mounts and
        // acks. Pure setting changes are already on disk, so they only need
        // a short ack window (live apply when the shell is mounted).
        let needs_ui = matches!(remote.action.as_deref(), Some("start" | "toggle"));
        if needs_ui {
            reveal_tab(&ctx.app, "studio");
        }
        let window = if needs_ui {
            std::time::Duration::from_secs(4)
        } else {
            std::time::Duration::from_millis(400)
        };
        let payload = serde_json::to_value(&remote).unwrap_or_default();
        let ack = emit_with_ack(&ctx.app, "metronome:remote", payload, window).await;
        let playing = ack
            .as_ref()
            .and_then(|v| v.get("playing"))
            .and_then(|v| v.as_bool());
        let note = if needs_ui && ack.is_none() {
            Some("⚠️ Метроном не відповів — відкрий Stash → Studio.".to_string())
        } else if remote.action.as_deref() == Some("status") {
            None
        } else {
            Some(format_metronome_reply(&remote, &next))
        };
        metronome_card(&next, playing, note.as_deref())
    }
}

/// Same path resolution as `metronome::commands` (app-data dir, falling back
/// to the path captured at setup).
fn metronome_state_path(app: &tauri::AppHandle) -> Option<std::path::PathBuf> {
    let fallback = app
        .try_state::<MetronomeStateHandle>()
        .map(|h| h.path.lock().unwrap().clone());
    app.path()
        .app_data_dir()
        .map(|d| d.join("metronome.json"))
        .ok()
        .or(fallback)
}

fn parse_percent(key: &str, val: &str) -> Result<u8, String> {
    let n: u32 = val
        .trim_end_matches('%')
        .parse()
        .map_err(|_| format!("{key} має бути числом 0–100, отримано `{val}`"))?;
    if n > 100 {
        return Err(format!("{key} поза межами 0–100: {n}"));
    }
    Ok(n as u8)
}

fn parse_ranged_u32(key: &str, val: &str, min: u32, max: u32) -> Result<u32, String> {
    let n: u32 = val
        .parse()
        .map_err(|_| format!("{key} має бути числом, отримано `{val}`"))?;
    if !(min..=max).contains(&n) {
        return Err(format!("{key} поза межами {min}–{max}: {n}"));
    }
    Ok(n)
}

fn parse_switch(val: &str) -> Option<bool> {
    match val {
        "on" | "1" | "true" | "yes" => Some(true),
        "off" | "0" | "false" | "no" => Some(false),
        _ => None,
    }
}

/// Switch words only — for keys whose value may also be a number
/// (`timer=1` = one minute, `mute=0` = 0 %, `rhythm=1` = a figure).
fn parse_word_switch(val: &str) -> Option<bool> {
    match val {
        "on" | "true" | "yes" => Some(true),
        "off" | "false" | "no" => Some(false),
        _ => None,
    }
}

fn parse_on_off(key: &str, val: &str) -> Result<bool, String> {
    parse_switch(val).ok_or_else(|| format!("{key} має бути on|off, отримано `{val}`"))
}

fn parse_choice<T>(key: &str, val: &str, parse: fn(&str) -> Option<T>, options: &str) -> Result<T, String> {
    parse(val).ok_or_else(|| format!("{key} має бути {options}, отримано `{val}`"))
}

/// Session length for `timer=`: `16bars` / `16b` (bars), or a duration —
/// `90s`, `3m`, `1m30s`, `1h`, `2:30`, bare number = minutes. Seconds clamp
/// to 10 s – 120 min, bars to 1–999.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TimerLen {
    Seconds(u32),
    Bars(u32),
}

/// `16bars` / `16bar` / `16b` → 16.
fn parse_bars_suffix(val: &str) -> Option<Option<u32>> {
    ["bars", "bar", "b"]
        .iter()
        .find_map(|suffix| val.strip_suffix(suffix).map(|n| n.parse().ok()))
}

fn parse_timer_len(val: &str) -> Option<TimerLen> {
    let clamp_s = |s: u64| (s.min(u32::MAX as u64) as u32).clamp(TIMER_SECONDS_MIN, TIMER_SECONDS_MAX);
    if let Some(n) = parse_bars_suffix(val) {
        return Some(TimerLen::Bars(n?.clamp(TIMER_BARS_MIN, TIMER_BARS_MAX)));
    }
    if let Ok(min) = val.parse::<u64>() {
        return Some(TimerLen::Seconds(clamp_s(min.saturating_mul(60))));
    }
    parse_duration_secs(val).map(|s| TimerLen::Seconds(clamp_s(s)))
}

/// Unit-suffixed duration: `90s`, `3m`, `1m30s`, `1h`, `2:30` (no bare numbers —
/// callers decide what those mean).
fn parse_duration_secs(val: &str) -> Option<u64> {
    if let Some((m, s)) = val.split_once(':') {
        let m: u64 = m.parse().ok()?;
        let s: u64 = s.parse().ok().filter(|s| *s < 60)?;
        return Some(m.saturating_mul(60) + s);
    }
    let bytes = val.as_bytes();
    let (mut i, mut total) = (0usize, 0u64);
    while i < bytes.len() {
        let start = i;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        let n: u64 = val[start..i].parse().ok()?;
        let unit_start = i;
        while i < bytes.len() && bytes[i].is_ascii_alphabetic() {
            i += 1;
        }
        let mult = match &val[unit_start..i] {
            "h" | "hr" | "hrs" | "hour" | "hours" => 3600,
            "m" | "min" | "mins" => 60,
            "s" | "sec" | "secs" => 1,
            _ => return None,
        };
        total = total.saturating_add(n.saturating_mul(mult));
    }
    (!val.is_empty()).then_some(total)
}

/// Speed-trainer step interval: `4bars` / `4b` / bare `4` = bars (1–64),
/// a duration (`30s`, `2m`, `1m30s`, `1:30`) = seconds (5 s – 30 min).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RampEvery {
    Bars(u32),
    Seconds(u32),
}

fn parse_ramp_every(val: &str) -> Option<RampEvery> {
    let bars = parse_bars_suffix(val).or_else(|| val.parse::<u32>().ok().map(Some));
    if let Some(n) = bars {
        return Some(RampEvery::Bars(n?.clamp(1, RAMP_BARS_MAX)));
    }
    let s = parse_duration_secs(val)?;
    Some(RampEvery::Seconds(
        (s.min(u32::MAX as u64) as u32).clamp(RAMP_SECONDS_MIN, RAMP_SECONDS_MAX),
    ))
}

/// Compact speed trainer: `+5/2m:100-140`, `-4/8bars:90`, `+2/4`.
/// Sign = direction, then step / interval, then optional `:FROM-TO` or `:TO`.
fn parse_ramp_compact(val: &str, out: &mut MetronomeArgs) -> Result<(), String> {
    let bad = || {
        format!("ramp: очікую ±КРОК/ІНТЕРВАЛ[:ВІД-ДО] (напр. +5/2m:100-140), отримано `{val}`")
    };
    let (dir, rest) = match val.chars().next() {
        Some('+') => (RampDirection::Up, &val[1..]),
        Some('-') => (RampDirection::Down, &val[1..]),
        Some('−') => (RampDirection::Down, &val['−'.len_utf8()..]),
        _ => return Err(bad()),
    };
    let (step, rest) = rest.split_once('/').ok_or_else(bad)?;
    let (every, range) = match rest.rsplit_once(':') {
        // `1:30` is a duration, not `1` + `:30` — only split when the tail
        // holds a BPM (≥ 2 digits or a range).
        Some((e, r)) if r.contains('-') || r.parse::<u32>().map_or(false, |n| n >= RAMP_BPM_MIN) => {
            (e, Some(r))
        }
        _ => (rest, None),
    };
    out.trainer_step = Some(parse_ranged_u32("ramp step", step, 1, RAMP_STEP_MAX)?);
    match parse_ramp_every(every).ok_or_else(bad)? {
        RampEvery::Bars(b) => out.trainer_bars = Some(b),
        RampEvery::Seconds(s) => out.ramp_seconds = Some(s),
    }
    if let Some(r) = range {
        let bpm = |v: &str| parse_ranged_u32("ramp bpm", v, RAMP_BPM_MIN, RAMP_BPM_MAX);
        match r.split_once('-') {
            Some((from, to)) => {
                out.ramp_from = Some(Some(bpm(from)?));
                out.trainer_target = Some(bpm(to)?);
            }
            None => out.trainer_target = Some(bpm(r)?),
        }
    }
    out.ramp_direction = Some(dir);
    out.trainer_enabled = Some(true);
    Ok(())
}

fn parse_metronome_args(args: &str) -> Result<MetronomeArgs, String> {
    let mut out = MetronomeArgs::default();
    for raw in tokenize_quoted(args) {
        let lower = raw.to_ascii_lowercase();
        match lower.as_str() {
            "start" | "play" => out.action = Some("start".into()),
            "stop" | "pause" => out.action = Some("stop".into()),
            "toggle" => out.action = Some("toggle".into()),
            "status" => out.action = Some("status".into()),
            other => {
                let (key, _) = other
                    .split_once('=')
                    .ok_or_else(|| format!("незрозумілий токен: `{other}`"))?;
                // Keep the original casing for free-text values (preset names).
                let val_raw = raw.split_once('=').map(|(_, v)| v).unwrap_or("");
                let val = val_raw.to_ascii_lowercase();
                let val = val.as_str();
                match key {
                    "bpm" => {
                        if let Some(rest) = val.strip_prefix('+') {
                            let n: i32 = rest
                                .parse()
                                .map_err(|_| format!("bpm має бути числом, отримано `{val}`"))?;
                            out.bpm_delta = Some(n.clamp(0, 400));
                        } else if val.starts_with('-') {
                            let n: i32 = val
                                .parse()
                                .map_err(|_| format!("bpm має бути числом, отримано `{val}`"))?;
                            out.bpm_delta = Some(n.clamp(-400, 0));
                        } else {
                            // Range depends on meter + unit; clamped on resolve.
                            out.bpm = Some(parse_ranged_u32("bpm", val, 40, 960)?);
                        }
                    }
                    "unit" | "bpm_unit" => {
                        out.unit = Some(match val {
                            "beat" | "group" | "dotted" => BpmUnit::Group,
                            "note" | "denominator" => BpmUnit::Denominator,
                            other => return Err(format!("unit має бути beat|note, отримано `{other}`")),
                        });
                    }
                    "sig" | "time" => {
                        let (num, den) = val
                            .split_once('/')
                            .ok_or_else(|| format!("sig очікує N/D, отримано `{val}`"))?;
                        let n: u8 = num
                            .parse()
                            .map_err(|_| format!("numerator не число: `{num}`"))?;
                        let d: u8 = den
                            .parse()
                            .map_err(|_| format!("denominator не число: `{den}`"))?;
                        if !(1..=16).contains(&n) {
                            return Err(format!("numerator поза 1–16: {n}"));
                        }
                        if !is_valid_denominator(d) {
                            return Err(format!("denominator має бути 2/4/8/16, отримано {d}"));
                        }
                        out.numerator = Some(n);
                        out.denominator = Some(d);
                    }
                    "sub" | "subdivision" => {
                        let n: u8 = val.parse().map_err(|_| format!("sub не число: `{val}`"))?;
                        if !(1..=4).contains(&n) {
                            return Err(format!("sub поза 1–4: {n}"));
                        }
                        out.subdivision = Some(n);
                    }
                    "grouping" | "group" => {
                        out.grouping = Some(parse_grouping(val).ok_or_else(|| {
                            format!("grouping очікує частини 1–4 через +, напр. 2+2+3, отримано `{val}`")
                        })?);
                    }
                    "figure" => {
                        out.figure = Some(parse_figure(val).ok_or_else(|| bad_figure(val))?);
                    }
                    // `rhythm=` is both the flash-card switch and the
                    // phase-1 alias of `figures=`: a switch word toggles the
                    // trainer, anything else is a figure list. (`1`/`0` stay
                    // figures — `1` is a one-step pattern.)
                    "rhythm" if parse_word_switch(val).is_some() => {
                        out.rhythm_enabled = parse_word_switch(val);
                    }
                    "figures" | "rhythm" => {
                        let list: Vec<Option<String>> = val
                            .split(',')
                            .map(|f| match f.trim() {
                                "" | "*" => Ok(None),
                                f => parse_figure(f).map(Some).ok_or_else(|| bad_figure(f)),
                            })
                            .collect::<Result<_, _>>()?;
                        if list.is_empty() || list.len() > 16 {
                            return Err("figures: від 1 до 16 долей".into());
                        }
                        out.figures = Some(list);
                    }
                    "sound" => {
                        if !matches!(val, "click" | "wood" | "beep") {
                            return Err(format!(
                                "sound має бути click|wood|beep, отримано `{val}`"
                            ));
                        }
                        out.sound = Some(val.to_string());
                    }
                    // `vol=` stays the click level (click-vs-accent balance);
                    // `volume=` / `master=` is the overall metronome level.
                    "vol" | "click_vol" | "click_volume" => {
                        out.click_volume = Some(parse_percent("vol", val)?);
                    }
                    "master" | "volume" | "master_vol" | "master_volume" => {
                        out.master_volume = Some(parse_percent("master", val)?);
                    }
                    "accent_vol" | "accentvol" | "accent_volume" => {
                        out.accent_volume = Some(parse_percent("accent_vol", val)?);
                    }
                    "accents" | "levels" => {
                        let pattern: Vec<Option<BeatLevel>> = val
                            .chars()
                            .filter(|c| !matches!(c, ',' | ' '))
                            .map(|c| {
                                BeatLevel::parse_char(c).map_err(|other| {
                                    format!(
                                        "{key}: незрозумілий символ `{other}` (x/1 = акцент, ./0 = звичайна, m = тиша, * = без змін)"
                                    )
                                })
                            })
                            .collect::<Result<_, _>>()?;
                        if pattern.is_empty() || pattern.len() > 16 {
                            return Err(format!("{key}: від 1 до 16 долей"));
                        }
                        out.levels = Some(pattern);
                    }
                    // ---- timer
                    "timer" => match parse_word_switch(val) {
                        Some(on) => out.timer_enabled = Some(on),
                        None => {
                            let len = parse_timer_len(val).ok_or_else(|| {
                                format!("timer очікує on|off, тривалість (5m, 90s, 1m30s) або такти (16bars), отримано `{val}`")
                            })?;
                            match len {
                                TimerLen::Seconds(s) => {
                                    out.timer_seconds = Some(s);
                                    out.timer_mode = Some(TimerMode::Time);
                                }
                                TimerLen::Bars(b) => {
                                    out.timer_bars = Some(b);
                                    out.timer_mode = Some(TimerMode::Bars);
                                }
                            }
                            out.timer_enabled = Some(true);
                        }
                    },
                    "timer_end" | "timer_on_end" => {
                        out.timer_end = Some(parse_choice(key, val, TimerEnd::parse, "stop|chime")?);
                    }
                    "timer_mode" => {
                        out.timer_mode = Some(parse_choice(key, val, TimerMode::parse, "time|bars")?);
                    }
                    // ---- tempo ramp
                    "trainer" => {
                        out.trainer_enabled = Some(parse_switch(val).ok_or_else(|| {
                            format!("trainer має бути on|off, отримано `{val}`")
                        })?);
                    }
                    "ramp" if val.contains('/') => parse_ramp_compact(val, &mut out)?,
                    "ramp" => match RampDirection::parse(val) {
                        Some(dir) => {
                            out.ramp_direction = Some(dir);
                            out.trainer_enabled = Some(true);
                        }
                        None => {
                            out.trainer_enabled = Some(parse_switch(val).ok_or_else(|| {
                                format!("ramp має бути up|down|on|off, отримано `{val}`")
                            })?);
                        }
                    },
                    "ramp_dir" | "ramp_direction" => {
                        out.ramp_direction = Some(parse_choice(key, val, RampDirection::parse, "up|down")?);
                    }
                    "trainer_step" | "step" | "ramp_step" => {
                        out.trainer_step = Some(parse_ranged_u32("trainer_step", val, 1, RAMP_STEP_MAX)?);
                    }
                    "trainer_bars" | "bars" | "ramp_bars" => {
                        out.trainer_bars = Some(parse_ranged_u32("trainer_bars", val, 1, RAMP_BARS_MAX)?);
                    }
                    "ramp_every" | "every" => match parse_ramp_every(val) {
                        Some(RampEvery::Bars(b)) => out.trainer_bars = Some(b),
                        Some(RampEvery::Seconds(s)) => out.ramp_seconds = Some(s),
                        None => {
                            return Err(format!(
                                "ramp_every очікує такти (4bars, 4) або час (30s, 2m, 1m30s), отримано `{val}`"
                            ))
                        }
                    },
                    "ramp_unit" => {
                        out.ramp_unit = Some(parse_choice(key, val, RampUnit::parse, "bars|seconds")?);
                    }
                    "trainer_target" | "target" | "ramp_target" => {
                        out.trainer_target =
                            Some(parse_ranged_u32("trainer_target", val, RAMP_BPM_MIN, RAMP_BPM_MAX)?);
                    }
                    "ramp_from" | "ramp_start" => {
                        out.ramp_from = Some(match val {
                            "current" | "now" | "off" => None,
                            v => Some(parse_ranged_u32("ramp_from", v, RAMP_BPM_MIN, RAMP_BPM_MAX)?),
                        });
                    }
                    "ramp_end" | "ramp_at_target" => {
                        out.ramp_end = Some(parse_choice(key, val, AtTarget::parse, "keep|stop")?);
                    }
                    // ---- gap click
                    "gap" => match parse_switch(val) {
                        Some(on) => out.gap_enabled = Some(on),
                        None => {
                            let (on, off) = val.split_once('/').ok_or_else(|| {
                                format!("gap очікує on|off або N/M тактів (напр. 2/2), отримано `{val}`")
                            })?;
                            if on != "*" {
                                out.gap_on = Some(parse_ranged_u32("gap", on, 1, GAP_BARS_MAX)?);
                            }
                            if off != "*" {
                                out.gap_off = Some(parse_ranged_u32("gap", off, 1, GAP_BARS_MAX)?);
                            }
                            out.gap_enabled = Some(true);
                        }
                    },
                    "gap_downbeat" => out.gap_downbeat = Some(parse_on_off(key, val)?),
                    // ---- random mute
                    "mute" => match parse_word_switch(val) {
                        Some(on) => out.mute_enabled = Some(on),
                        None => {
                            out.mute_percent = Some(parse_percent("mute", val)? as u32);
                            out.mute_enabled = Some(true);
                        }
                    },
                    "mute_downbeat" => out.mute_downbeat = Some(parse_on_off(key, val)?),
                    // ---- rhythm trainer
                    "deck" => match val.parse::<u8>() {
                        Ok(level) => {
                            if !(1..=DECK_LEVELS.len() as u8).contains(&level) {
                                return Err(format!("deck: рівень 1–{}, отримано {level}", DECK_LEVELS.len()));
                            }
                            out.rhythm_level = Some(level);
                        }
                        Err(_) => {
                            let mut deck: Vec<String> = Vec::new();
                            for f in val.split(',').map(str::trim).filter(|f| !f.is_empty()) {
                                let id = parse_figure(f)
                                    .filter(|id| is_figure_id(id))
                                    .ok_or_else(|| bad_deck_figure(f))?;
                                if !deck.contains(&id) {
                                    deck.push(id);
                                }
                            }
                            if deck.is_empty() {
                                return Err("deck: рівень 1–4 або список фігур через кому".into());
                            }
                            out.rhythm_deck = Some(deck);
                            out.rhythm_level = Some(0);
                        }
                    },
                    "rhythm_every" | "cards_every" => {
                        let n = parse_ranged_u32(key, val, 1, 8)?;
                        if !RHYTHM_EVERY.contains(&n) {
                            return Err(format!("{key} має бути 1, 2, 4 або 8, отримано {n}"));
                        }
                        out.rhythm_every = Some(n);
                    }
                    "rhythm_click" | "cards_click" => {
                        out.rhythm_click =
                            Some(parse_choice(key, val, RhythmClick::parse, "full|beats|downbeat")?);
                    }
                    "call_response" | "call" => out.call_response = Some(parse_on_off(key, val)?),
                    // ---- presets
                    "preset" | "load" => out.preset = Some(non_empty("preset", val_raw)?),
                    "save" | "save_preset" => out.save_preset = Some(non_empty("save", val_raw)?),
                    "delete" | "delete_preset" => {
                        out.delete_preset = Some(non_empty("delete", val_raw)?)
                    }
                    _ => return Err(format!("невідомий параметр: `{key}`")),
                }
            }
        }
    }
    Ok(out)
}

fn bad_figure(v: &str) -> String {
    format!(
        "невідома фігура `{v}` — id (quarter, eighths, triplet, triplet-rest-2, sixteenths, …) \
         або візерунок з x та - на 1/2/3/4/6 кроків (напр. x-xx)"
    )
}

fn bad_deck_figure(v: &str) -> String {
    format!(
        "deck: невідома фігура `{v}` — лише id з бібліотеки (quarter, eighths, rest, triplet, \
         sixteenths, dotted-eighth-sixteenth, …)"
    )
}

fn non_empty(key: &str, v: &str) -> Result<String, String> {
    let t = v.trim();
    if t.is_empty() {
        return Err(format!("{key}: порожнє значення"));
    }
    Ok(t.chars().take(60).collect())
}

fn find_metronome_preset<'a>(presets: &'a [MetronomePreset], key: &str) -> Option<&'a MetronomePreset> {
    presets
        .iter()
        .find(|p| p.id == key)
        .or_else(|| presets.iter().find(|p| p.name.eq_ignore_ascii_case(key)))
}

/// Resolve parsed args against the persisted state. Returns the payload to
/// emit (only changed fields) and the full next state to persist. Order:
/// preset → unit / meter → BPM → bar → sound / session → save/delete, so
/// `preset=x bpm=+5 save=y` does what it reads like. A unit or meter change
/// without an explicit `bpm=` keeps the audible tempo (`rhythm::retempo`);
/// an explicit `bpm=` is in the resulting unit, clamped per meter.
fn resolve_metronome(
    args: &MetronomeArgs,
    cur: &MetronomeState,
    id_seed: i64,
) -> Result<(MetronomeRemote, MetronomeState), String> {
    let mut next = cur.clone();
    let mut remote = MetronomeRemote {
        action: args.action.clone(),
        ..Default::default()
    };
    let mut bar_touched = false;
    let mut tempo_touched = false;
    let mut timer_touched = false;
    let mut practice_touched = false;

    if let Some(key) = &args.preset {
        let p = find_metronome_preset(&cur.presets, key)
            .ok_or_else(|| format!("пресет `{key}` не знайдено"))?
            .clone();
        next.bpm = p.bpm;
        next.bpm_unit = p.bpm_unit;
        next.set_bar(p.bar());
        next.sound = p.sound.clone();
        remote.sound = Some(p.sound);
        if let Some(t) = p.timer {
            next.timer = t;
            timer_touched = true;
        }
        if let Some(pr) = p.practice {
            next.practice = pr;
            practice_touched = true;
        }
        bar_touched = true;
        tempo_touched = true;
    }

    // Unit + meter first: the BPM number means something different after.
    let before_den = next.denominator;
    let before_grouping = next.grouping.clone();
    let before_unit = next.bpm_unit;
    if let Some(u) = args.unit {
        next.bpm_unit = u;
    }
    // Bar: meter → grouping → apply-to-all figure → per-beat figures → levels,
    // re-fitting cards the same way the tab does (`rhythm::Bar::with_meter`).
    if let (Some(n), Some(d)) = (args.numerator, args.denominator) {
        let bar = next.bar().with_meter(n, d, None)?;
        next.set_bar(bar);
        bar_touched = true;
    }
    if let Some(g) = &args.grouping {
        let bar = next.bar().with_meter(next.numerator, next.denominator, Some(g))?;
        next.set_bar(bar);
        bar_touched = true;
    }
    let before = UnitBar {
        denominator: before_den,
        grouping: &before_grouping,
        unit: before_unit,
    };
    if let Some(bpm) = args.bpm {
        next.bpm = clamp_bpm_for(next.unit_bar(), bpm as f64);
        tempo_touched = true;
    } else if before != next.unit_bar() {
        next.bpm = retempo(before, next.unit_bar(), next.bpm);
        tempo_touched = true;
    }
    if let Some(delta) = args.bpm_delta {
        next.bpm = clamp_bpm_for(next.unit_bar(), next.bpm as f64 + delta as f64);
        tempo_touched = true;
    }

    let apply_all = args
        .subdivision
        .map(|s| SUBDIVISION_FIGURES[(s.clamp(1, 4) - 1) as usize].to_string())
        .into_iter()
        .chain(args.figure.clone())
        .last();
    if let Some(fig) = apply_all {
        for b in &mut next.beats {
            b.figure = fig.clone();
        }
        bar_touched = true;
    }
    if let Some(figs) = &args.figures {
        check_beat_count("figures", figs.len(), &next)?;
        for (b, f) in next.beats.iter_mut().zip(figs) {
            if let Some(f) = f {
                b.figure = f.clone();
            }
        }
        bar_touched = true;
    }
    if let Some(levels) = &args.levels {
        check_beat_count("accents", levels.len(), &next)?;
        for (b, l) in next.beats.iter_mut().zip(levels) {
            if let Some(l) = l {
                b.level = *l;
            }
        }
        bar_touched = true;
    }
    if let Some(s) = &args.sound {
        next.sound = s.clone();
        remote.sound = Some(s.clone());
    }
    if let Some(v) = args.click_volume {
        next.click_volume = v as f32 / 100.0;
        remote.click_volume = Some(next.click_volume);
    }
    if let Some(v) = args.accent_volume {
        next.accent_volume = v as f32 / 100.0;
        remote.accent_volume = Some(next.accent_volume);
    }
    if let Some(v) = args.master_volume {
        next.master_volume = v as f32 / 100.0;
        remote.master_volume = Some(next.master_volume);
    }

    // Session: every field is a merge onto the stored config.
    fn set<T: Copy>(slot: &mut T, v: Option<T>, touched: &mut bool) {
        if let Some(v) = v {
            *slot = v;
            *touched = true;
        }
    }
    let t = &mut next.timer;
    set(&mut t.enabled, args.timer_enabled, &mut timer_touched);
    set(&mut t.seconds, args.timer_seconds, &mut timer_touched);
    set(&mut t.bars, args.timer_bars, &mut timer_touched);
    set(&mut t.mode, args.timer_mode, &mut timer_touched);
    set(&mut t.on_end, args.timer_end, &mut timer_touched);

    let r = &mut next.practice.ramp;
    set(&mut r.enabled, args.trainer_enabled, &mut practice_touched);
    set(&mut r.step_bpm, args.trainer_step, &mut practice_touched);
    set(&mut r.every_bars, args.trainer_bars, &mut practice_touched);
    set(&mut r.every_seconds, args.ramp_seconds, &mut practice_touched);
    // Explicit unit wins; otherwise the interval you gave picks it.
    let unit = args.ramp_unit.or(match (args.ramp_seconds, args.trainer_bars) {
        (Some(_), _) => Some(RampUnit::Seconds),
        (None, Some(_)) => Some(RampUnit::Bars),
        _ => None,
    });
    set(&mut r.every_unit, unit, &mut practice_touched);
    set(&mut r.target_bpm, args.trainer_target, &mut practice_touched);
    set(&mut r.direction, args.ramp_direction, &mut practice_touched);
    set(&mut r.start_bpm, args.ramp_from, &mut practice_touched);
    set(&mut r.at_target, args.ramp_end, &mut practice_touched);
    let g = &mut next.practice.gap;
    set(&mut g.enabled, args.gap_enabled, &mut practice_touched);
    set(&mut g.on_bars, args.gap_on, &mut practice_touched);
    set(&mut g.off_bars, args.gap_off, &mut practice_touched);
    set(&mut g.keep_downbeat, args.gap_downbeat, &mut practice_touched);
    let m = &mut next.practice.random_mute;
    set(&mut m.enabled, args.mute_enabled, &mut practice_touched);
    set(&mut m.percent, args.mute_percent, &mut practice_touched);
    set(&mut m.allow_downbeat, args.mute_downbeat, &mut practice_touched);

    let mut rhythm_touched = false;
    let rt = &mut next.rhythm;
    set(&mut rt.enabled, args.rhythm_enabled, &mut rhythm_touched);
    set(&mut rt.level, args.rhythm_level, &mut rhythm_touched);
    set(&mut rt.every_bars, args.rhythm_every, &mut rhythm_touched);
    set(&mut rt.click, args.rhythm_click, &mut rhythm_touched);
    set(&mut rt.call_response, args.call_response, &mut rhythm_touched);
    if let Some(deck) = &args.rhythm_deck {
        rt.deck = deck.clone();
        rhythm_touched = true;
    }

    let mut presets_changed = false;
    if let Some(key) = &args.delete_preset {
        let id = find_metronome_preset(&next.presets, key)
            .map(|p| p.id.clone())
            .ok_or_else(|| format!("пресет `{key}` не знайдено"))?;
        next.presets.retain(|p| p.id != id);
        presets_changed = true;
    }
    if let Some(name) = &args.save_preset {
        // Like the tab: timer / practice ride along only when switched on.
        let snapshot = |id: String| MetronomePreset {
            id,
            name: name.clone(),
            bpm: next.bpm,
            bpm_unit: next.bpm_unit,
            numerator: next.numerator,
            denominator: next.denominator,
            grouping: next.grouping.clone(),
            beats: next.beats.clone(),
            sound: next.sound.clone(),
            timer: next.timer.enabled.then(|| next.timer.clone()),
            practice: next.practice.any_enabled().then(|| next.practice.clone()),
            ..Default::default()
        };
        // Re-using a name overwrites that preset in place (keeps its id).
        let existing = next
            .presets
            .iter()
            .position(|p| p.name.eq_ignore_ascii_case(name));
        match existing {
            Some(i) => {
                let id = next.presets[i].id.clone();
                next.presets[i] = snapshot(id);
            }
            None => {
                let id = format!("p_tg{}", id_seed.rem_euclid(36_i64.pow(8)));
                let p = snapshot(id);
                next.presets.push(p);
            }
        }
        presets_changed = true;
    }
    next.normalize();
    if presets_changed {
        remote.presets = Some(next.presets.clone());
    }
    if tempo_touched || bar_touched {
        remote.bpm = Some(next.bpm);
        remote.bpm_unit = Some(next.bpm_unit);
    }
    if bar_touched {
        remote.numerator = Some(next.numerator);
        remote.denominator = Some(next.denominator);
        remote.grouping = Some(next.grouping.clone());
        remote.beats = Some(next.beats.clone());
    }
    if timer_touched {
        remote.timer = Some(next.timer.clone());
    }
    if practice_touched {
        remote.practice = Some(next.practice.clone());
    }
    if rhythm_touched {
        remote.rhythm = Some(next.rhythm.clone());
    }
    Ok((remote, next))
}

/// Per-beat lists must cover every card of the resulting bar (one per group
/// in x/8 and x/16 meters).
fn check_beat_count(key: &str, len: usize, st: &MetronomeState) -> Result<(), String> {
    let want = st.beats.len();
    if len == want {
        return Ok(());
    }
    let grouping = if st.grouping.iter().any(|&g| g != 1) {
        format!(" ({})", format_grouping(&st.grouping))
    } else {
        String::new()
    };
    Err(format!(
        "{key} має {len} долей, а розмір {}/{}{grouping} має {want} — потрібно {want}",
        st.numerator, st.denominator
    ))
}

// -------------------- text --------------------

/// `100 BPM` for plain x/4; otherwise the counted note: `♩. = 120` (6/8
/// counting groups), `♪ = 360`, `𝅘𝅥𝅯 = 600`.
fn tempo_label(st: &MetronomeState) -> String {
    let ub = st.unit_bar();
    if st.denominator == 4 && notes_per_beat(ub) == 1 {
        format!("{} BPM", st.bpm)
    } else {
        format!("{} = {}", tempo_unit_glyph(ub), st.bpm)
    }
}

/// Ukrainian plural for "bar": 1 такт, 2 такти, 5 тактів.
fn bars_word(n: u32) -> &'static str {
    match (n % 10, n % 100) {
        (1, r) if r != 11 => "такт",
        (2..=4, r) if !(12..=14).contains(&r) => "такти",
        _ => "тактів",
    }
}

/// `3:42` / `1:05:00`.
fn format_clock(sec: u32) -> String {
    let (h, m, s) = (sec / 3600, (sec % 3600) / 60, sec % 60);
    if h > 0 {
        format!("{h}:{m:02}:{s:02}")
    } else {
        format!("{m}:{s:02}")
    }
}

fn timer_label(t: &TimerConfig) -> String {
    let len = match t.mode {
        TimerMode::Time => format_clock(t.seconds),
        TimerMode::Bars => format!("{} {}", t.bars, bars_word(t.bars)),
    };
    let end = match t.on_end {
        TimerEnd::Stop => "стоп",
        TimerEnd::Chime => "сигнал",
    };
    format!("таймер {len}, {end}")
}

/// Step interval as words: `4 такти` / `2:00`.
fn ramp_every_label(r: &RampConfig) -> String {
    match r.every_unit {
        RampUnit::Bars => format!("{} {}", r.every_bars, bars_word(r.every_bars)),
        RampUnit::Seconds => format_clock(r.every_seconds),
    }
}

/// `тренер швидкості ↗ +4 / 4 такти → 160 (з 80, стоп)`.
fn ramp_label(r: &RampConfig) -> String {
    let (arrow, sign) = match r.direction {
        RampDirection::Up => ("↗", '+'),
        RampDirection::Down => ("↘", '−'),
    };
    let mut extra: Vec<String> = Vec::new();
    if let Some(from) = r.start_bpm {
        extra.push(format!("з {from}"));
    }
    if r.at_target == AtTarget::Stop {
        extra.push("стоп".into());
    }
    let extra = if extra.is_empty() {
        String::new()
    } else {
        format!(" ({})", extra.join(", "))
    };
    format!(
        "тренер швидкості {arrow} {sign}{} / {} → {}{extra}",
        r.step_bpm,
        ramp_every_label(r),
        r.target_bpm
    )
}

/// Enabled practice tools, one label each.
fn practice_labels(p: &PracticeConfig) -> Vec<String> {
    let mut out = Vec::new();
    if p.ramp.enabled {
        out.push(ramp_label(&p.ramp));
    }
    if p.gap.enabled {
        let keep = if p.gap.keep_downbeat { " (+1-ша доля)" } else { "" };
        out.push(format!("пауза {}/{}{keep}", p.gap.on_bars, p.gap.off_bars));
    }
    if p.random_mute.enabled {
        let down = if p.random_mute.allow_downbeat { " (з 1-ю долею)" } else { "" };
        out.push(format!("тиша {}%{down}", p.random_mute.percent));
    }
    out
}

/// `картки L2 кожні 2 такти · клік beats · заклик/відповідь`.
fn rhythm_label(r: &RhythmTrainerConfig) -> String {
    let deck = if r.level >= 1 {
        format!("L{}", r.level)
    } else {
        format!("свої ({})", r.deck.len())
    };
    let mut s = format!("картки {deck} кожні {} {}", r.every_bars, bars_word(r.every_bars));
    if r.click != RhythmClick::Full {
        s.push_str(&format!(" · клік {}", r.click.as_str()));
    }
    if r.call_response {
        s.push_str(" · заклик/відповідь");
    }
    s
}

fn master_percent(v: f32) -> u32 {
    (v.clamp(0.0, 1.0) * 100.0).round() as u32
}

/// `гучність 80%` / `гучність 0% (без звуку)`.
fn master_label(v: f32) -> String {
    match master_percent(v) {
        0 => "гучність 0% (без звуку)".into(),
        p => format!("гучність {p}%"),
    }
}

fn format_metronome_reply(r: &MetronomeRemote, st: &MetronomeState) -> String {
    let mut parts: Vec<String> = Vec::new();
    if let Some(a) = &r.action {
        parts.push(match a.as_str() {
            "start" => "▶️ старт".into(),
            "stop" => "⏸ стоп".into(),
            "toggle" => "⏯ перемкнуто".into(),
            "status" => "ℹ️ статус".into(),
            other => other.into(),
        });
    }
    if r.bpm.is_some() {
        parts.push(tempo_label(st));
    }
    if let (Some(n), Some(d)) = (r.numerator, r.denominator) {
        match &r.grouping {
            Some(g) if g.len() > 1 && g.iter().any(|&v| v != 1) => {
                parts.push(format!("{n}/{d} ({})", format_grouping(g)))
            }
            _ => parts.push(format!("{n}/{d}")),
        }
    }
    if let Some(beats) = &r.beats {
        parts.push(format!("ритм: {}", describe_beats(beats)));
    }
    if let Some(sound) = &r.sound {
        parts.push(format!("звук={sound}"));
    }
    if let Some(v) = r.master_volume {
        parts.push(master_label(v));
    }
    if let Some(v) = r.click_volume {
        parts.push(format!("клік {}%", (v * 100.0).round() as u32));
    }
    if let Some(v) = r.accent_volume {
        parts.push(format!("акцент {}%", (v * 100.0).round() as u32));
    }
    if let Some(t) = &r.timer {
        parts.push(if t.enabled { timer_label(t) } else { "таймер off".into() });
    }
    if let Some(p) = &r.practice {
        let labels = practice_labels(p);
        parts.push(if labels.is_empty() {
            "практика off".into()
        } else {
            labels.join(", ")
        });
    }
    if let Some(rt) = &r.rhythm {
        parts.push(if rt.enabled {
            rhythm_label(rt)
        } else {
            format!("{} — вимкнено (rhythm=on, щоб увімкнути)", rhythm_label(rt))
        });
    }
    if r.presets.is_some() {
        parts.push("пресети оновлено".into());
    }
    if parts.is_empty() {
        "🥁 Метроном без змін.".to_string()
    } else {
        format!("🥁 Метроном: {}", parts.join(", "))
    }
}

fn subdivision_glyph(sub: u8) -> &'static str {
    match sub {
        2 => "♪♪",
        3 => "♪♪♪",
        4 => "♬",
        _ => "♩",
    }
}

/// `sub=1..4` the whole bar currently matches, if any.
fn common_subdivision(st: &MetronomeState) -> Option<u8> {
    let fig = common_figure(&st.beats)?;
    SUBDIVISION_FIGURES
        .iter()
        .position(|f| *f == fig)
        .map(|i| i as u8 + 1)
}

/// `x eighths · . x-xx · m rest` — level char + figure per beat card.
fn describe_beats(beats: &[Beat]) -> String {
    if let Some(fig) = common_figure(beats) {
        let levels: String = beats.iter().map(|b| b.level.as_char()).collect();
        return format!("{fig} ×{} [{levels}]", beats.len());
    }
    beats
        .iter()
        .map(|b| format!("{} {}", b.level.as_char(), b.figure))
        .collect::<Vec<_>>()
        .join(" · ")
}

/// Live card text: state line first so taps visibly change it.
fn format_metronome_card(st: &MetronomeState, playing: Option<bool>) -> String {
    let icon = if playing == Some(true) { "▶️" } else { "⏹" };
    let sig = if st.grouping.iter().any(|&g| g != 1) && st.grouping.len() > 1 {
        format!("{}/{} ({})", st.numerator, st.denominator, format_grouping(&st.grouping))
    } else {
        format!("{}/{}", st.numerator, st.denominator)
    };
    let rhythm = common_subdivision(st).map(subdivision_glyph).unwrap_or("mix");
    let mut lines = vec![format!(
        "{icon} {} · {sig} · {rhythm} · {}",
        tempo_label(st),
        st.sound
    )];
    lines.push(format!(
        "🔊 {} · клік {}% · акцент {}%",
        master_label(st.master_volume),
        (st.click_volume * 100.0).round() as u32,
        (st.accent_volume * 100.0).round() as u32
    ));
    let accents: String = st
        .beats
        .iter()
        .map(|b| match b.level {
            BeatLevel::Accent => '●',
            BeatLevel::Normal => '○',
            BeatLevel::Mute => '·',
        })
        .collect();
    lines.push(format!("🥁 {accents}"));
    if common_figure(&st.beats).is_none() {
        let figs: Vec<&str> = st.beats.iter().map(|b| b.figure.as_str()).collect();
        lines.push(format!("🎵 {}", figs.join(" · ")));
    }
    if st.timer.enabled {
        lines.push(format!("⏱ {}", timer_label(&st.timer)));
    }
    let practice = practice_labels(&st.practice);
    if !practice.is_empty() {
        lines.push(format!("🎯 {}", practice.join(" · ")));
    }
    if st.rhythm.enabled {
        lines.push(format!("🃏 {}", rhythm_label(&st.rhythm)));
    }
    if !st.presets.is_empty() {
        let names: Vec<&str> = st.presets.iter().map(|p| p.name.as_str()).collect();
        lines.push(format!("🎼 пресети: {}", names.join(", ")));
    }
    if playing.is_none() {
        lines.push("💤 Вкладка Studio не відкрита — зміни збережено й застосуються при відкритті.".into());
    }
    lines.join("\n")
}

fn metronome_keyboard(st: &MetronomeState, playing: Option<bool>) -> InlineKeyboard {
    let b = |text: &str, args: &str| InlineButton::new(text, format!("refresh:metronome:{args}"));
    let switch = |label: &str, on: bool, key: &str| {
        if on {
            b(&format!("{label}: on"), &format!("{key}=off"))
        } else {
            b(&format!("{label}: off"), &format!("{key}=on"))
        }
    };
    let transport = if playing == Some(true) {
        b("⏹ Стоп", "stop")
    } else {
        b("▶️ Старт", "start")
    };
    let mut rows = vec![
        vec![transport, b("🔄", "")],
        vec![
            b("−5", "bpm=-5"),
            b("−1", "bpm=-1"),
            b("+1", "bpm=+1"),
            b("+5", "bpm=+5"),
        ],
        [(2u8, 4u8), (3, 4), (4, 4), (6, 8), (7, 8)]
            .iter()
            .map(|&(n, d)| {
                let label = if st.numerator == n && st.denominator == d {
                    format!("• {n}/{d}")
                } else {
                    format!("{n}/{d}")
                };
                b(&label, &format!("sig={n}/{d}"))
            })
            .collect(),
        (1u8..=4)
            .map(|s| {
                let glyph = subdivision_glyph(s);
                let label = if common_subdivision(st) == Some(s) {
                    format!("• {glyph}")
                } else {
                    glyph.to_string()
                };
                b(&label, &format!("sub={s}"))
            })
            .collect(),
        {
            let m = master_percent(st.master_volume);
            vec![
                b("🔉 −10%", &format!("master={}", m.saturating_sub(10))),
                b(&format!("🔊 {m}%"), ""),
                b("🔊 +10%", &format!("master={}", (m + 10).min(100))),
            ]
        },
        vec![
            switch("🎯 Швидкість", st.practice.ramp.enabled, "ramp"),
            switch("⏱", st.timer.enabled, "timer"),
            switch("🃏", st.rhythm.enabled, "rhythm"),
        ],
    ];
    // Presets by id — names may be long or contain spaces; ids are short.
    let presets: Vec<InlineButton> = st
        .presets
        .iter()
        .map(|p| {
            let name: String = p.name.chars().take(16).collect();
            b(&format!("🎼 {name}"), &format!("preset={}", p.id))
        })
        .filter(|btn| btn.callback_data.len() <= 64)
        .take(4)
        .collect();
    for chunk in presets.chunks(2) {
        rows.push(chunk.to_vec());
    }
    InlineKeyboard { rows }
}

fn metronome_card(st: &MetronomeState, playing: Option<bool>, note: Option<&str>) -> Reply {
    let body = format_metronome_card(st, playing);
    let text = match note {
        Some(n) => format!("{n}\n\n{body}"),
        None => body,
    };
    Reply {
        text,
        keyboard: Some(metronome_keyboard(st, playing)),
        ..Default::default()
    }
}

// -------------------- metronome_control tool --------------------

pub struct MetronomeControl;

/// A figure id / pattern as one slash token (no spaces, commas or quotes).
fn slash_token(key: &str, v: &str) -> Result<String, String> {
    let t = v.trim();
    if t.is_empty() || t.contains(|c: char| c.is_whitespace() || c == ',' || c == '"' || c == '=') {
        return Err(format!("{key} must be a figure id or an x/- pattern (got `{v}`)"));
    }
    Ok(t.to_string())
}

/// An enum-ish string value as one slash token (validated by the parser).
fn word(key: &str, v: &Value) -> Result<Option<String>, String> {
    match v.as_str() {
        None => Ok(None),
        Some(s) if !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') => {
            Ok(Some(s.to_ascii_lowercase()))
        }
        Some(s) => Err(format!("{key}: unexpected value `{s}`")),
    }
}

fn on_off(b: bool) -> &'static str {
    if b {
        "on"
    } else {
        "off"
    }
}

/// Quote a free-text slash value so names with spaces survive tokenizing.
fn quote_slash_value(v: &str) -> String {
    format!("\"{}\"", v.replace('"', ""))
}

fn obj<'a>(args: &'a Value, key: &str) -> Option<&'a Map<String, Value>> {
    args.get(key).and_then(|v| v.as_object())
}

fn get_u64(o: &Map<String, Value>, key: &str) -> Option<u64> {
    o.get(key).and_then(|v| v.as_u64())
}

fn get_bool(o: &Map<String, Value>, key: &str) -> Option<bool> {
    o.get(key).and_then(|v| v.as_bool())
}

/// `timer{enabled, mode, seconds, bars, on_end}` → slash tokens. Lengths
/// first (they enable), then mode, then an explicit `enabled` wins.
fn timer_slash(t: &Map<String, Value>, parts: &mut Vec<String>) -> Result<(), String> {
    if let Some(s) = get_u64(t, "seconds") {
        parts.push(format!("timer={s}s"));
    }
    if let Some(b) = get_u64(t, "bars") {
        parts.push(format!("timer={b}bars"));
    }
    if let Some(m) = t.get("mode").map(|v| word("timer.mode", v)).transpose()?.flatten() {
        parts.push(format!("timer_mode={m}"));
    }
    if let Some(en) = get_bool(t, "enabled") {
        parts.push(format!("timer={}", on_off(en)));
    }
    if let Some(e) = t.get("on_end").map(|v| word("timer.on_end", v)).transpose()?.flatten() {
        parts.push(format!("timer_end={e}"));
    }
    Ok(())
}

fn ramp_slash(r: &Map<String, Value>, parts: &mut Vec<String>) -> Result<(), String> {
    if let Some(d) = r.get("direction").map(|v| word("ramp.direction", v)).transpose()?.flatten() {
        parts.push(format!("ramp_dir={d}"));
    }
    if let Some(v) = get_u64(r, "step_bpm") {
        parts.push(format!("ramp_step={v}"));
    }
    if let Some(v) = get_u64(r, "every_bars") {
        parts.push(format!("ramp_bars={v}"));
    }
    if let Some(v) = get_u64(r, "every_seconds") {
        parts.push(format!("ramp_every={v}s"));
    }
    if let Some(u) = r.get("every_unit").map(|v| word("ramp.every_unit", v)).transpose()?.flatten() {
        parts.push(format!("ramp_unit={u}"));
    }
    if let Some(v) = get_u64(r, "target_bpm") {
        parts.push(format!("ramp_target={v}"));
    }
    match r.get("start_bpm") {
        Some(Value::Null) => parts.push("ramp_from=current".into()),
        Some(v) => {
            let n = v.as_u64().ok_or("ramp.start_bpm must be an integer or null")?;
            parts.push(format!("ramp_from={n}"));
        }
        None => {}
    }
    if let Some(a) = r.get("at_target").map(|v| word("ramp.at_target", v)).transpose()?.flatten() {
        parts.push(format!("ramp_end={a}"));
    }
    if let Some(en) = get_bool(r, "enabled") {
        parts.push(format!("ramp={}", on_off(en)));
    }
    Ok(())
}

fn gap_slash(g: &Map<String, Value>, parts: &mut Vec<String>) {
    let on = get_u64(g, "on_bars");
    let off = get_u64(g, "off_bars");
    if on.is_some() || off.is_some() {
        let side = |v: Option<u64>| v.map(|n| n.to_string()).unwrap_or_else(|| "*".into());
        parts.push(format!("gap={}/{}", side(on), side(off)));
    }
    if let Some(k) = get_bool(g, "keep_downbeat") {
        parts.push(format!("gap_downbeat={}", on_off(k)));
    }
    if let Some(en) = get_bool(g, "enabled") {
        parts.push(format!("gap={}", on_off(en)));
    }
}

fn mute_slash(m: &Map<String, Value>, parts: &mut Vec<String>) {
    if let Some(p) = get_u64(m, "percent") {
        parts.push(format!("mute={}%", p.min(100)));
    }
    if let Some(a) = get_bool(m, "allow_downbeat") {
        parts.push(format!("mute_downbeat={}", on_off(a)));
    }
    if let Some(en) = get_bool(m, "enabled") {
        parts.push(format!("mute={}", on_off(en)));
    }
}

fn rhythm_slash(r: &Map<String, Value>, parts: &mut Vec<String>) -> Result<(), String> {
    if let Some(deck) = r.get("deck").and_then(|v| v.as_array()) {
        let ids = deck
            .iter()
            .map(|f| f.as_str().ok_or("rhythm_trainer.deck must be figure ids").and_then(|s| {
                slash_token("rhythm_trainer.deck", s).map_err(|_| "rhythm_trainer.deck must be figure ids")
            }))
            .collect::<Result<Vec<_>, _>>()?;
        if !ids.is_empty() {
            parts.push(format!("deck={}", ids.join(",")));
        }
    }
    // Level 0 = "use the custom deck" — implied by `deck=<list>` above.
    if let Some(l) = get_u64(r, "level").filter(|l| *l >= 1) {
        parts.push(format!("deck={l}"));
    }
    if let Some(e) = get_u64(r, "every_bars") {
        parts.push(format!("rhythm_every={e}"));
    }
    if let Some(c) = r.get("click").map(|v| word("rhythm_trainer.click", v)).transpose()?.flatten() {
        parts.push(format!("rhythm_click={c}"));
    }
    if let Some(cr) = get_bool(r, "call_response") {
        parts.push(format!("call_response={}", on_off(cr)));
    }
    if let Some(en) = get_bool(r, "enabled") {
        parts.push(format!("rhythm={}", on_off(en)));
    }
    Ok(())
}

/// Translate the typed `metronome_control` payload into `/metronome` slash
/// args. Pure so the mapping is unit-testable.
fn metronome_slash_args(args: &Value) -> Result<String, String> {
    let mut parts: Vec<String> = Vec::new();
    if let Some(a) = args.get("action").and_then(|v| v.as_str()) {
        parts.push(a.to_string());
    }
    if let Some(u) = args.get("bpm_unit").and_then(|v| v.as_str()) {
        parts.push(match u {
            "group" | "beat" => "unit=beat".to_string(),
            "denominator" | "note" => "unit=note".to_string(),
            other => return Err(format!("bpm_unit must be group or denominator (got {other})")),
        });
    }
    if let Some(bpm) = args.get("bpm").and_then(|v| v.as_u64()) {
        parts.push(format!("bpm={bpm}"));
    }
    if let Some(d) = args.get("bpm_delta").and_then(|v| v.as_i64()) {
        if d != 0 {
            parts.push(format!("bpm={d:+}"));
        }
    }
    let num = args.get("numerator").and_then(|v| v.as_u64());
    let den = args.get("denominator").and_then(|v| v.as_u64());
    match (num, den) {
        (Some(n), Some(d)) => {
            if !matches!(d, 2 | 4 | 8 | 16) {
                return Err(format!("denominator must be 2, 4, 8 or 16 (got {d})"));
            }
            parts.push(format!("sig={n}/{d}"));
        }
        (Some(_), None) | (None, Some(_)) => {
            return Err("numerator and denominator must be provided together".to_string());
        }
        _ => {}
    }
    if let Some(g) = args.get("grouping").and_then(|v| v.as_array()) {
        let g: Vec<String> = g.iter().filter_map(|v| v.as_u64()).map(|v| v.to_string()).collect();
        if !g.is_empty() {
            parts.push(format!("grouping={}", g.join("+")));
        }
    }
    if let Some(sub) = args.get("subdivision").and_then(|v| v.as_u64()) {
        parts.push(format!("sub={sub}"));
    }
    if let Some(f) = args.get("figure").and_then(|v| v.as_str()) {
        parts.push(format!("figure={}", slash_token("figure", f)?));
    }
    if let Some(beats) = args.get("beats").and_then(|v| v.as_array()) {
        let mut figures = Vec::with_capacity(beats.len());
        let mut levels = String::with_capacity(beats.len());
        for b in beats {
            figures.push(match b.get("figure").and_then(|v| v.as_str()) {
                Some(f) => slash_token("figure", f)?,
                None => "*".to_string(),
            });
            levels.push(match b.get("level").and_then(|v| v.as_str()) {
                Some("accent") => 'x',
                Some("normal") => '.',
                Some("mute") => 'm',
                Some(other) => return Err(format!("beat level must be accent, normal or mute (got {other})")),
                None => '*',
            });
        }
        if figures.iter().any(|f| f != "*") {
            parts.push(format!("figures={}", figures.join(",")));
        }
        if levels.chars().any(|c| c != '*') {
            parts.push(format!("levels={levels}"));
        }
    }
    if let Some(sound) = args.get("sound").and_then(|v| v.as_str()) {
        parts.push(format!("sound={}", slash_token("sound", sound)?));
    }
    if let Some(v) = args.get("click_volume").and_then(|v| v.as_u64()) {
        parts.push(format!("vol={}", v.min(100)));
    }
    if let Some(v) = args.get("accent_volume").and_then(|v| v.as_u64()) {
        parts.push(format!("accent_vol={}", v.min(100)));
    }
    if let Some(v) = args.get("master_volume").and_then(|v| v.as_u64()) {
        parts.push(format!("master={}", v.min(100)));
    }
    if let Some(acc) = args.get("beat_accents").and_then(|v| v.as_array()) {
        let pattern: String = acc
            .iter()
            .map(|b| if b.as_bool().unwrap_or(false) { '1' } else { '0' })
            .collect();
        if !pattern.is_empty() {
            parts.push(format!("accents={pattern}"));
        }
    }
    if let Some(t) = obj(args, "timer") {
        timer_slash(t, &mut parts)?;
    }
    // Legacy phase-1 `trainer{}` = the tempo ramp.
    if let Some(t) = obj(args, "trainer") {
        if let Some(en) = get_bool(t, "enabled") {
            parts.push(format!("trainer={}", on_off(en)));
        }
        if let Some(v) = get_u64(t, "step_bpm") {
            parts.push(format!("trainer_step={v}"));
        }
        if let Some(v) = get_u64(t, "every_bars") {
            parts.push(format!("trainer_bars={v}"));
        }
        if let Some(v) = get_u64(t, "target_bpm") {
            parts.push(format!("trainer_target={v}"));
        }
    }
    if let Some(p) = obj(args, "practice") {
        if let Some(r) = p.get("ramp").and_then(|v| v.as_object()) {
            ramp_slash(r, &mut parts)?;
        }
        if let Some(g) = p.get("gap").and_then(|v| v.as_object()) {
            gap_slash(g, &mut parts);
        }
        if let Some(m) = p.get("random_mute").and_then(|v| v.as_object()) {
            mute_slash(m, &mut parts);
        }
    }
    if let Some(r) = obj(args, "rhythm_trainer") {
        rhythm_slash(r, &mut parts)?;
    }
    for (field, key) in [
        ("preset", "preset"),
        ("save_preset", "save"),
        ("delete_preset", "delete"),
    ] {
        if let Some(v) = args.get(field).and_then(|v| v.as_str()) {
            let v = v.trim();
            if !v.is_empty() {
                parts.push(format!("{key}={}", quote_slash_value(v)));
            }
        }
    }
    if parts.is_empty() {
        return Err(
            "at least one field required — use action:\"status\" to read the state".to_string(),
        );
    }
    Ok(parts.join(" "))
}

#[async_trait]
impl Tool for MetronomeControl {
    fn name(&self) -> &'static str {
        "metronome_control"
    }
    fn description(&self) -> &'static str {
        "Full control of the metronome tab with a typed payload — playback, \
         BPM (absolute or relative) and what it counts (bpm_unit), time \
         signature (x/2, x/4, x/8, x/16) with beat grouping for x/8 and x/16 \
         (e.g. 7/8 = 2+2+3), the per-beat bar (each beat card has a level \
         accent|normal|mute and a rhythm figure), sound, the overall master volume (master_volume) plus the \
         click-vs-accent balance (click_volume / accent_volume), a practice \
         countdown timer, practice tools (speed trainer = tempo ramp up or \
         down every N bars or every N seconds, gap click, random mute), the rhythm flash-card trainer, and \
         saved presets (apply / save current / delete). \
         BPM UNIT: in meters grouped all in 3s (6/8, 9/8, 12/8, 6/16) \
         bpm_unit \"group\" counts the dotted group (6/8 ♩. = 120) and \
         \"denominator\" counts the written note (6/8 ♪ = 360 — same audible \
         tempo). Other meters always count the denominator note (quarter in \
         4/4, eighth in 7/8). Switching bpm_unit without a bpm keeps the \
         audible tempo; a bpm you pass is in the resulting unit. Range: 40–240 \
         when counting beats or x/2, x/4; up to 480 for an x/8 note and 960 for \
         an x/16 note. In x/8 and x/16 meters there is ONE beat card per group \
         (6/8 = 2 beats, 7/8 = 3 beats), and a figure spans the whole group \
         (\"triplet\" in a 3-group = three eighths). \
         Figures: quarter, eighths, offbeat-eighth, rest, triplet, \
         triplet-rest-1, triplet-rest-2 (shuffle/swing), triplet-rest-3, \
         sixteenths, sixteenth-offbeats, two-sixteenths-eighth, \
         eighth-two-sixteenths, dotted-eighth-sixteenth, \
         sixteenth-dotted-eighth, sixteenth-eighth-sixteenth, sextuplet — or a \
         custom step pattern of x (hit) and - (rest) with 2, 3, 4 or 6 steps \
         (\"x-xx\"). \
         Map natural language onto these args yourself, e.g. \"practise 5 \
         minutes\" → timer{enabled:true, mode:\"time\", seconds:300}; \"play 16 \
         bars then stop\" → timer{enabled:true, mode:\"bars\", bars:16, \
         on_end:\"stop\"}; \"speed up from 80 to 120 by 4 every 2 bars\" → \
         practice.ramp{enabled:true, direction:\"up\", start_bpm:80, \
         target_bpm:120, step_bpm:4, every_bars:2}; \"speed trainer 100 to \
         140, +5 every 2 minutes\" → practice.ramp{enabled:true, direction:\"up\", \
         start_bpm:100, target_bpm:140, step_bpm:5, every_unit:\"seconds\", \
         every_seconds:120}; \"drop the click every \
         other 2 bars\" → practice.gap{enabled:true, on_bars:2, off_bars:2}; \
         \"randomly mute 30% of beats\" → practice.random_mute{enabled:true, \
         percent:30}; \"random flash cards level 2\" → \
         rhythm_trainer{enabled:true, level:2}. Any field you omit is left \
         untouched (nested objects merge too); `action:\"status\"` returns \
         the current state (incl. preset names and whether it's playing). \
         Order of application: preset → bpm_unit / time signature / grouping \
         → BPM → subdivision/figure (all beats) → beats → sound / volumes / \
         timer / practice / rhythm trainer → save/delete. The metronome lives \
         in the Studio tab, which is revealed automatically for start/toggle."
    }
    fn schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["start", "stop", "toggle", "status"]
                },
                "bpm": {
                    "type": "integer",
                    "minimum": 40,
                    "maximum": 960,
                    "description": "Tempo in the resulting bpm_unit; clamped to the meter's range (40–240 counting beats, up to 480 for an x/8 note, 960 for an x/16 note)."
                },
                "bpm_delta": {
                    "type": "integer",
                    "minimum": -400,
                    "maximum": 400,
                    "description": "Relative BPM change, e.g. 5 = faster by 5, -10 = slower by 10. Result clamps to the meter's range."
                },
                "bpm_unit": {
                    "type": "string",
                    "enum": ["group", "denominator"],
                    "description": "What BPM counts. group = the beat (dotted group ♩. in 6/8, 9/8, 12/8); denominator = the written note (♪ in 6/8). Only matters in meters grouped all in 3s."
                },
                "numerator": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 16,
                    "description": "Top number of the time signature (beats per bar)."
                },
                "denominator": {
                    "type": "integer",
                    "enum": [2, 4, 8, 16],
                    "description": "Bottom number of the time signature. A new signature resets the grouping to its default (6/8 = 3+3, 7/8 = 2+2+3, 5/8 = 3+2)."
                },
                "grouping": {
                    "type": "array",
                    "items": { "type": "integer", "minimum": 1, "maximum": 4 },
                    "minItems": 1,
                    "maxItems": 16,
                    "description": "Beat grouping for x/8 and x/16 meters, in denominator notes; must sum to the numerator. E.g. [2,2,3] or [3,2,2] for 7/8, [3,3] for 6/8. Not allowed for x/2 and x/4."
                },
                "subdivision": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 4,
                    "description": "Shortcut: apply quarter (1), eighths (2), triplet (3) or sixteenths (4) to ALL beats."
                },
                "figure": {
                    "type": "string",
                    "description": "Apply one rhythm figure (library id or x/- pattern) to ALL beats."
                },
                "beats": {
                    "type": "array",
                    "minItems": 1,
                    "maxItems": 16,
                    "description": "Per-beat bar, one entry per beat card of the RESULTING meter (per group in x/8, x/16). Omit a key inside an entry to keep that beat's current value.",
                    "items": {
                        "type": "object",
                        "properties": {
                            "level": { "type": "string", "enum": ["accent", "normal", "mute"] },
                            "figure": { "type": "string", "description": "Library figure id or x/- step pattern (2, 3, 4 or 6 steps)." }
                        },
                        "additionalProperties": false
                    }
                },
                "sound": {
                    "type": "string",
                    "enum": ["click", "wood", "beep"]
                },
                "click_volume": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": 100,
                    "description": "Volume of regular clicks, percent."
                },
                "accent_volume": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": 100,
                    "description": "Volume of accented clicks, percent."
                },
                "master_volume": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": 100,
                    "description": "Overall metronome level, percent (0 = silent). Use this for \"louder\" / \"quieter\" / \"mute the metronome\"; click_volume / accent_volume are the click-vs-accent balance. Not stored in presets."
                },
                "beat_accents": {
                    "type": "array",
                    "items": { "type": "boolean" },
                    "minItems": 1,
                    "maxItems": 16,
                    "description": "Legacy shortcut: per-beat accent flags (true = accent, false = normal); length must equal the number of beat cards. Prefer `beats`."
                },
                "timer": {
                    "type": "object",
                    "description": "Practice countdown. Ends on a bar line: after `seconds` (mode time) or exactly `bars` bars (mode bars). Setting a length enables it.",
                    "properties": {
                        "enabled": { "type": "boolean" },
                        "mode": { "type": "string", "enum": ["time", "bars"] },
                        "seconds": { "type": "integer", "minimum": 10, "maximum": 7200 },
                        "bars": { "type": "integer", "minimum": 1, "maximum": 999 },
                        "on_end": { "type": "string", "enum": ["stop", "chime"], "description": "stop = stop playback; chime = ring and keep playing." }
                    },
                    "additionalProperties": false
                },
                "practice": {
                    "type": "object",
                    "description": "Practice tools, each applied per bar.",
                    "properties": {
                        "ramp": {
                            "type": "object",
                            "description": "Speed trainer (tempo ramp): change BPM by step_bpm every every_bars bars (every_unit bars) or every every_seconds seconds (every_unit seconds — the step still lands on the next bar line) until target_bpm.",
                            "properties": {
                                "enabled": { "type": "boolean" },
                                "direction": { "type": "string", "enum": ["up", "down"] },
                                "step_bpm": { "type": "integer", "minimum": 1, "maximum": 50 },
                                "every_unit": { "type": "string", "enum": ["bars", "seconds"], "description": "Step interval unit. Setting only every_bars or only every_seconds picks the unit implicitly." },
                                "every_bars": { "type": "integer", "minimum": 1, "maximum": 64 },
                                "every_seconds": { "type": "integer", "minimum": 5, "maximum": 1800, "description": "Interval in seconds (5 s – 30 min); 2 minutes = 120." },
                                "target_bpm": { "type": "integer", "minimum": 40, "maximum": 960 },
                                "start_bpm": { "type": ["integer", "null"], "minimum": 40, "maximum": 960, "description": "Jump to this BPM on play; null = start from the current tempo." },
                                "at_target": { "type": "string", "enum": ["keep", "stop"], "description": "keep playing at the target, or stop after one more step there." }
                            },
                            "additionalProperties": false
                        },
                        "gap": {
                            "type": "object",
                            "description": "Gap click: on_bars audible, then off_bars silent, repeating.",
                            "properties": {
                                "enabled": { "type": "boolean" },
                                "on_bars": { "type": "integer", "minimum": 1, "maximum": 16 },
                                "off_bars": { "type": "integer", "minimum": 1, "maximum": 16 },
                                "keep_downbeat": { "type": "boolean", "description": "Keep beat 1 audible in silent bars." }
                            },
                            "additionalProperties": false
                        },
                        "random_mute": {
                            "type": "object",
                            "description": "Randomly silence whole beats.",
                            "properties": {
                                "enabled": { "type": "boolean" },
                                "percent": { "type": "integer", "minimum": 0, "maximum": 100 },
                                "allow_downbeat": { "type": "boolean", "description": "Allow beat 1 to be muted too." }
                            },
                            "additionalProperties": false
                        }
                    },
                    "additionalProperties": false
                },
                "rhythm_trainer": {
                    "type": "object",
                    "description": "Rhythm flash cards: deals random figures from a deck onto the beat cards every every_bars bars.",
                    "properties": {
                        "enabled": { "type": "boolean" },
                        "level": { "type": "integer", "minimum": 0, "maximum": 4, "description": "Deck difficulty 1–4 (cumulative: 1 quarters/eighths/rests, 2 + sixteenths & offbeats, 3 + dotted figures, 4 + triplets). 0 = custom deck." },
                        "deck": { "type": "array", "items": { "type": "string" }, "description": "Custom deck of library figure ids (implies level 0)." },
                        "every_bars": { "type": "integer", "enum": [1, 2, 4, 8] },
                        "click": { "type": "string", "enum": ["full", "beats", "downbeat"], "description": "What sounds: the full figures, only the pulse, or only beat 1." },
                        "call_response": { "type": "boolean", "description": "Alternate a listen bar (figures play) with a your-turn bar (pulse only)." }
                    },
                    "additionalProperties": false
                },
                "trainer": {
                    "type": "object",
                    "description": "Legacy alias of practice.ramp (tempo ramp up). Prefer practice.ramp.",
                    "properties": {
                        "enabled": { "type": "boolean" },
                        "step_bpm": { "type": "integer", "minimum": 1, "maximum": 50 },
                        "every_bars": { "type": "integer", "minimum": 1, "maximum": 64 },
                        "target_bpm": { "type": "integer", "minimum": 40, "maximum": 960 }
                    },
                    "additionalProperties": false
                },
                "preset": {
                    "type": "string",
                    "description": "Apply a saved preset by name (case-insensitive) or id."
                },
                "save_preset": {
                    "type": "string",
                    "description": "Save the resulting settings as a preset with this name (overwrites same name). Includes the timer / practice setup when they are on."
                },
                "delete_preset": {
                    "type": "string",
                    "description": "Delete a saved preset by name or id."
                }
            },
            "additionalProperties": false
        })
    }
    async fn invoke(&self, ctx: &ToolCtx, args: Value) -> Result<Value, String> {
        let slash = metronome_slash_args(&args)?;
        run_slash(ctx, "metronome", &slash).await
    }
}

/// Register this module's slash commands.
pub fn register_commands(tg: &Arc<TelegramState>, _app: &tauri::AppHandle) {
    tg.register_command(MetronomeCmd);
}

/// Register this module's LLM tools.
pub fn register_tools(tools: &mut ToolRegistry, _app: &tauri::AppHandle) {
    tools.register(MetronomeControl);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::modules::telegram::agent_util::test_support::{
        all_callbacks, assert_fits, tool_ctx as ctx,
    };

    #[test]
    fn parse_metronome_start_with_full_params() {
        let r = parse_metronome_args("start bpm=140 sig=6/8 sub=2 sound=wood").unwrap();
        assert_eq!(r.action.as_deref(), Some("start"));
        assert_eq!(r.bpm, Some(140));
        assert_eq!(r.numerator, Some(6));
        assert_eq!(r.denominator, Some(8));
        assert_eq!(r.subdivision, Some(2));
        assert_eq!(r.sound.as_deref(), Some("wood"));
    }

    #[test]
    fn parse_metronome_bare_bpm_change_has_no_action() {
        let r = parse_metronome_args("bpm=100").unwrap();
        assert!(r.action.is_none());
        assert_eq!(r.bpm, Some(100));
    }

    #[test]
    fn parse_metronome_rejects_out_of_range_bpm() {
        let err = parse_metronome_args("bpm=999").unwrap_err();
        assert!(err.to_lowercase().contains("bpm"));
    }

    #[test]
    fn parse_metronome_rejects_bad_denominator() {
        let err = parse_metronome_args("sig=4/3").unwrap_err();
        assert!(err.contains("denominator"));
    }

    #[test]
    fn parse_metronome_rejects_unknown_key() {
        let err = parse_metronome_args("foo=1").unwrap_err();
        assert!(err.contains("foo"));
    }

    #[test]
    fn parse_metronome_accepts_play_alias_as_start() {
        let r = parse_metronome_args("play").unwrap();
        assert_eq!(r.action.as_deref(), Some("start"));
    }

    #[test]
    fn parse_metronome_rejects_bad_sound() {
        let err = parse_metronome_args("sound=gong").unwrap_err();
        assert!(err.contains("sound"));
    }

    #[test]
    fn format_metronome_reply_summarises_action_and_params() {
        let r = MetronomeRemote {
            action: Some("start".into()),
            bpm: Some(140),
            numerator: Some(6),
            denominator: Some(8),
            ..Default::default()
        };
        let st = MetronomeState {
            bpm: 140,
            bpm_unit: BpmUnit::Denominator,
            numerator: 6,
            denominator: 8,
            grouping: vec![3, 3],
            beats: Vec::new(),
            ..Default::default()
        };
        let out = format_metronome_reply(&r, &st);
        assert!(out.contains("140"));
        assert!(out.contains("6/8"));
        assert!(out.contains("старт"));
    }

    fn preset(id: &str, name: &str, n: u8) -> MetronomePreset {
        MetronomePreset {
            id: id.into(),
            name: name.into(),
            bpm: 90,
            numerator: n,
            denominator: 4,
            grouping: vec![1; n as usize],
            beats: (0..n)
                .map(|i| Beat::new(if i == 0 { BeatLevel::Accent } else { BeatLevel::Normal }, "eighths"))
                .collect(),
            sound: "wood".into(),
            ..Default::default()
        }
    }

    fn levels(st: &MetronomeState) -> String {
        st.beats.iter().map(|b| b.level.as_char()).collect()
    }

    fn figures(st: &MetronomeState) -> Vec<&str> {
        st.beats.iter().map(|b| b.figure.as_str()).collect()
    }

    // ---- metronome ----

    #[test]
    fn metronome_parses_relative_bpm_and_new_knobs() {
        let r = parse_metronome_args(
            "bpm=+5 vol=60 accent_vol=85% accents=x.x. trainer=on trainer_step=2 trainer_bars=8 trainer_target=180",
        )
        .unwrap();
        assert_eq!(r.bpm, None);
        assert_eq!(r.bpm_delta, Some(5));
        assert_eq!(r.click_volume, Some(60));
        assert_eq!(r.accent_volume, Some(85));
        assert_eq!(
            r.levels,
            Some(vec![
                Some(BeatLevel::Accent),
                Some(BeatLevel::Normal),
                Some(BeatLevel::Accent),
                Some(BeatLevel::Normal)
            ])
        );
        assert_eq!(r.trainer_enabled, Some(true));
        assert_eq!(r.trainer_step, Some(2));
        assert_eq!(r.trainer_bars, Some(8));
        assert_eq!(r.trainer_target, Some(180));
        assert_eq!(parse_metronome_args("bpm=-1").unwrap().bpm_delta, Some(-1));
    }

    #[test]
    fn metronome_rejects_bad_new_knobs() {
        assert!(parse_metronome_args("vol=150").unwrap_err().contains("vol"));
        assert!(parse_metronome_args("accents=1z0").unwrap_err().contains("accents"));
        assert!(parse_metronome_args("trainer=maybe").unwrap_err().contains("trainer"));
        assert!(parse_metronome_args("trainer_step=99").unwrap_err().contains("trainer_step"));
        assert!(parse_metronome_args("save=").unwrap_err().contains("save"));
    }

    #[test]
    fn metronome_quoted_preset_names_keep_case_and_spaces() {
        assert_eq!(
            tokenize_quoted(r#"start save="Slow Blues" bpm=80"#),
            vec!["start", "save=Slow Blues", "bpm=80"]
        );
        let r = parse_metronome_args(r#"preset="Slow Blues""#).unwrap();
        assert_eq!(r.preset.as_deref(), Some("Slow Blues"));
    }

    #[test]
    fn metronome_resolve_relative_bpm_clamps() {
        let cur = MetronomeState {
            bpm: 238,
            ..Default::default()
        };
        let args = parse_metronome_args("bpm=+5").unwrap();
        let (remote, next) = resolve_metronome(&args, &cur, 1).unwrap();
        assert_eq!(remote.bpm, Some(240));
        assert_eq!(next.bpm, 240);
        assert!(remote.numerator.is_none(), "untouched fields stay None");
    }

    #[test]
    fn metronome_resolve_applies_preset_then_explicit_fields() {
        let mut cur = MetronomeState::default();
        cur.presets.push(preset("p_a", "Waltz", 3));
        let args = parse_metronome_args("preset=waltz bpm=+10").unwrap();
        let (remote, next) = resolve_metronome(&args, &cur, 1).unwrap();
        assert_eq!(next.bpm, 100);
        assert_eq!(next.numerator, 3);
        assert_eq!(next.sound, "wood");
        let beats = remote.beats.expect("preset sends the bar");
        assert_eq!(beats.len(), 3);
        assert_eq!(beats[0], Beat::new(BeatLevel::Accent, "eighths"));
        assert_eq!(remote.grouping, Some(vec![1, 1, 1]));
        assert!(resolve_metronome(&parse_metronome_args("preset=nope").unwrap(), &cur, 1).is_err());
    }

    #[test]
    fn metronome_resolve_saves_overwrites_and_deletes_presets() {
        let cur = MetronomeState::default();
        let (remote, next) =
            resolve_metronome(&parse_metronome_args("bpm=120 save=Mine").unwrap(), &cur, 42).unwrap();
        assert_eq!(next.presets.len(), 1);
        assert_eq!(next.presets[0].bpm, 120);
        assert_eq!(remote.presets.as_ref().map(|p| p.len()), Some(1));
        let id = next.presets[0].id.clone();
        // Same name (different case) overwrites in place, keeping the id.
        let (_, next2) =
            resolve_metronome(&parse_metronome_args("bpm=130 save=mine").unwrap(), &next, 43).unwrap();
        assert_eq!(next2.presets.len(), 1);
        assert_eq!(next2.presets[0].id, id);
        assert_eq!(next2.presets[0].bpm, 130);
        let (remote3, next3) =
            resolve_metronome(&parse_metronome_args(&format!("delete={id}")).unwrap(), &next2, 44)
                .unwrap();
        assert!(next3.presets.is_empty());
        assert_eq!(remote3.presets, Some(vec![]));
    }

    #[test]
    fn metronome_resolve_validates_accents_against_resulting_numerator() {
        let cur = MetronomeState::default(); // 4/4
        let err = resolve_metronome(&parse_metronome_args("accents=101").unwrap(), &cur, 1)
            .unwrap_err();
        assert!(err.contains("accents"));
        let (_, next) =
            resolve_metronome(&parse_metronome_args("sig=3/4 accents=101").unwrap(), &cur, 1)
                .unwrap();
        assert_eq!(levels(&next), "x.x");
        // Signature change alone reshapes like the tab does: 6/8 = two groups.
        let (remote, next) =
            resolve_metronome(&parse_metronome_args("sig=6/8").unwrap(), &cur, 1).unwrap();
        assert_eq!(next.grouping, vec![3, 3]);
        assert_eq!(figures(&next), ["triplet", "triplet"]);
        assert_eq!(levels(&next), "x.");
        assert_eq!(remote.beats.as_ref().map(|b| b.len()), Some(2));
        let err = resolve_metronome(&parse_metronome_args("sig=6/8 accents=100000").unwrap(), &cur, 1)
            .unwrap_err();
        assert!(err.contains("3+3"), "{err}");
    }

    #[test]
    fn metronome_resolve_merges_trainer_and_volumes() {
        let cur = MetronomeState::default();
        let (remote, next) =
            resolve_metronome(&parse_metronome_args("trainer=on vol=50").unwrap(), &cur, 1).unwrap();
        let t = remote.practice.unwrap().ramp;
        assert!(t.enabled);
        assert_eq!(t.step_bpm, cur.practice.ramp.step_bpm, "unset trainer fields preserved");
        assert!(next.practice.ramp.enabled);
        assert!(remote.timer.is_none() && remote.rhythm.is_none());
        assert!((next.click_volume - 0.5).abs() < 1e-6);
        assert_eq!(remote.click_volume, Some(0.5));
    }

    #[test]
    fn metronome_parses_bar_grammar() {
        let r = parse_metronome_args("sig=7/16 grouping=2+2+3 figures=quarter,x-xx,*,rest levels=x.m* figure=Eighths")
            .unwrap();
        assert_eq!((r.numerator, r.denominator), (Some(7), Some(16)));
        assert_eq!(r.grouping, Some(vec![2, 2, 3]));
        assert_eq!(
            r.figures,
            Some(vec![
                Some("quarter".into()),
                Some("eighth-two-sixteenths".into()),
                None,
                Some("rest".into())
            ])
        );
        assert_eq!(
            r.levels,
            Some(vec![Some(BeatLevel::Accent), Some(BeatLevel::Normal), Some(BeatLevel::Mute), None])
        );
        assert_eq!(r.figure.as_deref(), Some("eighths"));
        assert!(parse_metronome_args("figures=quarter,swing").unwrap_err().contains("swing"));
        assert!(parse_metronome_args("figure=xxxxx").is_err());
        assert!(parse_metronome_args("grouping=2+9").unwrap_err().contains("grouping"));
        assert!(parse_metronome_args("levels=xq").unwrap_err().contains("levels"));
        assert!(parse_metronome_args("sig=4/32").is_err());
    }

    #[test]
    fn metronome_resolve_bar_order_and_validation() {
        let cur = MetronomeState::default();
        let args = parse_metronome_args("sig=7/8 grouping=3+2+2 sub=2 figures=*,x-,rest levels=xm.").unwrap();
        let (remote, next) = resolve_metronome(&args, &cur, 1).unwrap();
        assert_eq!(next.grouping, vec![3, 2, 2]);
        assert_eq!(figures(&next), ["eighths", "x-", "rest"]);
        assert_eq!(levels(&next), "xm.");
        assert_eq!(remote.beats, Some(next.beats.clone()));
        assert_eq!(remote.grouping, Some(vec![3, 2, 2]));
        assert_eq!((remote.numerator, remote.denominator), (Some(7), Some(8)));
        // Grouping must fit the meter and only exists for x/8, x/16.
        assert!(resolve_metronome(&parse_metronome_args("grouping=2+2").unwrap(), &cur, 1).is_err());
        assert!(resolve_metronome(&parse_metronome_args("sig=7/8 grouping=3+3").unwrap(), &cur, 1).is_err());
        // Per-beat lists must match the card count.
        assert!(resolve_metronome(&parse_metronome_args("figures=quarter,eighths").unwrap(), &cur, 1)
            .unwrap_err()
            .contains("figures"));
        // Untouched bar → no bar fields in the payload.
        let (remote, _) = resolve_metronome(&parse_metronome_args("bpm=90").unwrap(), &cur, 1).unwrap();
        assert!(remote.beats.is_none() && remote.grouping.is_none());
    }

    #[test]
    fn metronome_preset_round_trips_the_full_bar() {
        let cur = MetronomeState::default();
        let (_, saved) = resolve_metronome(
            &parse_metronome_args("sig=7/8 figures=eighths,x-,triplet-rest-2 levels=x.m save=Odd").unwrap(),
            &cur,
            7,
        )
        .unwrap();
        let (_, back_to_four) =
            resolve_metronome(&parse_metronome_args("sig=4/4").unwrap(), &saved, 8).unwrap();
        let (remote, applied) =
            resolve_metronome(&parse_metronome_args("preset=odd").unwrap(), &back_to_four, 9).unwrap();
        assert_eq!(applied.grouping, vec![2, 2, 3]);
        assert_eq!(figures(&applied), ["eighths", "x-", "triplet-rest-2"]);
        assert_eq!(levels(&applied), "x.m");
        assert_eq!(remote.beats, Some(applied.beats.clone()));
        // And through JSON on disk.
        let json = serde_json::to_string(&applied).unwrap();
        let mut reread: MetronomeState = serde_json::from_str(&json).unwrap();
        reread.normalize();
        assert_eq!(reread, applied);
    }

    #[test]
    fn metronome_card_reflects_state_and_buttons_fit() {
        let mut st = MetronomeState::default();
        st.presets
            .push(preset("p_lzx9k2q1_ab12", "A very long preset name indeed", 4));
        st.presets.push(preset(&"x".repeat(60), "Too long id", 4));
        let text = format_metronome_card(&st, Some(true));
        assert!(text.starts_with("▶️ 100 BPM · 4/4"));
        let kb = metronome_keyboard(&st, Some(true));
        assert_fits(&kb);
        let data = all_callbacks(&kb);
        assert!(data.contains(&"refresh:metronome:stop".to_string()));
        assert!(data.contains(&"refresh:metronome:bpm=+5".to_string()));
        assert!(data.contains(&"refresh:metronome:preset=p_lzx9k2q1_ab12".to_string()));
        // Over-long preset ids are dropped rather than sent as broken buttons.
        assert!(!data.iter().any(|d| d.contains(&"x".repeat(60))));
        let idle = metronome_keyboard(&st, None);
        assert!(all_callbacks(&idle).contains(&"refresh:metronome:start".to_string()));
        // Every metronome button arg must parse back through the slash grammar.
        for d in data {
            let args = d.strip_prefix("refresh:metronome:").unwrap();
            assert!(parse_metronome_args(args).is_ok(), "unparseable button arg: {args}");
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn metronome_control_requires_at_least_one_field() {
        let err = MetronomeControl
            .invoke(&ctx(), json!({}))
            .await
            .unwrap_err();
        assert!(err.to_lowercase().contains("at least one"));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn metronome_control_rejects_partial_time_signature() {
        let err = MetronomeControl
            .invoke(&ctx(), json!({ "numerator": 6 }))
            .await
            .unwrap_err();
        assert!(err.contains("together"));
    }

    #[test]
    fn metronome_slash_args_maps_full_schema() {
        let args = json!({
            "action": "start",
            "bpm_delta": -5,
            "click_volume": 60,
            "accent_volume": 90,
            "beat_accents": [true, false, true],
            "numerator": 3,
            "denominator": 4,
            "trainer": { "enabled": true, "step_bpm": 2, "every_bars": 8, "target_bpm": 150 },
            "preset": "Slow \"Blues\"",
            "save_preset": "Mine",
        });
        let s = metronome_slash_args(&args).unwrap();
        assert!(s.starts_with("start"));
        for part in [
            "bpm=-5",
            "sig=3/4",
            "vol=60",
            "accent_vol=90",
            "accents=101",
            "trainer=on",
            "trainer_step=2",
            "trainer_bars=8",
            "trainer_target=150",
            "preset=\"Slow Blues\"",
            "save=\"Mine\"",
        ] {
            assert!(s.contains(part), "missing `{part}` in `{s}`");
        }
        assert!(metronome_slash_args(&json!({})).is_err());
        assert_eq!(metronome_slash_args(&json!({ "bpm_delta": 3 })).unwrap(), "bpm=+3");
        assert!(metronome_slash_args(&json!({ "numerator": 3 })).is_err());
    }

    #[test]
    fn metronome_slash_args_maps_bar_fields_and_parses_back() {
        let args = json!({
            "numerator": 7,
            "denominator": 8,
            "grouping": [2, 2, 3],
            "figure": "triplet",
            "beats": [
                { "level": "accent", "figure": "eighths" },
                { "level": "mute" },
                { "figure": "x-x" }
            ]
        });
        let s = metronome_slash_args(&args).unwrap();
        for part in ["sig=7/8", "grouping=2+2+3", "figure=triplet", "figures=eighths,*,x-x", "levels=xm*"] {
            assert!(s.contains(part), "missing `{part}` in `{s}`");
        }
        let (_, next) =
            resolve_metronome(&parse_metronome_args(&s).unwrap(), &MetronomeState::default(), 1).unwrap();
        assert_eq!(figures(&next), ["eighths", "triplet", "triplet-rest-2"]);
        assert_eq!(levels(&next), "xm.");
        assert!(metronome_slash_args(&json!({ "figure": "two words" })).is_err());
        assert!(metronome_slash_args(&json!({ "beats": [{ "level": "loud" }] })).is_err());
        assert!(metronome_slash_args(&json!({ "numerator": 7, "denominator": 16 })).is_ok());
    }

    // ---- phase 2: unit / timer / practice / rhythm trainer ----

    fn six_eight(unit: BpmUnit, bpm: u32) -> MetronomeState {
        let mut s = MetronomeState {
            bpm,
            bpm_unit: unit,
            numerator: 6,
            denominator: 8,
            grouping: vec![3, 3],
            beats: Vec::new(),
            ..Default::default()
        };
        s.normalize();
        s
    }

    fn resolve(args: &str, cur: &MetronomeState) -> (MetronomeRemote, MetronomeState) {
        resolve_metronome(&parse_metronome_args(args).unwrap(), cur, 1).unwrap()
    }

    #[test]
    fn parses_unit_and_timer_tokens() {
        assert_eq!(parse_metronome_args("unit=beat").unwrap().unit, Some(BpmUnit::Group));
        assert_eq!(parse_metronome_args("unit=note").unwrap().unit, Some(BpmUnit::Denominator));
        assert!(parse_metronome_args("unit=bar").unwrap_err().contains("unit"));
        let secs = |v: &str| parse_metronome_args(&format!("timer={v}")).unwrap().timer_seconds;
        assert_eq!(secs("3m"), Some(180));
        assert_eq!(secs("90s"), Some(90));
        assert_eq!(secs("1m30s"), Some(90));
        assert_eq!(secs("2:30"), Some(150));
        assert_eq!(secs("5"), Some(300), "bare number = minutes");
        assert_eq!(secs("1"), Some(60), "`1` is a minute, not `on`");
        assert_eq!(secs("1h"), Some(3600));
        assert_eq!(secs("3s"), Some(10), "clamps to 10 s");
        assert_eq!(secs("500m"), Some(7200), "clamps to 120 min");
        let r = parse_metronome_args("timer=16bars").unwrap();
        assert_eq!((r.timer_bars, r.timer_mode, r.timer_enabled), (Some(16), Some(TimerMode::Bars), Some(true)));
        assert_eq!(parse_metronome_args("timer=8b").unwrap().timer_bars, Some(8));
        assert_eq!(parse_metronome_args("timer=5000bars").unwrap().timer_bars, Some(999));
        assert_eq!(parse_metronome_args("timer=0bars").unwrap().timer_bars, Some(1));
        assert_eq!(parse_metronome_args("timer=off").unwrap().timer_enabled, Some(false));
        let r = parse_metronome_args("timer=on timer_end=chime").unwrap();
        assert_eq!((r.timer_enabled, r.timer_end), (Some(true), Some(TimerEnd::Chime)));
        assert_eq!(r.timer_seconds, None);
        assert!(parse_metronome_args("timer=soon").unwrap_err().contains("timer"));
        assert!(parse_metronome_args("timer=5x").is_err());
        assert!(parse_metronome_args("timer_end=boom").unwrap_err().contains("timer_end"));
    }

    #[test]
    fn parses_practice_tokens() {
        let r = parse_metronome_args("ramp=down step=3 bars=2 target=90 ramp_from=120 ramp_end=stop").unwrap();
        assert_eq!(r.ramp_direction, Some(RampDirection::Down));
        assert_eq!(r.trainer_enabled, Some(true), "a direction switches the ramp on");
        assert_eq!((r.trainer_step, r.trainer_bars, r.trainer_target), (Some(3), Some(2), Some(90)));
        assert_eq!(r.ramp_from, Some(Some(120)));
        assert_eq!(r.ramp_end, Some(AtTarget::Stop));
        assert_eq!(parse_metronome_args("ramp_from=current").unwrap().ramp_from, Some(None));
        assert_eq!(parse_metronome_args("ramp=off").unwrap().trainer_enabled, Some(false));
        assert_eq!(parse_metronome_args("trainer_target=400").unwrap().trainer_target, Some(400));
        assert!(parse_metronome_args("ramp=sideways").unwrap_err().contains("ramp"));
        assert!(parse_metronome_args("ramp_from=10").unwrap_err().contains("ramp_from"));
        assert!(parse_metronome_args("ramp_end=loop").unwrap_err().contains("ramp_end"));
    }

    #[test]
    fn parses_speed_trainer_time_interval_and_compact_form() {
        let r = parse_metronome_args("ramp=+5/2m:100-140").unwrap();
        assert_eq!(r.ramp_direction, Some(RampDirection::Up));
        assert_eq!((r.trainer_step, r.ramp_seconds, r.trainer_bars), (Some(5), Some(120), None));
        assert_eq!((r.ramp_from, r.trainer_target), (Some(Some(100)), Some(140)));
        assert_eq!(r.trainer_enabled, Some(true));

        let r = parse_metronome_args("ramp=-4/8bars:90").unwrap();
        assert_eq!(r.ramp_direction, Some(RampDirection::Down));
        assert_eq!((r.trainer_step, r.trainer_bars, r.trainer_target, r.ramp_from), (Some(4), Some(8), Some(90), None));
        let r = parse_metronome_args("ramp=+2/4").unwrap();
        assert_eq!((r.trainer_bars, r.trainer_target), (Some(4), None));
        let r = parse_metronome_args("ramp=+3/1:30").unwrap();
        assert_eq!(r.ramp_seconds, Some(90), "`1:30` is a duration, not a target");
        let r = parse_metronome_args("ramp=+3/1:30:80-120").unwrap();
        assert_eq!((r.ramp_seconds, r.ramp_from, r.trainer_target), (Some(90), Some(Some(80)), Some(120)));

        assert_eq!(parse_metronome_args("ramp_every=30s").unwrap().ramp_seconds, Some(30));
        assert_eq!(parse_metronome_args("ramp_every=1m30s").unwrap().ramp_seconds, Some(90));
        assert_eq!(parse_metronome_args("ramp_every=2s").unwrap().ramp_seconds, Some(RAMP_SECONDS_MIN));
        assert_eq!(parse_metronome_args("ramp_every=2h").unwrap().ramp_seconds, Some(RAMP_SECONDS_MAX));
        assert_eq!(parse_metronome_args("ramp_every=6").unwrap().trainer_bars, Some(6), "bare number = bars");
        assert_eq!(parse_metronome_args("ramp_every=8bars").unwrap().trainer_bars, Some(8));
        assert_eq!(parse_metronome_args("ramp_unit=seconds").unwrap().ramp_unit, Some(RampUnit::Seconds));

        assert!(parse_metronome_args("ramp=+5/soon").unwrap_err().contains("ramp"));
        assert!(parse_metronome_args("ramp=5/2m").unwrap_err().contains("ramp"));
        assert!(parse_metronome_args("ramp=+99/2m").unwrap_err().contains("ramp step"));
        assert!(parse_metronome_args("ramp_every=soon").unwrap_err().contains("ramp_every"));
        assert!(parse_metronome_args("ramp_unit=laps").unwrap_err().contains("ramp_unit"));

        let r = parse_metronome_args("gap=3/1 gap_downbeat=on").unwrap();
        assert_eq!((r.gap_on, r.gap_off, r.gap_enabled, r.gap_downbeat), (Some(3), Some(1), Some(true), Some(true)));
        let r = parse_metronome_args("gap=*/4").unwrap();
        assert_eq!((r.gap_on, r.gap_off), (None, Some(4)));
        assert_eq!(parse_metronome_args("gap=off").unwrap().gap_enabled, Some(false));
        assert!(parse_metronome_args("gap=0/2").unwrap_err().contains("gap"));
        assert!(parse_metronome_args("gap=2/17").unwrap_err().contains("gap"));
        assert!(parse_metronome_args("gap=2").unwrap_err().contains("gap"));

        let r = parse_metronome_args("mute=30% mute_downbeat=on").unwrap();
        assert_eq!((r.mute_percent, r.mute_enabled, r.mute_downbeat), (Some(30), Some(true), Some(true)));
        assert_eq!(parse_metronome_args("mute=45").unwrap().mute_percent, Some(45));
        assert_eq!(parse_metronome_args("mute=0").unwrap().mute_percent, Some(0));
        assert_eq!(parse_metronome_args("mute=off").unwrap().mute_enabled, Some(false));
        assert!(parse_metronome_args("mute=130%").unwrap_err().contains("mute"));
        assert!(parse_metronome_args("mute_downbeat=maybe").unwrap_err().contains("mute_downbeat"));
    }

    #[test]
    fn parses_rhythm_trainer_tokens_and_disambiguates_rhythm() {
        let r = parse_metronome_args("rhythm=on").unwrap();
        assert_eq!(r.rhythm_enabled, Some(true));
        assert!(r.figures.is_none());
        assert_eq!(parse_metronome_args("rhythm=false").unwrap().rhythm_enabled, Some(false));
        // Anything else is still the phase-1 alias of `figures=`.
        let r = parse_metronome_args("rhythm=quarter,x-xx").unwrap();
        assert!(r.rhythm_enabled.is_none());
        assert_eq!(r.figures, Some(vec![Some("quarter".into()), Some("eighth-two-sixteenths".into())]));
        assert_eq!(parse_metronome_args("rhythm=1").unwrap().figures, Some(vec![Some("quarter".into())]));
        assert!(parse_metronome_args("rhythm=maybe").unwrap_err().contains("maybe"));

        let r = parse_metronome_args("deck=3 rhythm_every=4 rhythm_click=downbeat call_response=on").unwrap();
        assert_eq!(r.rhythm_level, Some(3));
        assert!(r.rhythm_deck.is_none());
        assert_eq!(r.rhythm_every, Some(4));
        assert_eq!(r.rhythm_click, Some(RhythmClick::Downbeat));
        assert_eq!(r.call_response, Some(true));
        assert!(r.rhythm_enabled.is_none(), "deck args alone don't switch the trainer on");
        let r = parse_metronome_args("deck=quarter,eighths,xx,quarter").unwrap();
        assert_eq!(r.rhythm_deck, Some(vec!["quarter".to_string(), "eighths".to_string()]));
        assert_eq!(r.rhythm_level, Some(0));
        assert!(parse_metronome_args("deck=5").unwrap_err().contains("deck"));
        assert!(parse_metronome_args("deck=0").unwrap_err().contains("deck"));
        assert!(parse_metronome_args("deck=quarter,x-x--x").unwrap_err().contains("x-x--x"));
        assert!(parse_metronome_args("deck=swing").unwrap_err().contains("swing"));
        assert!(parse_metronome_args("rhythm_every=3").unwrap_err().contains("rhythm_every"));
        assert!(parse_metronome_args("rhythm_click=loud").unwrap_err().contains("rhythm_click"));
        assert!(parse_metronome_args("call_response=sometimes").unwrap_err().contains("call_response"));
    }

    #[test]
    fn unit_switch_keeps_the_audible_tempo() {
        let cur = six_eight(BpmUnit::Group, 120);
        let (remote, next) = resolve("unit=note", &cur);
        assert_eq!((next.bpm, next.bpm_unit), (360, BpmUnit::Denominator));
        assert_eq!((remote.bpm, remote.bpm_unit), (Some(360), Some(BpmUnit::Denominator)));
        let (_, back) = resolve("unit=beat", &next);
        assert_eq!((back.bpm, back.bpm_unit), (120, BpmUnit::Group));
        // Explicit bpm is in the new unit, clamped per meter.
        let (_, n) = resolve("unit=note bpm=300", &cur);
        assert_eq!(n.bpm, 300);
        let (_, n) = resolve("bpm=360", &cur);
        assert_eq!(n.bpm, 240, "6/8 counting groups caps at 240");
        // Meter changes go through retempo / clamp: 7/8 ♪=360 → 6/8 ♩.=120.
        let (_, seven) = resolve("sig=7/8 unit=beat bpm=360", &MetronomeState::default());
        assert_eq!(seven.bpm, 360, "7/8 counts the eighth, up to 480");
        let (remote, six) = resolve("sig=6/8", &seven);
        assert_eq!((six.bpm, remote.bpm), (120, Some(120)));
        let (_, four) = resolve("sig=4/4", &seven);
        assert_eq!(four.bpm, 240, "across denominators the number is kept, then clamped");
        let (_, sixteen) = resolve("sig=7/16 bpm=960", &MetronomeState::default());
        assert_eq!(sixteen.bpm, 960);
        // Relative change clamps per meter too.
        let (_, n) = resolve("bpm=+50", &six_eight(BpmUnit::Denominator, 450));
        assert_eq!(n.bpm, 480);
        // Untouched tempo → no bpm in the payload.
        let (remote, _) = resolve("sound=wood", &cur);
        assert!(remote.bpm.is_none() && remote.bpm_unit.is_none());
    }

    #[test]
    fn resolves_session_args_into_full_objects() {
        let cur = MetronomeState::default();
        let (remote, next) = resolve("timer=16bars timer_end=chime", &cur);
        let t = remote.timer.expect("timer sent whole");
        assert!(t.enabled);
        assert_eq!((t.mode, t.bars, t.on_end, t.seconds), (TimerMode::Bars, 16, TimerEnd::Chime, 300));
        assert_eq!(next.timer, t);
        assert!(remote.practice.is_none() && remote.rhythm.is_none());

        let (remote, next) = resolve("ramp=up step=4 bars=2 target=120 ramp_from=80 gap=2/2 mute=30%", &cur);
        let p = remote.practice.expect("practice sent whole");
        assert!(p.ramp.enabled && p.gap.enabled && p.random_mute.enabled);
        assert_eq!((p.ramp.step_bpm, p.ramp.every_bars, p.ramp.target_bpm), (4, 2, 120));
        assert_eq!(p.ramp.start_bpm, Some(80));
        assert_eq!(p.random_mute.percent, 30);
        assert_eq!(next.practice, p);
        let (_, cleared) = resolve("ramp_from=current", &next);
        assert_eq!(cleared.practice.ramp.start_bpm, None);

        // Time interval: unit follows the interval you gave; bars flip it back.
        let (_, timed) = resolve("ramp=+5/2m:100-140", &next);
        let r = &timed.practice.ramp;
        assert_eq!((r.every_unit, r.every_seconds, r.every_bars), (RampUnit::Seconds, 120, 2));
        assert_eq!((r.start_bpm, r.target_bpm, r.step_bpm), (Some(100), 140, 5));
        let (_, barred) = resolve("bars=4", &timed);
        assert_eq!((barred.practice.ramp.every_unit, barred.practice.ramp.every_seconds), (RampUnit::Bars, 120));
        let (_, unit_only) = resolve("ramp_unit=seconds", &barred);
        assert_eq!(unit_only.practice.ramp.every_unit, RampUnit::Seconds);
        let reply = format_metronome_reply(&resolve("ramp=+5/2m:100-140", &next).0, &timed);
        assert!(reply.contains("+5 / 2:00 → 140 (з 100)"), "{reply}");

        let (remote, next) = resolve("deck=2 rhythm_every=4", &cur);
        let r = remote.rhythm.expect("rhythm sent whole");
        assert!(!r.enabled, "deck args alone keep the trainer off");
        assert_eq!((r.level, r.every_bars), (2, 4));
        let reply = format_metronome_reply(&resolve("deck=2", &cur).0, &next);
        assert!(reply.contains("rhythm=on"), "{reply}");
        let (_, on) = resolve("rhythm=on deck=quarter,rest", &next);
        assert!(on.rhythm.enabled);
        assert_eq!((on.rhythm.level, on.rhythm.deck.clone()), (0, vec!["quarter".to_string(), "rest".to_string()]));

        // Legacy trainer args still drive the ramp.
        let (_, n) = resolve("trainer=on trainer_step=2 trainer_target=180", &cur);
        assert!(n.practice.ramp.enabled);
        assert_eq!((n.practice.ramp.step_bpm, n.practice.ramp.target_bpm), (2, 180));
    }

    #[test]
    fn presets_carry_unit_timer_and_practice() {
        let cur = six_eight(BpmUnit::Group, 120);
        let (_, saved) = resolve("timer=5m gap=2/2 save=Jig", &cur);
        let p = &saved.presets[0];
        assert_eq!((p.bpm, p.bpm_unit), (120, BpmUnit::Group));
        assert_eq!(p.timer.as_ref().map(|t| t.seconds), Some(300));
        assert!(p.practice.as_ref().is_some_and(|pr| pr.gap.enabled));
        let (_, plain) = resolve("save=Plain", &MetronomeState::default());
        assert!(plain.presets[0].timer.is_none() && plain.presets[0].practice.is_none());
        // Applying restores unit + session; a preset without them leaves them.
        let (_, reset) = resolve("unit=note timer=off gap=off", &saved);
        let (remote, applied) = resolve("preset=jig", &reset);
        assert_eq!((applied.bpm, applied.bpm_unit), (120, BpmUnit::Group));
        assert!(applied.timer.enabled && applied.practice.gap.enabled);
        assert_eq!(remote.bpm_unit, Some(BpmUnit::Group));
        assert!(remote.timer.is_some() && remote.practice.is_some());
        let mut with_plain = applied.clone();
        with_plain.presets.push(MetronomePreset { id: "pl".into(), name: "Plain".into(), ..preset("pl", "Plain", 4) });
        let (remote, n) = resolve("preset=plain", &with_plain);
        assert!(remote.timer.is_none() && remote.practice.is_none());
        assert!(n.timer.enabled, "preset without timer keeps the current one");
    }

    #[test]
    fn reply_and_card_mention_session_and_unit_glyph() {
        let cur = six_eight(BpmUnit::Group, 120);
        let (remote, next) = resolve("timer=5m ramp=up step=4 bars=4 target=160 gap=2/2 mute=30% rhythm=on deck=2", &cur);
        let reply = format_metronome_reply(&remote, &next);
        for part in ["таймер 5:00, стоп", "↗ +4 / 4 такти → 160", "пауза 2/2", "тиша 30%", "картки L2 кожні 2 такти"] {
            assert!(reply.contains(part), "missing `{part}` in `{reply}`");
        }
        let card = format_metronome_card(&next, Some(false));
        assert!(card.starts_with("⏹ ♩. = 120 · 6/8"), "{card}");
        for part in ["⏱ таймер 5:00", "🎯 тренер швидкості ↗", "пауза 2/2", "🃏 картки L2"] {
            assert!(card.contains(part), "missing `{part}` in `{card}`");
        }
        let (_, note) = resolve("unit=note", &cur);
        assert!(format_metronome_card(&note, None).contains("♪ = 360"));
        let (_, bars) = resolve("timer=16bars", &cur);
        assert!(format_metronome_card(&bars, None).contains("таймер 16 тактів"));
        let kb = metronome_keyboard(&next, Some(true));
        assert_fits(&kb);
        for d in all_callbacks(&kb) {
            let args = d.strip_prefix("refresh:metronome:").unwrap();
            assert!(parse_metronome_args(args).is_ok(), "unparseable button arg: {args}");
        }
        assert!(all_callbacks(&kb).contains(&"refresh:metronome:rhythm=off".to_string()));
    }

    #[test]
    fn tool_session_objects_round_trip_through_slash() {
        let args = json!({
            "bpm_unit": "denominator",
            "numerator": 6,
            "denominator": 8,
            "timer": { "enabled": true, "mode": "bars", "bars": 16, "on_end": "chime" },
            "practice": {
                "ramp": { "enabled": true, "direction": "down", "step_bpm": 3, "every_bars": 2,
                          "target_bpm": 300, "start_bpm": 400, "at_target": "stop" },
                "gap": { "enabled": true, "on_bars": 3, "off_bars": 1, "keep_downbeat": true },
                "random_mute": { "enabled": false, "percent": 40, "allow_downbeat": true }
            },
            "rhythm_trainer": { "enabled": true, "level": 3, "every_bars": 4, "click": "beats", "call_response": true }
        });
        let s = metronome_slash_args(&args).unwrap();
        for part in ["unit=note", "sig=6/8", "timer=16bars", "timer_mode=bars", "timer=on", "timer_end=chime",
                     "ramp_dir=down", "ramp_from=400", "ramp_end=stop", "gap=3/1", "gap_downbeat=on",
                     "mute=40%", "mute=off", "mute_downbeat=on", "deck=3", "rhythm_every=4",
                     "rhythm_click=beats", "call_response=on", "rhythm=on"] {
            assert!(s.contains(part), "missing `{part}` in `{s}`");
        }
        let cur = MetronomeState::default();
        let (remote, next) = resolve_metronome(&parse_metronome_args(&s).unwrap(), &cur, 1).unwrap();
        assert_eq!(next.bpm_unit, BpmUnit::Denominator);
        assert_eq!(remote.bpm_unit, Some(BpmUnit::Denominator));
        let t = &next.timer;
        assert!(t.enabled);
        assert_eq!((t.mode, t.bars, t.on_end), (TimerMode::Bars, 16, TimerEnd::Chime));
        let r = &next.practice.ramp;
        assert!(r.enabled);
        assert_eq!((r.direction, r.step_bpm, r.every_bars, r.target_bpm), (RampDirection::Down, 3, 2, 300));
        assert_eq!((r.start_bpm, r.at_target), (Some(400), AtTarget::Stop));
        let g = &next.practice.gap;
        assert!(g.enabled && g.keep_downbeat);
        assert_eq!((g.on_bars, g.off_bars), (3, 1));
        let m = &next.practice.random_mute;
        assert!(!m.enabled, "explicit enabled:false wins over the percent");
        assert_eq!((m.percent, m.allow_downbeat), (40, true));
        let rt = &next.rhythm;
        assert!(rt.enabled && rt.call_response);
        assert_eq!((rt.level, rt.every_bars, rt.click), (3, 4, RhythmClick::Beats));

        // Custom deck + null start, and the legacy trainer object.
        let s = metronome_slash_args(&json!({
            "practice": { "ramp": { "start_bpm": null } },
            "rhythm_trainer": { "deck": ["quarter", "triplet"], "level": 0 },
            "trainer": { "enabled": true, "target_bpm": 180 }
        }))
        .unwrap();
        let (_, n) = resolve(&s, &cur);
        assert_eq!(n.practice.ramp.start_bpm, None);
        assert_eq!((n.rhythm.level, n.rhythm.deck.clone()), (0, vec!["quarter".to_string(), "triplet".to_string()]));
        assert!(n.practice.ramp.enabled);
        assert_eq!(n.practice.ramp.target_bpm, 180);
        // Speed trainer on a time interval.
        let s = metronome_slash_args(&json!({
            "practice": { "ramp": { "enabled": true, "every_unit": "seconds", "every_seconds": 120,
                                    "start_bpm": 100, "target_bpm": 140, "step_bpm": 5 } }
        }))
        .unwrap();
        assert!(s.contains("ramp_every=120s") && s.contains("ramp_unit=seconds"), "{s}");
        let (_, n) = resolve(&s, &cur);
        let r = &n.practice.ramp;
        assert_eq!((r.every_unit, r.every_seconds, r.start_bpm, r.target_bpm), (RampUnit::Seconds, 120, Some(100), 140));
        let (_, n) = resolve(&metronome_slash_args(&json!({ "practice": { "ramp": { "every_seconds": 45 } } })).unwrap(), &cur);
        assert_eq!((n.practice.ramp.every_unit, n.practice.ramp.every_seconds), (RampUnit::Seconds, 45), "seconds alone picks the unit");
        // Timer seconds only → enables in time mode.
        let s = metronome_slash_args(&json!({ "timer": { "seconds": 300 } })).unwrap();
        assert_eq!(s, "timer=300s");
        let (_, n) = resolve(&s, &cur);
        assert!(n.timer.enabled && n.timer.mode == TimerMode::Time && n.timer.seconds == 300);
        // Bad values are rejected.
        assert!(metronome_slash_args(&json!({ "bpm_unit": "bar" })).is_err());
        assert!(metronome_slash_args(&json!({ "rhythm_trainer": { "deck": ["a b"] } })).is_err());
        assert!(metronome_slash_args(&json!({ "timer": { "mode": "lap s" } })).is_err());
        assert!(parse_metronome_args(&metronome_slash_args(&json!({ "timer": { "on_end": "boom" } })).unwrap()).is_err());
    }

    #[test]
    fn master_volume_grammar_resolve_and_card() {
        let r = parse_metronome_args("master=40 vol=60").unwrap();
        assert_eq!((r.master_volume, r.click_volume), (Some(40), Some(60)), "vol= stays the click level");
        assert_eq!(parse_metronome_args("master=40%").unwrap().master_volume, Some(40));
        let r = parse_metronome_args("volume=80%").unwrap();
        assert_eq!((r.master_volume, r.click_volume), (Some(80), None), "volume= is now the master level");
        assert_eq!(parse_metronome_args("click_vol=30").unwrap().click_volume, Some(30));
        assert!(parse_metronome_args("master=101").unwrap_err().contains("master"));
        assert!(parse_metronome_args("volume=loud").unwrap_err().contains("master"));

        let cur = MetronomeState::default();
        let (remote, next) = resolve("master=80", &cur);
        assert!((next.master_volume - 0.8).abs() < 1e-6);
        assert_eq!(remote.master_volume, Some(0.8));
        assert!(remote.click_volume.is_none());
        assert!(format_metronome_reply(&remote, &next).contains("гучність 80%"));
        let (remote, muted) = resolve("master=0", &next);
        assert!(format_metronome_reply(&remote, &muted).contains("гучність 0% (без звуку)"));
        assert!(format_metronome_card(&muted, None).contains("гучність 0% (без звуку)"));
        let (remote, _) = resolve("bpm=90", &cur);
        assert!(remote.master_volume.is_none(), "untouched master is not sent");

        // Presets neither store nor restore it.
        let (_, saved) = resolve("master=30 save=Quiet", &cur);
        let (_, loud) = resolve("master=90", &saved);
        let (remote, applied) = resolve("preset=quiet", &loud);
        assert!((applied.master_volume - 0.9).abs() < 1e-6);
        assert!(remote.master_volume.is_none());

        // Card buttons step by 10, clamped, and parse back.
        let kb = metronome_keyboard(&muted, None);
        let data = all_callbacks(&kb);
        assert!(data.contains(&"refresh:metronome:master=0".to_string()));
        assert!(data.contains(&"refresh:metronome:master=10".to_string()));
        let full = metronome_keyboard(&cur, None);
        assert!(all_callbacks(&full).contains(&"refresh:metronome:master=100".to_string()));
        assert!(all_callbacks(&full).contains(&"refresh:metronome:master=90".to_string()));

        let s = metronome_slash_args(&json!({ "master_volume": 120, "click_volume": 50 })).unwrap();
        assert!(s.contains("master=100") && s.contains("vol=50"), "{s}");
    }
}
