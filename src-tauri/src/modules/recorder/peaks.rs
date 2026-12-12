//! Multi-resolution peaks for zoomed-in waveform lanes.
//!
//! The overview (`tracks::waveform`) is one absolute peak per ~10 ms — fine
//! until a lane is zoomed past a pixel per bin. For that each decoded file
//! also gets a pyramid: min / max per bucket at several bucket sizes
//! ([`LEVELS`] samples at [`tracks::WAVE_RATE`]), cached next to the overview
//! as `<id>.<tag>.<key>.v<VERSION>.pyr`. The editor asks for the visible
//! source range at its zoom ([`recorder_peaks_range`]); the coarsest level
//! that still gives a bucket per device pixel answers, read straight from
//! the file (seek + read — a long take never loads whole).
//!
//! File: `SPYR` · version u8 · 3 × 0 · rate u32 · level count u32 ·
//! (samples-per-bucket u32 · bucket count u32) per level · the levels'
//! buckets in order, each `[min i8, max i8]`. Little-endian.

use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use tauri::State;

use super::commands::RecorderState;
use super::tracks::{self, WAVE_RATE};

/// Bumped when the file layout changes: older files simply miss.
pub const VERSION: u8 = 1;
/// Samples per bucket of each level, finest first (2 / 8 / 32 / 128 ms).
pub const LEVELS: [u32; 4] = [16, 64, 256, 1024];
const MAGIC: &[u8; 4] = b"SPYR";
/// Most buckets one request returns.
pub const MAX_BUCKETS: u32 = 16_384;

/// One level: min / max pairs.
#[derive(Debug, Clone, PartialEq)]
pub struct Level {
    pub spb: u32,
    pub buckets: Vec<[i8; 2]>,
}

fn q(v: i16, up: bool) -> i8 {
    // Round outwards so a quiet transient never vanishes.
    let s = v as i32;
    let r = if up { (s + 255).div_euclid(256) } else { s.div_euclid(256) };
    r.clamp(-128, 127) as i8
}

/// Build every level of [`LEVELS`] from mono samples.
pub fn build(samples: &[i16]) -> Vec<Level> {
    let mut out: Vec<Level> = Vec::with_capacity(LEVELS.len());
    for &spb in &LEVELS {
        let buckets = match out.last() {
            // Coarser levels fold the previous one (min of mins, max of maxes).
            Some(prev) => {
                let k = (spb / prev.spb) as usize;
                prev.buckets
                    .chunks(k)
                    .map(|c| c.iter().fold([i8::MAX, i8::MIN], |a, b| [a[0].min(b[0]), a[1].max(b[1])]))
                    .collect()
            }
            None => samples
                .chunks(spb as usize)
                .map(|c| {
                    let (lo, hi) = c.iter().fold((i16::MAX, i16::MIN), |(lo, hi), &s| (lo.min(s), hi.max(s)));
                    [q(lo, false), q(hi, true)]
                })
                .collect(),
        };
        out.push(Level { spb, buckets });
    }
    out
}

/// The level for a lane drawing `px_per_s` device pixels per second of
/// source: the coarsest whose bucket is no wider than a pixel (the finest
/// when even that is wider).
pub fn pick_level(levels: &[u32], rate: u32, px_per_s: f64) -> usize {
    if !(px_per_s.is_finite() && px_per_s > 0.0) {
        return levels.len().saturating_sub(1);
    }
    let max_spb = rate as f64 / px_per_s;
    levels.iter().rposition(|&spb| spb as f64 <= max_spb).unwrap_or(0)
}

pub fn encode(levels: &[Level], rate: u32) -> Vec<u8> {
    let mut v = Vec::with_capacity(16 + levels.iter().map(|l| 8 + l.buckets.len() * 2).sum::<usize>());
    v.extend_from_slice(MAGIC);
    v.extend_from_slice(&[VERSION, 0, 0, 0]);
    v.extend_from_slice(&rate.to_le_bytes());
    v.extend_from_slice(&(levels.len() as u32).to_le_bytes());
    for l in levels {
        v.extend_from_slice(&l.spb.to_le_bytes());
        v.extend_from_slice(&(l.buckets.len() as u32).to_le_bytes());
    }
    for l in levels {
        v.extend(l.buckets.iter().flat_map(|b| [b[0] as u8, b[1] as u8]));
    }
    v
}

