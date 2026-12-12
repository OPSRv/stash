//! Lifecycle of the take editor's background work: a deleted take stops its
//! render, freezes and plugin-window host; quitting the app stops them all;
//! start-up sweeps what a crash / force-quit left half-written.

use std::path::Path;
use std::time::Duration;

use tauri::{AppHandle, Manager};

use super::commands::RecorderState;

/// Take `id` is being deleted: cancel its render and track freezes (a
/// freeze finishing later would recreate its cache dir) and drop its
/// plugin-window host without saving into a timeline that is going away.
pub fn on_take_deleted(app: &AppHandle, id: &str) {
    if let Some(st) = app.try_state::<RecorderState>() {
        let _ = super::render::cancel(&st, id);
    }
    cancel_freezes(app, Some(id));
    super::track_fx_edit::discard(app, Some(id));
}

/// The app quits: save open plugin windows into their timeline (bounded),
/// then kill every render, freeze and host child. Blocking.
pub fn shutdown(app: &AppHandle) {
    if let Some(st) = app.try_state::<RecorderState>() {
        let jobs: Vec<_> = st.renders.lock().map(|r| r.values().cloned().collect()).unwrap_or_default();
        for j in jobs {
            j.cancel();
        }
    }
    cancel_freezes(app, None);
    let app2 = app.clone();
    let _ = tauri::async_runtime::block_on(async move {
        tokio::time::timeout(Duration::from_secs(3), super::track_fx_edit::close(&app2, None)).await
    });
    super::track_fx_edit::discard(app, None);
}

fn cancel_freezes(app: &AppHandle, take: Option<&str>) {
    let Some(st) = app.try_state::<super::track_fx::TrackFxState>() else { return };
    let Ok(running) = st.running.lock() else { return };
    for ((t, _), r) in running.iter() {
        if take.is_none_or(|k| k == t) {
            r.job.cancel();
        }
    }
}

/// Is `name` a leftover temp file of an interrupted render / freeze?
/// Renders write `<id>.render.<ext>`; freezes `<track>-….wav.part` and
/// `.work-<track>-<nonce>/` dirs.
pub fn is_leftover(name: &str, is_dir: bool) -> bool {
    if is_dir {
        return name.starts_with(".work-");
    }
    name.ends_with(".part") || name.split('.').nth(1) == Some("render") && name.split('.').count() == 3
}

/// Remove leftovers under the recorder dir (render temps) and the freeze
/// cache (one level per take). Run at start-up, before anything renders.
pub fn sweep_leftovers(audio_dir: &Path) -> usize {
    let mut n = 0;
    let mut sweep = |dir: &Path| {
        for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            let p = e.path();
            let (name, is_dir) = (e.file_name().to_string_lossy().into_owned(), p.is_dir());
            if !is_leftover(&name, is_dir) {
                continue;
            }
            let gone = if is_dir { std::fs::remove_dir_all(&p) } else { std::fs::remove_file(&p) };
            n += usize::from(gone.is_ok());
        }
    };
    sweep(audio_dir);
    for take in std::fs::read_dir(audio_dir.join("fxcache")).into_iter().flatten().flatten() {
        if take.path().is_dir() {
            sweep(&take.path());
        }
    }
    n
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn leftovers_are_only_temp_outputs() {
        assert!(is_leftover("rec-1.render.mp4", false));
        assert!(is_leftover("a1-abc.wav.part", false));
        assert!(is_leftover(".work-a1-1f", true));
        assert!(!is_leftover("rec-1.mp4", false));
        assert!(!is_leftover("rec-1.render.mp4", true));
        assert!(!is_leftover("my.render.take.mp4", false));
        assert!(!is_leftover(".work-a1-1f", false));
    }

    #[test]
    fn sweep_removes_leftovers_and_keeps_takes() {
        let dir = std::env::temp_dir().join(format!("stash-sweep-{}", std::process::id()));
        let cache = dir.join("fxcache").join("rec-1");
        std::fs::create_dir_all(cache.join(".work-a1-9")).unwrap();
        for f in [dir.join("rec-1.mp4"), dir.join("rec-2.render.m4a"), cache.join("a1-k.wav"), cache.join("a1-k.wav.part")] {
            std::fs::write(f, b"x").unwrap();
        }
        assert_eq!(sweep_leftovers(&dir), 3);
        assert!(dir.join("rec-1.mp4").is_file() && cache.join("a1-k.wav").is_file());
        assert!(!cache.join(".work-a1-9").exists() && !dir.join("rec-2.render.m4a").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
