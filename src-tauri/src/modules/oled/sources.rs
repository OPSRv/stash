//! Gathers `screen::Inputs` from the rest of the app — read-only.
//!
//! - Pomodoro: the managed `Arc<PomodoroState>` engine snapshot (same
//!   path `telegram/agent_util::format_pomodoro_status` uses).
//! - Music: the tray's YT-Music snapshot (`tray::read_music_snapshot`,
//!   same path the `/music` agent uses).
//! - Metronome / Drums: their audio engines live in the webview, so the
//!   shells broadcast `metronome:status` / `drums:status` on transport
//!   changes and `driver::init` caches them in `OledState`.
//! - System: CPU via one Mach call; RAM + battery via the system
//!   module's dashboard helpers, sampled every `SYS_REFRESH`.

use std::sync::Arc;
use std::time::{Duration, Instant};

use tauri::Manager;

use super::screen::{
    ClockView, DrumsView, Inputs, MetronomeView, MusicView, PomodoroView, SysView,
};
use super::state::OledState;

/// RAM/battery shell out (`vm_stat`, `pmset`), so keep them coarse.
const SYS_REFRESH: Duration = Duration::from_secs(10);

pub fn gather(app: &tauri::AppHandle, state: &OledState, sys: SysView) -> Inputs {
    Inputs {
        pomodoro: pomodoro(app),
        metronome: state
            .metronome
            .lock()
            .unwrap()
            .as_ref()
            .filter(|m| m.playing)
            .map(|m| MetronomeView {
                bpm: m.bpm,
                numerator: m.numerator,
                denominator: m.denominator,
            }),
        drums: state
            .drums
            .lock()
            .unwrap()
            .as_ref()
            .filter(|d| d.playing)
            .map(|d| DrumsView {
                bpm: d.bpm,
                preset: d.preset.clone(),
            }),
        music: music(app),
        clock: local_clock(),
        sys,
    }
}

fn pomodoro(app: &tauri::AppHandle) -> Option<PomodoroView> {
    use crate::modules::pomodoro::engine::{posture_label, SessionStatus};
    use crate::modules::pomodoro::state::PomodoroState;
    let state = app.try_state::<Arc<PomodoroState>>()?;
    let snap = state.core.lock().ok()?.snapshot();
    let paused = match snap.status {
        SessionStatus::Idle => return None,
        SessionStatus::Running => false,
        SessionStatus::Paused => true,
    };
    let block = snap.blocks.get(snap.current_idx);
    let label = block
        .map(|b| {
            if b.name.trim().is_empty() {
                posture_label(b.posture).to_string()
            } else {
                b.name.clone()
            }
        })
        .unwrap_or_default();
    Some(PomodoroView {
        paused,
        label,
        remaining_ms: snap.remaining_ms,
        block_ms: block.map(|b| b.duration_sec as i64 * 1000).unwrap_or(0),
    })
}

fn music(app: &tauri::AppHandle) -> Option<MusicView> {
    let tray = app.try_state::<Arc<crate::tray::TrayState>>()?;
    let snap = crate::tray::read_music_snapshot(&tray);
    (snap.playing && !snap.title.trim().is_empty()).then(|| MusicView {
        title: snap.title,
        artist: snap.artist,
    })
}

fn local_clock() -> ClockView {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as libc::time_t)
        .unwrap_or(0);
    // SAFETY: `localtime_r` writes into the caller-owned `tm` only.
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    let ok = unsafe { !libc::localtime_r(&now, &mut tm).is_null() };
    if !ok {
        return ClockView::default();
    }
    ClockView {
        hour: tm.tm_hour as u8,
        minute: tm.tm_min as u8,
        weekday: tm.tm_wday as u8,
    }
}

/// Cached, rate-limited system stats for the idle screen.
pub struct SysSampler {
    cpu: CpuTicks,
    last: SysView,
    refreshed_at: Option<Instant>,
}