/// The file's header: rate and `(spb, count, byte offset)` per level.
#[derive(Debug, Clone, PartialEq)]
pub struct Header {
    pub rate: u32,
    pub levels: Vec<(u32, u32, u64)>,
}

fn u32_at(b: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_le_bytes(b.get(at..at + 4)?.try_into().ok()?))
}

pub fn read_header(r: &mut impl Read) -> Option<Header> {
    let mut head = [0u8; 16];
    r.read_exact(&mut head).ok()?;
    if &head[..4] != MAGIC || head[4] != VERSION {
        return None;
    }
    let rate = u32_at(&head, 8)?;
    let n = u32_at(&head, 12)? as usize;
    if n == 0 || n > 16 {
        return None;
    }
    let mut table = vec![0u8; n * 8];
    r.read_exact(&mut table).ok()?;
    let mut offset = 16 + table.len() as u64;
    let mut levels = Vec::with_capacity(n);
    for i in 0..n {
        let (spb, count) = (u32_at(&table, i * 8)?, u32_at(&table, i * 8 + 4)?);
        levels.push((spb, count, offset));
        offset += count as u64 * 2;
    }
    Some(Header { rate, levels })
}

/// The answer to a range request: buckets `first ..` of the level with
/// `spb` samples per bucket, `[min, max]` interleaved.
#[derive(Debug, Clone, PartialEq)]
pub struct Slice {
    pub spb: u32,
    pub rate: u32,
    pub first: u32,
    pub data: Vec<u8>,
}

impl Slice {
    /// Wire form: spb · rate · first (u32 LE) · data.
    pub fn to_bytes(&self) -> Vec<u8> {
        let mut v = Vec::with_capacity(12 + self.data.len());
        for x in [self.spb, self.rate, self.first] {
            v.extend_from_slice(&x.to_le_bytes());
        }
        v.extend_from_slice(&self.data);
        v
    }
}

/// Read source seconds `from_s ..= to_s` at the level for `px_per_s`.
pub fn read_range(r: &mut (impl Read + Seek), px_per_s: f64, from_s: f64, to_s: f64) -> Option<Slice> {
    let h = read_header(r)?;
    let spbs: Vec<u32> = h.levels.iter().map(|l| l.0).collect();
    let (spb, count, offset) = h.levels[pick_level(&spbs, h.rate, px_per_s)];
    let per_s = h.rate as f64 / spb as f64;
    let first = ((from_s.max(0.0) * per_s).floor() as u64).min(count as u64) as u32;
    let last = ((to_s.max(0.0) * per_s).ceil() as u64).min(count as u64) as u32;
    let n = last.saturating_sub(first).min(MAX_BUCKETS);
    let mut data = vec![0u8; n as usize * 2];
    r.seek(SeekFrom::Start(offset + first as u64 * 2)).ok()?;
    r.read_exact(&mut data).ok()?;
    Some(Slice { spb, rate: h.rate, first, data })
}

/// Pyramid file name for the overview cache `<id>.<tag>.<key>`.
pub fn file_name(id: &str, tag: &str, key: &str) -> String {
    format!("{id}.{tag}.{key}.v{VERSION}.pyr")
}

/// Write the pyramid of freshly decoded `samples`. Best effort.
pub fn store(dir: &Path, name: &str, samples: &[i16]) {
    let _ = std::fs::create_dir_all(dir);
    let tmp = dir.join(format!("{name}.part"));
    if std::fs::write(&tmp, encode(&build(samples), WAVE_RATE)).is_ok() {
        let _ = std::fs::rename(&tmp, dir.join(name));
    } else {
        let _ = std::fs::remove_file(&tmp);
    }
}

/// A pyramid name from the editor → its path, or `None` when it isn't one
/// (no separators, the right suffix, inside the cache dir).
pub fn resolve(audio_dir: &Path, name: &str) -> Option<PathBuf> {
    let ok = name.ends_with(&format!(".v{VERSION}.pyr"))
        && !name.contains(['/', '\\'])
        && !name.starts_with('.')
        && !name.contains("..");
    ok.then(|| tracks::cache_dir(audio_dir).join(name))
}

