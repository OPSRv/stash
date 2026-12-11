//! SQLite store for the practice journal: one row per practice session
//! (a metronome run, a recorder take, or a manual entry). Aggregates are
//! computed in `stats.rs` — the table stays raw so the history can be
//! re-bucketed any way later.

use rusqlite::{params, Connection, Result, Row};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Session {
    pub id: i64,
    /// `metronome` | `recorder` | `manual`.
    pub kind: String,
    /// Unix seconds.
    pub started_at: i64,
    /// Active seconds (pauses inside a merged run excluded).
    pub duration_sec: i64,
    /// UTC offset in effect when logged — buckets the session into the
    /// local day it actually happened on.
    pub tz_offset_sec: i64,
    /// Metronome preset name, "Free practice · 4/4", a manual label, or
    /// empty for a bare recorder take.
    pub exercise: String,
    pub bpm_start: Option<u32>,
    pub bpm_end: Option<u32>,
    pub bpm_max: Option<u32>,
    pub meter: Option<String>,
    pub takes: i64,
    pub note: Option<String>,
}

impl Session {
    /// Highest tempo seen in the session.
    pub fn peak_bpm(&self) -> Option<u32> {
        [self.bpm_max, self.bpm_end, self.bpm_start].into_iter().flatten().max()
    }
}

pub struct PracticeRepo {
    conn: Connection,
}

const COLS: &str = "id, kind, started_at, duration_sec, tz_offset_sec, exercise, \
                    bpm_start, bpm_end, bpm_max, meter, takes, note";

fn from_row(r: &Row<'_>) -> Result<Session> {
    Ok(Session {
        id: r.get(0)?,
        kind: r.get(1)?,
        started_at: r.get(2)?,
        duration_sec: r.get(3)?,
        tz_offset_sec: r.get(4)?,
        exercise: r.get(5)?,
        bpm_start: r.get(6)?,
        bpm_end: r.get(7)?,
        bpm_max: r.get(8)?,
        meter: r.get(9)?,
        takes: r.get(10)?,
        note: r.get(11)?,
    })
}

impl PracticeRepo {
    pub fn new(conn: Connection) -> Result<Self> {
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS practice_sessions (
                id            INTEGER PRIMARY KEY AUTOINCREMENT,
                kind          TEXT NOT NULL,
                started_at    INTEGER NOT NULL,
                duration_sec  INTEGER NOT NULL DEFAULT 0,
                tz_offset_sec INTEGER NOT NULL DEFAULT 0,
                exercise      TEXT NOT NULL DEFAULT '',
                bpm_start     INTEGER,
                bpm_end       INTEGER,
                bpm_max       INTEGER,
                meter         TEXT,
                takes         INTEGER NOT NULL DEFAULT 0,
                note          TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_practice_started
                ON practice_sessions(started_at);",
        )?;
        Ok(Self { conn })
    }

    /// Insert `s` (its `id` is ignored) and return the new id.
    pub fn insert(&mut self, s: &Session) -> Result<i64> {
        self.conn.execute(
            "INSERT INTO practice_sessions
                (kind, started_at, duration_sec, tz_offset_sec, exercise,
                 bpm_start, bpm_end, bpm_max, meter, takes, note)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            params![
                s.kind,
                s.started_at,
                s.duration_sec,
                s.tz_offset_sec,
                s.exercise,
                s.bpm_start,
                s.bpm_end,
                s.bpm_max,
                s.meter,
                s.takes,
                s.note
            ],
        )?;
        Ok(self.conn.last_insert_rowid())
    }

    /// Extend a running metronome session (merged runs, checkpoints).
    pub fn update_run(&mut self, id: i64, duration_sec: i64, bpm_end: u32, bpm_max: u32) -> Result<bool> {
        let n = self.conn.execute(
            "UPDATE practice_sessions SET duration_sec = ?2, bpm_end = ?3, bpm_max = ?4 WHERE id = ?1",
            params![id, duration_sec, bpm_end, bpm_max],
        )?;
        Ok(n > 0)
    }

    #[cfg(test)]
    pub fn get(&self, id: i64) -> Result<Option<Session>> {
        use rusqlite::OptionalExtension;
        self.conn
            .query_row(
                &format!("SELECT {COLS} FROM practice_sessions WHERE id = ?1"),
                params![id],
                from_row,
            )
            .optional()
    }

    /// Every session, oldest first. The journal is small (a few rows a
    /// day), so aggregating in Rust beats bespoke SQL per view.
    pub fn list_all(&self) -> Result<Vec<Session>> {
        let mut stmt = self
            .conn
            .prepare(&format!("SELECT {COLS} FROM practice_sessions ORDER BY started_at, id"))?;
        let rows = stmt.query_map([], from_row)?;
        rows.collect()
    }

    /// Newest first, optionally limited to sessions starting in
    /// `[from_ts, to_ts)`.
    pub fn recent(&self, limit: u32, from_ts: Option<i64>, to_ts: Option<i64>) -> Result<Vec<Session>> {
        let mut stmt = self.conn.prepare(&format!(
            "SELECT {COLS} FROM practice_sessions
             WHERE started_at >= ?1 AND started_at < ?2
             ORDER BY started_at DESC, id DESC LIMIT ?3"
        ))?;
        let rows = stmt.query_map(
            params![from_ts.unwrap_or(i64::MIN), to_ts.unwrap_or(i64::MAX), limit],
            from_row,
        )?;
        rows.collect()
    }

    pub fn delete(&mut self, id: i64) -> Result<bool> {
        Ok(self.conn.execute("DELETE FROM practice_sessions WHERE id = ?1", params![id])? > 0)
    }

    /// Drop the whole journal; returns the number of rows removed.
    pub fn clear(&mut self) -> Result<usize> {
        self.conn.execute("DELETE FROM practice_sessions", [])
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn repo() -> PracticeRepo {
        PracticeRepo::new(Connection::open_in_memory().unwrap()).unwrap()
    }

    fn row(kind: &str, started_at: i64) -> Session {
        Session {
            id: 0,
            kind: kind.into(),
            started_at,
            duration_sec: 120,
            tz_offset_sec: 7200,
            exercise: "Scales".into(),
            bpm_start: Some(100),
            bpm_end: Some(100),
            bpm_max: Some(100),
            meter: Some("4/4".into()),
            takes: 0,
            note: None,
        }
    }

    #[test]
    fn insert_update_list_delete_clear() {
        let mut r = repo();
        let a = r.insert(&row("metronome", 200)).unwrap();
        let b = r.insert(&row("recorder", 100)).unwrap();
        assert!(r.update_run(a, 300, 112, 112).unwrap());
        let got = r.get(a).unwrap().unwrap();
        assert_eq!((got.duration_sec, got.bpm_end, got.bpm_max), (300, Some(112), Some(112)));
        assert_eq!(got.peak_bpm(), Some(112));
        assert_eq!(r.list_all().unwrap().iter().map(|s| s.id).collect::<Vec<_>>(), vec![b, a]);
        assert_eq!(r.recent(10, None, None).unwrap()[0].id, a);
        assert_eq!(r.recent(10, Some(150), None).unwrap().len(), 1);
        assert!(r.delete(b).unwrap());
        assert!(!r.delete(b).unwrap());
        assert_eq!(r.clear().unwrap(), 1);
        assert!(r.list_all().unwrap().is_empty());
    }
}
