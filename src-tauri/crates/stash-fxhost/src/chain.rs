//! The realtime side of the plugin chain: what the audio callback runs.
//!
//! Each loaded plugin has two halves: a UI-thread half (owned by the
//! controller — state, params, editor) and an [`RtProc`] that lives inside
//! [`RtChain`] and is only touched by the audio thread. The controller swaps
//! the whole chain under a mutex the audio callback only ever `try_lock`s, so a
//! reorder never blocks audio.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

/// Largest block handed to a plugin in one `process` call. Bigger device
/// buffers are split.
pub const MAX_BLOCK: usize = 4096;

/// How a plugin is driven. `Realtime` is the live engine; `Offline` is the
/// `--render` file mode (faster than realtime, transport playing).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ProcessMode {
    #[default]
    Realtime,
    Offline,
}

pub trait RtProc: Send {
    /// Process `l`/`r` in place (`l.len() == r.len() <= MAX_BLOCK`).
    fn process(&mut self, l: &mut [f32], r: &mut [f32]);
    fn set_sample_rate(&mut self, _sr: f64) {}
}

pub struct RtSlot {
    pub key: String,
    pub bypass: Arc<AtomicBool>,
    pub proc: Box<dyn RtProc>,
}

#[derive(Default)]
pub struct RtChain {
    pub slots: Vec<RtSlot>,
    pub sample_rate: f64,
}

impl RtChain {
    pub fn process(&mut self, l: &mut [f32], r: &mut [f32]) {
        let mut off = 0;
        let n = l.len().min(r.len());
        while off < n {
            let end = (off + MAX_BLOCK).min(n);
            for s in &mut self.slots {
                if !s.bypass.load(Ordering::Relaxed) {
                    s.proc.process(&mut l[off..end], &mut r[off..end]);
                }
            }
            off = end;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Gain(f32);
    impl RtProc for Gain {
        fn process(&mut self, l: &mut [f32], r: &mut [f32]) {
            l.iter_mut().chain(r.iter_mut()).for_each(|s| *s *= self.0);
        }
    }

    fn slot(key: &str, g: f32) -> RtSlot {
        RtSlot {
            key: key.into(),
            bypass: Arc::new(AtomicBool::new(false)),
            proc: Box::new(Gain(g)),
        }
    }

    #[test]
    fn runs_slots_in_order_and_honours_bypass() {
        let mut c = RtChain::default();
        c.slots.push(slot("a", 2.0));
        c.slots.push(slot("b", 3.0));
        let mut l = vec![1.0; 10_000];
        let mut r = vec![1.0; 10_000];
        c.process(&mut l, &mut r);
        assert!(l.iter().chain(r.iter()).all(|s| *s == 6.0));
        c.slots[1].bypass.store(true, Ordering::Relaxed);
        c.process(&mut l, &mut r);
        assert_eq!(l[9_999], 12.0);
    }
}