/// JS: `invoke('recorder_peaks_range', { file, pxPerS, fromS, toS })` →
/// ArrayBuffer `spb · rate · first · [min, max]…` (see [`Slice::to_bytes`]).
#[tauri::command]
pub async fn recorder_peaks_range(
    state: State<'_, RecorderState>,
    file: String,
    px_per_s: f64,
    from_s: f64,
    to_s: f64,
) -> Result<tauri::ipc::Response, String> {
    let path = resolve(&state.audio_dir, &file).ok_or("not a peaks file")?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut f = std::fs::File::open(&path).map_err(|e| format!("peaks: {e}"))?;
        read_range(&mut f, px_per_s, from_s, to_s).map(|s| tauri::ipc::Response::new(s.to_bytes())).ok_or_else(|| "peaks file unreadable".into())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn levels_fold_min_and_max() {
        // 64 samples: a spike of +32767 at 5, a dip of −32768 at 40.
        let mut s = vec![0i16; 64];
        s[5] = i16::MAX;
        s[40] = i16::MIN;
        s[17] = 300; // quiet: rounds outwards, never to 0
        let lv = build(&s);
        assert_eq!(lv.iter().map(|l| l.spb).collect::<Vec<_>>(), LEVELS);
        assert_eq!(lv[0].buckets, vec![[0, 127], [0, 2], [-128, 0], [0, 0]]);
        assert_eq!(lv[1].buckets, vec![[-128, 127]], "the next level folds 4 buckets");
        assert_eq!(lv[3].buckets.len(), 1, "a partial last bucket still counts");
        assert!(build(&[]).iter().all(|l| l.buckets.is_empty()));
    }

    #[test]
    fn picks_the_coarsest_level_with_a_bucket_per_pixel() {
        let r = WAVE_RATE; // 8000: buckets of 2 / 8 / 32 / 128 ms
        assert_eq!(pick_level(&LEVELS, r, 500.0), 0, "2 ms per px");
        assert_eq!(pick_level(&LEVELS, r, 2000.0), 0, "finer than the finest → the finest");
        assert_eq!(pick_level(&LEVELS, r, 125.0), 1, "8 ms per px");
        assert_eq!(pick_level(&LEVELS, r, 100.0), 1, "10 ms per px → 8 ms buckets");
        assert_eq!(pick_level(&LEVELS, r, 31.25), 2);
        assert_eq!(pick_level(&LEVELS, r, 1.0), 3, "zoomed far out → the coarsest");
        assert_eq!(pick_level(&LEVELS, r, 0.0), 3);
        assert_eq!(pick_level(&LEVELS, r, f64::NAN), 3);
    }

    #[test]
    fn range_reads_seek_into_the_right_level() {
        let s: Vec<i16> = (0..8000 * 4).map(|i| ((i % 800) as i16 - 400) * 64).collect();
        let lv = build(&s);
        let bytes = encode(&lv, WAVE_RATE);
        let h = read_header(&mut Cursor::new(&bytes)).unwrap();
        assert_eq!(h.rate, WAVE_RATE);
        assert_eq!(h.levels.iter().map(|l| (l.0, l.1)).collect::<Vec<_>>(), lv.iter().map(|l| (l.spb, l.buckets.len() as u32)).collect::<Vec<_>>());
        // 1 s → 2 s at 125 px/s: level 1 (64 spb = 8 ms), buckets 125..250.
        let sl = read_range(&mut Cursor::new(&bytes), 125.0, 1.0, 2.0).unwrap();
        assert_eq!((sl.spb, sl.first, sl.data.len()), (64, 125, 250));
        let want: Vec<u8> = lv[1].buckets[125..250].iter().flat_map(|b| [b[0] as u8, b[1] as u8]).collect();
        assert_eq!(sl.data, want);
        // Past the end clamps; a bad version misses.
        let end = read_range(&mut Cursor::new(&bytes), 125.0, 3.9, 99.0).unwrap();
        assert_eq!(end.first as usize + end.data.len() / 2, lv[1].buckets.len());
        let mut old = bytes.clone();
        old[4] = VERSION + 1;
        assert!(read_header(&mut Cursor::new(&old)).is_none());
        assert_eq!(&sl.to_bytes()[..12], &[64, 0, 0, 0, 0x40, 0x1f, 0, 0, 125, 0, 0, 0]);
    }

    #[test]
    fn only_pyramid_names_resolve() {
        let d = Path::new("/r");
        assert!(resolve(d, &file_name("rec-1", "audio", "ab-cd")).is_some());
        for bad in ["../x.v1.pyr", "a/b.v1.pyr", ".v1.pyr", "rec-1.audio.wave", "x.v0.pyr"] {
            assert!(resolve(d, bad).is_none(), "{bad}");
        }
    }
}