impl SysSampler {
    pub fn new() -> Self {
        Self {
            cpu: CpuTicks::default(),
            last: SysView::default(),
            refreshed_at: None,
        }
    }

    /// Refresh at most every `SYS_REFRESH`; returns the cached view.
    pub async fn sample(&mut self) -> SysView {
        let due = self
            .refreshed_at
            .map(|t| t.elapsed() >= SYS_REFRESH)
            .unwrap_or(true);
        if due {
            self.refreshed_at = Some(Instant::now());
            let cpu = self.cpu.sample();
            let (ram, bat, charging) = tauri::async_runtime::spawn_blocking(|| {
                use crate::modules::system::dashboard::{battery_state, memory_stats};
                let (_, _, pressure) = memory_stats();
                let (bat, charging) = battery_state();
                (pressure, bat, charging)
            })
            .await
            .unwrap_or((0.0, None, None));
            self.last = SysView {
                cpu_percent: cpu,
                ram_percent: (ram > 0.0).then(|| ram.round().clamp(0.0, 100.0) as u8),
                battery_percent: bat.map(|b| b.round().clamp(0.0, 100.0) as u8),
                charging,
            };
        }
        self.last
    }
}

/// Aggregate CPU load from `host_statistics(HOST_CPU_LOAD_INFO)` deltas.
/// First call only primes the counters (returns `None`).
#[derive(Default)]
struct CpuTicks {
    prev: Option<[u64; 4]>,
}

impl CpuTicks {
    fn sample(&mut self) -> Option<u8> {
        let now = read_cpu_ticks()?;
        let prev = self.prev.replace(now)?;
        cpu_percent(prev, now)
    }
}

/// `[user, system, idle, nice]` tick deltas → busy percent.
fn cpu_percent(prev: [u64; 4], now: [u64; 4]) -> Option<u8> {
    let d: Vec<u64> = (0..4).map(|i| now[i].saturating_sub(prev[i])).collect();
    let total: u64 = d.iter().sum();
    if total == 0 {
        return None;
    }
    let idle = d[libc::CPU_STATE_IDLE as usize];
    Some((((total - idle) as f64 / total as f64) * 100.0).round() as u8)
}

#[cfg(target_os = "macos")]
#[allow(deprecated)] // libc points at the `mach2` crate; not worth a new dep.
fn read_cpu_ticks() -> Option<[u64; 4]> {
    use std::sync::OnceLock;
    // One host port for the process lifetime — `mach_host_self` adds a
    // send right on every call.
    static HOST: OnceLock<libc::mach_port_t> = OnceLock::new();
    let host = *HOST.get_or_init(|| unsafe { libc::mach_host_self() });
    let mut info = libc::host_cpu_load_info {
        cpu_ticks: [0; libc::CPU_STATE_MAX as usize],
    };
    let mut count = libc::HOST_CPU_LOAD_INFO_COUNT;
    // SAFETY: `info` is exactly HOST_CPU_LOAD_INFO_COUNT integers.
    let kr = unsafe {
        libc::host_statistics(
            host,
            libc::HOST_CPU_LOAD_INFO,
            &mut info as *mut _ as libc::host_info_t,
            &mut count,
        )
    };
    if kr != 0 {
        return None;
    }
    let t = info.cpu_ticks;
    Some([t[0] as u64, t[1] as u64, t[2] as u64, t[3] as u64])
}

#[cfg(not(target_os = "macos"))]
fn read_cpu_ticks() -> Option<[u64; 4]> {
    None
}

#[cfg(test)]
mod tests {
    use super::cpu_percent;

    #[test]
    fn cpu_percent_from_tick_deltas() {
        // 30 user + 10 sys + 60 idle + 0 nice → 40% busy.
        assert_eq!(
            cpu_percent([100, 50, 1000, 0], [130, 60, 1060, 0]),
            Some(40)
        );
        assert_eq!(cpu_percent([1, 1, 1, 1], [1, 1, 1, 1]), None);
    }
}
