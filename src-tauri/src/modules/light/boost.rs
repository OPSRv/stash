//! Boost — temporarily drive a lit display's own backlight to max.
//!
//! The original brightness of every boosted display is remembered in memory
//! *and* in `light_boost.json` before the first write, so it comes back on:
//! light off / boost off / display deselected (`sync`), app exit
//! (`light::shutdown`), a panic (`light::init`'s hook) and — for a hard kill
//! or power loss — on the next launch (`BoostKeeper::new`).
//!
//! Displays DisplayServices can't drive (most externals) are skipped by the
//! caller; a failed write here is simply not recorded.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use crate::platform::displays;

const BOOST_LEVEL: f32 = 1.0;

pub struct BoostKeeper {
    path: PathBuf,
    /// display id → brightness before the boost.
    saved: Mutex<HashMap<u32, f32>>,
}

/// Which displays to boost (not boosted yet) and which to restore (boosted
/// but no longer wanted). Both sorted for deterministic order.
pub fn plan(boosted: &[u32], wanted: &[u32]) -> (Vec<u32>, Vec<u32>) {
    let mut add: Vec<u32> = wanted.iter().filter(|id| !boosted.contains(id)).copied().collect();
    let mut drop: Vec<u32> = boosted.iter().filter(|id| !wanted.contains(id)).copied().collect();
    add.sort_unstable();
    add.dedup();
    drop.sort_unstable();
    (add, drop)
}

fn read_file(path: &Path) -> HashMap<u32, f32> {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

/// Restore every display recorded in `path` and delete it. Used at launch
/// (previous run died boosted) and from the panic hook.
pub fn restore_from_file(path: &Path) {
    let saved = read_file(path);
    for (id, value) in &saved {
        displays::set_brightness(*id, *value);
    }
    if !saved.is_empty() || path.exists() {
        let _ = std::fs::remove_file(path);
    }
}

impl BoostKeeper {
    pub fn new(path: PathBuf) -> Self {
        if path.exists() {
            tracing::info!("light: restoring display brightness left boosted by the last run");
            restore_from_file(&path);
        }
        Self { path, saved: Mutex::new(HashMap::new()) }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    fn persist(&self, saved: &HashMap<u32, f32>) {
        if saved.is_empty() {
            let _ = std::fs::remove_file(&self.path);
        } else if let Ok(json) = serde_json::to_string(saved) {
            let _ = std::fs::write(&self.path, json);
        }
    }

    /// Boost exactly `wanted`; restore everything else this keeper boosted.
    pub fn sync(&self, wanted: &[u32]) {
        let mut saved = self.saved.lock().unwrap();
        let boosted: Vec<u32> = saved.keys().copied().collect();
        let (add, drop) = plan(&boosted, wanted);
        if add.is_empty() && drop.is_empty() {
            return;
        }
        for id in drop {
            if let Some(v) = saved.remove(&id) {
                displays::set_brightness(id, v);
            }
        }
        for id in add {
            let Some(original) = displays::get_brightness(id) else { continue };
            // Record (and persist) before writing, so a crash between the
            // two still finds the original.
            saved.insert(id, original);
            self.persist(&saved);
            if !displays::set_brightness(id, BOOST_LEVEL) {
                saved.remove(&id);
            }
        }
        self.persist(&saved);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plan_boosts_new_and_restores_dropped() {
        assert_eq!(plan(&[], &[2, 1]), (vec![1, 2], vec![]));
        assert_eq!(plan(&[1, 2], &[2, 3]), (vec![3], vec![1]));
        assert_eq!(plan(&[1], &[]), (vec![], vec![1]));
        assert_eq!(plan(&[1], &[1, 1]), (vec![], vec![]));
    }

    #[test]
    fn crash_file_is_consumed() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("light_boost.json");
        // Display id 0 is never a real display: set_brightness is a no-op.
        std::fs::write(&path, r#"{"0":0.4}"#).unwrap();
        assert_eq!(read_file(&path).get(&0), Some(&0.4));
        let keeper = BoostKeeper::new(path.clone());
        assert!(!path.exists());
        keeper.sync(&[]);
        assert!(!path.exists());
    }
}
