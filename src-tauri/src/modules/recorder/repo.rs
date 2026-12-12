use rusqlite::{params, Connection, Result};

/// One stored take. `file_name` is relative to the recorder audio dir so the
/// database stays portable if the app-data root ever moves; commands join it
/// with the live dir to hand the frontend an absolute path.
#[derive(Debug, Clone, PartialEq)]
pub struct RecordingRow {
    pub id: String,
    pub name: String,
    pub file_name: String,
    pub ext: String,
    pub duration_ms: i64,
    pub size_bytes: i64,
    pub device: Option<String>,
    pub favorite: bool,
    pub created_at: i64,
    /// `true` for camera takes (video + audio), `false` for audio-only.
    pub has_video: bool,
    /// Camera label the take was shot with (video takes), for per-camera
    /// A/V offset memory in the frontend.
    pub camera: Option<String>,
    /// A/V sync offset already baked into the file, ms. `> 0` = audio was
    /// delayed relative to video; `< 0` = video was delayed.
    pub av_offset_ms: i64,
    /// Sidecar reference audio captured from the camera's own mic (or the
    /// built-in mic) alongside a video take — what auto-sync lines the
    /// interface audio up against. Relative to the audio dir, like `file_name`.
    pub ref_file_name: Option<String>,
    /// Where the reference's t = 0 sits relative to the take's first VIDEO
    /// frame, ms (the reference shares the picture's clock). Kept current
    /// across trims; A/V shifts copy the video stream, so they leave it alone.
    pub ref_offset_ms: i64,
}

/// One backing track (minus): an audio file played under a take, kept as a
/// separate lane and only mixed in on "Export mix". `recording_id = None`
/// rows are the pending session — what plays under the next REC; on save
/// they are snapshotted into rows owned by the new take. Backing files live
/// under `<audio dir>/backing/` and are shared between rows (a session file
/// stays referenced by every take recorded over it); a file is deleted only
/// once no row references it (see `commands::gc_backing_file`).
#[derive(Debug, Clone, PartialEq)]
pub struct TrackRow {
    pub id: String,
    pub recording_id: Option<String>,
    /// `"file"` (imported audio) or `"drums"` (rendered Drums groove).
    pub kind: String,
    pub name: String,
    /// Relative to the recorder audio dir (`backing/<id>.<ext>`).
    pub file_name: String,
    /// Session rows: delay after the downbeat. Take rows: where the track's
    /// t = 0 sits on the take's timeline. Negative = starts part-way in.
    pub offset_ms: i64,
    /// Linear, 0..=1.
    pub gain: f64,
    pub muted: bool,
    pub position: i64,
    pub duration_ms: i64,
}

/// Fields a track edit may change; `None` leaves the column alone.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct TrackPatch {
    pub name: Option<String>,
    pub offset_ms: Option<i64>,
    pub gain: Option<f64>,
    pub muted: Option<bool>,
}

pub const TRACK_GAIN_MAX: f64 = 1.0;

/// One file imported into a take's editor (`Import media…`). Owned by the
/// take: copied (or transcoded) under `<audio dir>/media/`, deleted with it.
#[derive(Debug, Clone, PartialEq)]
pub struct MediaRow {
    pub id: String,
    pub recording_id: String,
    pub name: String,
    /// Relative to the recorder audio dir (`media/<id>.<ext>`).
    pub file_name: String,
    pub has_video: bool,
    pub has_audio: bool,
    pub duration_ms: i64,
    /// Displayed picture size and frame rate (0 = no picture / unknown).
    pub width: i64,
    pub height: i64,
    pub fps: f64,
    pub created_at: i64,
}

pub struct RecorderRepo {
    conn: Connection,
}

impl RecorderRepo {
    pub fn new(conn: Connection) -> Result<Self> {
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS recordings (
                id          TEXT PRIMARY KEY,
                name        TEXT NOT NULL,
                file_name   TEXT NOT NULL,
                ext         TEXT NOT NULL,
                duration_ms INTEGER NOT NULL DEFAULT 0,
                size_bytes  INTEGER NOT NULL DEFAULT 0,
                device      TEXT,
                favorite    INTEGER NOT NULL DEFAULT 0,
                created_at  INTEGER NOT NULL
             );
             CREATE INDEX IF NOT EXISTS idx_recordings_created
                ON recordings(created_at DESC);",
        )?;
        // v2: camera takes. Older databases predate the column — add it in
        // place; every existing row is an audio take, so the default fits.
        // v3: per-take camera label + baked-in A/V sync offset.
        for (col, ddl) in [
            ("has_video", "has_video INTEGER NOT NULL DEFAULT 0"),
            ("camera", "camera TEXT"),
            ("av_offset_ms", "av_offset_ms INTEGER NOT NULL DEFAULT 0"),
            // v4: camera-mic reference audio for auto-sync.
            ("ref_file_name", "ref_file_name TEXT"),
            ("ref_offset_ms", "ref_offset_ms INTEGER NOT NULL DEFAULT 0"),
        ] {
            let exists: bool = conn
                .prepare("SELECT 1 FROM pragma_table_info('recordings') WHERE name = ?1")?
                .exists([col])?;
            if !exists {
                conn.execute_batch(&format!("ALTER TABLE recordings ADD COLUMN {ddl};"))?;
            }
        }
        // v5: backing tracks (session rows have a NULL recording_id).
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS recording_tracks (
                id           TEXT PRIMARY KEY,
                recording_id TEXT,
                kind         TEXT NOT NULL,
                name         TEXT NOT NULL,
                file_name    TEXT NOT NULL,
                offset_ms    INTEGER NOT NULL DEFAULT 0,
                gain         REAL NOT NULL DEFAULT 1.0,
                muted        INTEGER NOT NULL DEFAULT 0,
                position     INTEGER NOT NULL DEFAULT 0,
                duration_ms  INTEGER NOT NULL DEFAULT 0
             );
             CREATE INDEX IF NOT EXISTS idx_recording_tracks_rec
                ON recording_tracks(recording_id, position);",
        )?;
        // v6: the take editor's non-destructive timeline — one JSON document
        // per take, written on the first edit (see `timeline.rs`).
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS recording_timelines (
                recording_id TEXT PRIMARY KEY,
                rev          INTEGER NOT NULL,
                doc          TEXT NOT NULL,
                updated_at   INTEGER NOT NULL
             );",
        )?;
        // v7: media imported into the take editor (owned by the take).
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS recording_media (
                id           TEXT PRIMARY KEY,
                recording_id TEXT NOT NULL,
                name         TEXT NOT NULL,
                file_name    TEXT NOT NULL,
                has_video    INTEGER NOT NULL DEFAULT 0,
                has_audio    INTEGER NOT NULL DEFAULT 0,
                duration_ms  INTEGER NOT NULL DEFAULT 0,
                width        INTEGER NOT NULL DEFAULT 0,
                height       INTEGER NOT NULL DEFAULT 0,
                fps          REAL NOT NULL DEFAULT 0,
                created_at   INTEGER NOT NULL
             );
             CREATE INDEX IF NOT EXISTS idx_recording_media_rec
                ON recording_media(recording_id, created_at);",
        )?;
        Ok(Self { conn })
    }

    pub fn insert(&mut self, row: &RecordingRow) -> Result<()> {
        self.conn.execute(
            "INSERT INTO recordings
                (id, name, file_name, ext, duration_ms, size_bytes, device, favorite, created_at,
                 has_video, camera, av_offset_ms, ref_file_name, ref_offset_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
            params![
                row.id,
                row.name,
                row.file_name,
                row.ext,
                row.duration_ms,
                row.size_bytes,
                row.device,
                row.favorite as i64,
                row.created_at,
                row.has_video as i64,
                row.camera,
                row.av_offset_ms,
                row.ref_file_name,
                row.ref_offset_ms,
            ],
        )?;
        Ok(())
    }

    /// Newest first — the embedded list reads top-down and the freshest take
    /// is what the user just cut, so it should sit at the top.
    pub fn list(&self) -> Result<Vec<RecordingRow>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, name, file_name, ext, duration_ms, size_bytes, device, favorite, created_at,
                    has_video, camera, av_offset_ms, ref_file_name, ref_offset_ms
             FROM recordings
             ORDER BY created_at DESC",
        )?;
        let rows = stmt.query_map([], Self::map_row)?;
        rows.collect()
    }

    pub fn get(&self, id: &str) -> Result<Option<RecordingRow>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, name, file_name, ext, duration_ms, size_bytes, device, favorite, created_at,
                    has_video, camera, av_offset_ms, ref_file_name, ref_offset_ms
             FROM recordings WHERE id = ?1",
        )?;
        let mut rows = stmt.query(params![id])?;
        match rows.next()? {
            Some(row) => Ok(Some(Self::map_row(row)?)),
            None => Ok(None),
        }
    }

    pub fn rename(&mut self, id: &str, name: &str) -> Result<()> {
        self.conn
            .execute("UPDATE recordings SET name = ?1 WHERE id = ?2", params![name, id])?;
        Ok(())
    }

    pub fn set_favorite(&mut self, id: &str, favorite: bool) -> Result<()> {
        self.conn.execute(
            "UPDATE recordings SET favorite = ?1 WHERE id = ?2",
            params![favorite as i64, id],
        )?;
        Ok(())
    }

    /// Record the result of an in-place file edit (sync shift / trim).
    pub fn update_media(
        &mut self,
        id: &str,
        duration_ms: i64,
        size_bytes: i64,
        av_offset_ms: i64,
    ) -> Result<()> {
        self.conn.execute(
            "UPDATE recordings SET duration_ms = ?1, size_bytes = ?2, av_offset_ms = ?3
             WHERE id = ?4",
            params![duration_ms, size_bytes, av_offset_ms, id],
        )?;
        Ok(())
    }

    /// Move the reference's anchor by `delta_ms` (a trim cut the picture's head).
    pub fn shift_ref_offset(&mut self, id: &str, delta_ms: i64) -> Result<()> {
        self.conn.execute(
            "UPDATE recordings SET ref_offset_ms = ref_offset_ms + ?1 WHERE id = ?2",
            params![delta_ms, id],
        )?;
        Ok(())
    }

    /// Deletes the take and its backing-track rows. Returns the backing
    /// file names those rows pointed at (candidates for garbage collection).
    pub fn delete(&mut self, id: &str) -> Result<Vec<String>> {
        let files = self.delete_tracks_of(id)?;
        self.delete_timeline(id)?;
        self.delete_media_of(id)?;
        self.conn
            .execute("DELETE FROM recordings WHERE id = ?1", params![id])?;
        Ok(files)
    }

    // -------------------- timeline documents --------------------

    /// The stored timeline of take `id`: `(rev, json)`.
    pub fn get_timeline(&self, id: &str) -> Result<Option<(i64, String)>> {
        let mut stmt = self
            .conn
            .prepare("SELECT rev, doc FROM recording_timelines WHERE recording_id = ?1")?;
        let mut rows = stmt.query(params![id])?;
        match rows.next()? {
            Some(row) => Ok(Some((row.get(0)?, row.get(1)?))),
            None => Ok(None),
        }
    }

    /// Insert or replace the timeline of take `id`.
    pub fn put_timeline(&mut self, id: &str, rev: i64, doc: &str, updated_at: i64) -> Result<()> {
        self.conn.execute(
            "INSERT INTO recording_timelines (recording_id, rev, doc, updated_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(recording_id) DO UPDATE SET rev = ?2, doc = ?3, updated_at = ?4",
            params![id, rev, doc, updated_at],
        )?;
        Ok(())
    }

    /// Every stored timeline document (json) — for garbage-collecting what
    /// documents reference (plugin state blobs).
    pub fn all_timeline_docs(&self) -> Result<Vec<String>> {
        let mut stmt = self.conn.prepare("SELECT doc FROM recording_timelines")?;
        let docs = stmt.query_map([], |r| r.get::<_, String>(0))?.collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(docs)
    }

    pub fn delete_timeline(&mut self, id: &str) -> Result<()> {
        self.conn
            .execute("DELETE FROM recording_timelines WHERE recording_id = ?1", params![id])?;
        Ok(())
    }

    // -------------------- imported media --------------------

    pub fn insert_media(&mut self, m: &MediaRow) -> Result<()> {
        self.conn.execute(
            "INSERT INTO recording_media
                (id, recording_id, name, file_name, has_video, has_audio, duration_ms, width, height, fps, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            params![
                m.id,
                m.recording_id,
                m.name,
                m.file_name,
                m.has_video as i64,
                m.has_audio as i64,
                m.duration_ms,
                m.width,
                m.height,
                m.fps,
                m.created_at,
            ],
        )?;
        Ok(())
    }

    /// Media of take `recording_id`, oldest first.
    pub fn list_media(&self, recording_id: &str) -> Result<Vec<MediaRow>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, recording_id, name, file_name, has_video, has_audio, duration_ms, width, height, fps, created_at
             FROM recording_media WHERE recording_id = ?1 ORDER BY created_at, rowid",
        )?;
        let rows = stmt.query_map(params![recording_id], Self::map_media)?;
        rows.collect()
    }

    pub fn get_media(&self, id: &str) -> Result<Option<MediaRow>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, recording_id, name, file_name, has_video, has_audio, duration_ms, width, height, fps, created_at
             FROM recording_media WHERE id = ?1",
        )?;
        let mut rows = stmt.query(params![id])?;
        match rows.next()? {
            Some(row) => Ok(Some(Self::map_media(row)?)),
            None => Ok(None),
        }
    }

    /// Delete one media row; returns its file name when it existed.
    pub fn delete_media(&mut self, id: &str) -> Result<Option<String>> {
        let file = self.get_media(id)?.map(|m| m.file_name);
        self.conn.execute("DELETE FROM recording_media WHERE id = ?1", params![id])?;
        Ok(file)
    }

    /// Drop every media row of take `recording_id`; returns their files.
    pub fn delete_media_of(&mut self, recording_id: &str) -> Result<Vec<String>> {
        let files = self.list_media(recording_id)?.into_iter().map(|m| m.file_name).collect();
        self.conn
            .execute("DELETE FROM recording_media WHERE recording_id = ?1", params![recording_id])?;
        Ok(files)
    }

    fn map_media(row: &rusqlite::Row<'_>) -> Result<MediaRow> {
        Ok(MediaRow {
            id: row.get("id")?,
            recording_id: row.get("recording_id")?,
            name: row.get("name")?,
            file_name: row.get("file_name")?,
            has_video: row.get::<_, i64>("has_video")? != 0,
            has_audio: row.get::<_, i64>("has_audio")? != 0,
            duration_ms: row.get("duration_ms")?,
            width: row.get("width")?,
            height: row.get("height")?,
            fps: row.get("fps")?,
            created_at: row.get("created_at")?,
        })
    }

    // -------------------- backing tracks --------------------

    pub fn insert_track(&mut self, t: &TrackRow) -> Result<()> {
        self.conn.execute(
            "INSERT INTO recording_tracks
                (id, recording_id, kind, name, file_name, offset_ms, gain, muted, position, duration_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                t.id,
                t.recording_id,
                t.kind,
                t.name,
                t.file_name,
                t.offset_ms,
                t.gain.clamp(0.0, TRACK_GAIN_MAX),
                t.muted as i64,
                t.position,
                t.duration_ms,
            ],
        )?;
        Ok(())
    }

    /// Tracks of take `recording_id`, or the pending session with `None`,
    /// in lane order.
    pub fn list_tracks(&self, recording_id: Option<&str>) -> Result<Vec<TrackRow>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, recording_id, kind, name, file_name, offset_ms, gain, muted, position, duration_ms
             FROM recording_tracks WHERE recording_id IS ?1
             ORDER BY position, rowid",
        )?;
        let rows = stmt.query_map(params![recording_id], Self::map_track)?;
        rows.collect()
    }

    pub fn get_track(&self, id: &str) -> Result<Option<TrackRow>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, recording_id, kind, name, file_name, offset_ms, gain, muted, position, duration_ms
             FROM recording_tracks WHERE id = ?1",
        )?;
        let mut rows = stmt.query(params![id])?;
        match rows.next()? {
            Some(row) => Ok(Some(Self::map_track(row)?)),
            None => Ok(None),
        }
    }

    /// Next free lane position in take `recording_id` (or the session).
    pub fn next_track_position(&self, recording_id: Option<&str>) -> Result<i64> {
        self.conn.query_row(
            "SELECT COALESCE(MAX(position) + 1, 0) FROM recording_tracks WHERE recording_id IS ?1",
            params![recording_id],
            |r| r.get(0),
        )
    }

    pub fn update_track(&mut self, id: &str, patch: &TrackPatch) -> Result<()> {
        if let Some(name) = &patch.name {
            self.conn
                .execute("UPDATE recording_tracks SET name = ?1 WHERE id = ?2", params![name, id])?;
        }
        if let Some(ms) = patch.offset_ms {
            self.conn
                .execute("UPDATE recording_tracks SET offset_ms = ?1 WHERE id = ?2", params![ms, id])?;
        }
        if let Some(g) = patch.gain {
            let g = if g.is_finite() { g.clamp(0.0, TRACK_GAIN_MAX) } else { 1.0 };
            self.conn
                .execute("UPDATE recording_tracks SET gain = ?1 WHERE id = ?2", params![g, id])?;
        }
        if let Some(m) = patch.muted {
            self.conn.execute(
                "UPDATE recording_tracks SET muted = ?1 WHERE id = ?2",
                params![m as i64, id],
            )?;
        }
        Ok(())
    }

    /// Delete one track row; returns its file name (for GC) when it existed.
    pub fn delete_track(&mut self, id: &str) -> Result<Option<String>> {
        let file = self.get_track(id)?.map(|t| t.file_name);
        self.conn
            .execute("DELETE FROM recording_tracks WHERE id = ?1", params![id])?;
        Ok(file)
    }

    /// Drop every track of take `recording_id`; returns their file names.
    pub fn delete_tracks_of(&mut self, recording_id: &str) -> Result<Vec<String>> {
        let files = self
            .list_tracks(Some(recording_id))?
            .into_iter()
            .map(|t| t.file_name)
            .collect();
        self.conn.execute(
            "DELETE FROM recording_tracks WHERE recording_id = ?1",
            params![recording_id],
        )?;
        Ok(files)
    }

    /// Copy the tracks of `from` (`None` = the pending session) onto take
    /// `to`, moving every offset by `delta_ms`. Files are shared, not
    /// copied. `new_id` mints the copies' ids. Returns how many were copied.
    pub fn copy_tracks(
        &mut self,
        from: Option<&str>,
        to: &str,
        delta_ms: i64,
        mut new_id: impl FnMut() -> String,
    ) -> Result<usize> {
        let src = self.list_tracks(from)?;
        let tx = self.conn.transaction()?;
        for t in &src {
            tx.execute(
                "INSERT INTO recording_tracks
                    (id, recording_id, kind, name, file_name, offset_ms, gain, muted, position, duration_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                params![
                    new_id(),
                    to,
                    t.kind,
                    t.name,
                    t.file_name,
                    t.offset_ms.saturating_add(delta_ms),
                    t.gain,
                    t.muted as i64,
                    t.position,
                    t.duration_ms,
                ],
            )?;
        }
        tx.commit()?;
        Ok(src.len())
    }

    /// Move every track of take `recording_id` by `delta_ms` (an edit moved
    /// the take's audio on its timeline).
    pub fn shift_tracks(&mut self, recording_id: &str, delta_ms: i64) -> Result<()> {
        if delta_ms != 0 {
            self.conn.execute(
                "UPDATE recording_tracks SET offset_ms = offset_ms + ?1 WHERE recording_id = ?2",
                params![delta_ms, recording_id],
            )?;
        }
        Ok(())
    }

    /// Whether any row (session or take) still points at `file_name`.
    pub fn track_file_in_use(&self, file_name: &str) -> Result<bool> {
        self.conn
            .prepare("SELECT 1 FROM recording_tracks WHERE file_name = ?1 LIMIT 1")?
            .exists(params![file_name])
    }

    fn map_track(row: &rusqlite::Row<'_>) -> Result<TrackRow> {
        Ok(TrackRow {
            id: row.get("id")?,
            recording_id: row.get("recording_id")?,
            kind: row.get("kind")?,
            name: row.get("name")?,
            file_name: row.get("file_name")?,
            offset_ms: row.get("offset_ms")?,
            gain: row.get("gain")?,
            muted: row.get::<_, i64>("muted")? != 0,
            position: row.get("position")?,
            duration_ms: row.get("duration_ms")?,
        })
    }

    fn map_row(row: &rusqlite::Row<'_>) -> Result<RecordingRow> {
        Ok(RecordingRow {
            id: row.get("id")?,
            name: row.get("name")?,
            file_name: row.get("file_name")?,
            ext: row.get("ext")?,
            duration_ms: row.get("duration_ms")?,
            size_bytes: row.get("size_bytes")?,
            device: row.get("device")?,
            favorite: row.get::<_, i64>("favorite")? != 0,
            created_at: row.get("created_at")?,
            has_video: row.get::<_, i64>("has_video")? != 0,
            camera: row.get("camera")?,
            av_offset_ms: row.get("av_offset_ms")?,
            ref_file_name: row.get("ref_file_name")?,
            ref_offset_ms: row.get("ref_offset_ms")?,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn repo() -> RecorderRepo {
        RecorderRepo::new(Connection::open_in_memory().unwrap()).unwrap()
    }

    fn sample(id: &str, created_at: i64) -> RecordingRow {
        RecordingRow {
            id: id.into(),
            name: format!("Take {id}"),
            file_name: format!("{id}.webm"),
            ext: "webm".into(),
            duration_ms: 1500,
            size_bytes: 4096,
            device: Some("Built-in Microphone".into()),
            favorite: false,
            created_at,
            has_video: false,
            camera: None,
            av_offset_ms: 0,
            ref_file_name: None,
            ref_offset_ms: 0,
        }
    }

    #[test]
    fn insert_and_list_newest_first() {
        let mut r = repo();
        r.insert(&sample("a", 100)).unwrap();
        r.insert(&sample("b", 200)).unwrap();
        let all = r.list().unwrap();
        assert_eq!(all.len(), 2);
        assert_eq!(all[0].id, "b");
        assert_eq!(all[1].id, "a");
    }

    #[test]
    fn rename_and_favorite_roundtrip() {
        let mut r = repo();
        r.insert(&sample("a", 100)).unwrap();
        r.rename("a", "First riff").unwrap();
        r.set_favorite("a", true).unwrap();
        let got = r.get("a").unwrap().unwrap();
        assert_eq!(got.name, "First riff");
        assert!(got.favorite);
    }

    #[test]
    fn video_flag_roundtrips() {
        let mut r = repo();
        let mut v = sample("v", 100);
        v.has_video = true;
        r.insert(&v).unwrap();
        assert!(r.get("v").unwrap().unwrap().has_video);
    }

    #[test]
    fn migrates_pre_video_schema() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE recordings (
                id TEXT PRIMARY KEY, name TEXT NOT NULL, file_name TEXT NOT NULL,
                ext TEXT NOT NULL, duration_ms INTEGER NOT NULL DEFAULT 0,
                size_bytes INTEGER NOT NULL DEFAULT 0, device TEXT,
                favorite INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
             INSERT INTO recordings (id, name, file_name, ext, created_at)
                VALUES ('old', 'Old', 'old.m4a', 'm4a', 1);",
        )
        .unwrap();
        let r = RecorderRepo::new(conn).unwrap();
        let old = r.get("old").unwrap().unwrap();
        assert!(!old.has_video);
        assert_eq!(old.camera, None);
        assert_eq!(old.av_offset_ms, 0);
        assert_eq!((old.ref_file_name, old.ref_offset_ms), (None, 0));
        // Re-opening an already-migrated schema must be a no-op.
        let r = RecorderRepo::new(r.conn).unwrap();
        assert_eq!(r.list().unwrap().len(), 1);
    }

    #[test]
    fn camera_and_offset_roundtrip_and_update_media() {
        let mut r = repo();
        let mut v = sample("v", 100);
        v.has_video = true;
        v.camera = Some("iPhone Camera".into());
        v.av_offset_ms = 80;
        r.insert(&v).unwrap();
        let got = r.get("v").unwrap().unwrap();
        assert_eq!(got.camera.as_deref(), Some("iPhone Camera"));
        assert_eq!(got.av_offset_ms, 80);
        r.update_media("v", 900, 1234, -40).unwrap();
        let got = r.get("v").unwrap().unwrap();
        assert_eq!((got.duration_ms, got.size_bytes, got.av_offset_ms), (900, 1234, -40));
    }

    #[test]
    fn migrates_v2_schema_with_video_column() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE recordings (
                id TEXT PRIMARY KEY, name TEXT NOT NULL, file_name TEXT NOT NULL,
                ext TEXT NOT NULL, duration_ms INTEGER NOT NULL DEFAULT 0,
                size_bytes INTEGER NOT NULL DEFAULT 0, device TEXT,
                favorite INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
                has_video INTEGER NOT NULL DEFAULT 0);
             INSERT INTO recordings (id, name, file_name, ext, created_at, has_video)
                VALUES ('v', 'Vid', 'v.mp4', 'mp4', 1, 1);",
        )
        .unwrap();
        let r = RecorderRepo::new(conn).unwrap();
        let v = r.get("v").unwrap().unwrap();
        assert!(v.has_video);
        assert_eq!((v.camera, v.av_offset_ms), (None, 0));
    }

    #[test]
    fn reference_roundtrips_and_shifts() {
        let mut r = repo();
        let mut v = sample("v", 100);
        v.has_video = true;
        v.ref_file_name = Some("v.ref.m4a".into());
        v.ref_offset_ms = 12;
        r.insert(&v).unwrap();
        r.shift_ref_offset("v", -500).unwrap();
        let got = r.get("v").unwrap().unwrap();
        assert_eq!((got.ref_file_name.as_deref(), got.ref_offset_ms), (Some("v.ref.m4a"), -488));
    }

    fn track(id: &str, rec: Option<&str>, file: &str, position: i64) -> TrackRow {
        TrackRow {
            id: id.into(),
            recording_id: rec.map(str::to_string),
            kind: "file".into(),
            name: format!("Track {id}"),
            file_name: format!("backing/{file}.wav"),
            offset_ms: 0,
            gain: 1.0,
            muted: false,
            position,
            duration_ms: 4000,
        }
    }

    #[test]
    fn session_and_take_tracks_are_separate_and_ordered() {
        let mut r = repo();
        r.insert_track(&track("s2", None, "b", 1)).unwrap();
        r.insert_track(&track("s1", None, "a", 0)).unwrap();
        r.insert_track(&track("t1", Some("rec-1"), "a", 0)).unwrap();
        let session: Vec<_> = r.list_tracks(None).unwrap().into_iter().map(|t| t.id).collect();
        assert_eq!(session, ["s1", "s2"]);
        assert_eq!(r.list_tracks(Some("rec-1")).unwrap().len(), 1);
        assert_eq!(r.next_track_position(None).unwrap(), 2);
        assert_eq!(r.next_track_position(Some("rec-9")).unwrap(), 0);
    }

    #[test]
    fn track_patch_updates_only_given_fields_and_clamps_gain() {
        let mut r = repo();
        r.insert_track(&track("s1", None, "a", 0)).unwrap();
        r.update_track("s1", &TrackPatch { gain: Some(3.0), muted: Some(true), ..Default::default() })
            .unwrap();
        r.update_track("s1", &TrackPatch { offset_ms: Some(-250), ..Default::default() }).unwrap();
        let t = r.get_track("s1").unwrap().unwrap();
        assert_eq!((t.gain, t.muted, t.offset_ms, t.name.as_str()), (1.0, true, -250, "Track s1"));
        r.update_track("s1", &TrackPatch { gain: Some(f64::NAN), ..Default::default() }).unwrap();
        assert_eq!(r.get_track("s1").unwrap().unwrap().gain, 1.0);
    }

    #[test]
    fn snapshot_copies_session_onto_a_take_with_shift() {
        let mut r = repo();
        let mut s = track("s1", None, "a", 0);
        s.offset_ms = 100;
        s.muted = true;
        r.insert_track(&s).unwrap();
        let mut n = 0;
        let copied = r
            .copy_tracks(None, "rec-1", 2400, || {
                n += 1;
                format!("t{n}")
            })
            .unwrap();
        assert_eq!(copied, 1);
        let t = &r.list_tracks(Some("rec-1")).unwrap()[0];
        assert_eq!((t.id.as_str(), t.offset_ms, t.muted, t.file_name.as_str()), ("t1", 2500, true, "backing/a.wav"));
        // The session itself is untouched.
        assert_eq!(r.list_tracks(None).unwrap().len(), 1);
        r.shift_tracks("rec-1", -500).unwrap();
        assert_eq!(r.list_tracks(Some("rec-1")).unwrap()[0].offset_ms, 2000);
    }

    #[test]
    fn deleting_a_take_drops_its_tracks_and_reports_files() {
        let mut r = repo();
        r.insert(&sample("rec-1", 100)).unwrap();
        r.insert_track(&track("s1", None, "a", 0)).unwrap();
        r.insert_track(&track("t1", Some("rec-1"), "a", 0)).unwrap();
        r.insert_track(&track("t2", Some("rec-1"), "b", 1)).unwrap();
        let files = r.delete("rec-1").unwrap();
        assert_eq!(files, ["backing/a.wav", "backing/b.wav"]);
        assert!(r.list_tracks(Some("rec-1")).unwrap().is_empty());
        // `a` is still used by the session row, `b` is free.
        assert!(r.track_file_in_use("backing/a.wav").unwrap());
        assert!(!r.track_file_in_use("backing/b.wav").unwrap());
        assert_eq!(r.delete_track("s1").unwrap().as_deref(), Some("backing/a.wav"));
        assert_eq!(r.delete_track("s1").unwrap(), None);
        assert!(!r.track_file_in_use("backing/a.wav").unwrap());
    }

    #[test]
    fn timeline_rows_upsert_and_go_with_the_take() {
        let mut r = repo();
        r.insert(&sample("a", 100)).unwrap();
        assert_eq!(r.get_timeline("a").unwrap(), None);
        r.put_timeline("a", 1, "{\"v\":1}", 5).unwrap();
        r.put_timeline("a", 2, "{\"v\":2}", 6).unwrap();
        assert_eq!(r.get_timeline("a").unwrap(), Some((2, "{\"v\":2}".to_string())));
        r.delete("a").unwrap();
        assert_eq!(r.get_timeline("a").unwrap(), None);
        r.put_timeline("b", 1, "{}", 1).unwrap();
        r.delete_timeline("b").unwrap();
        assert_eq!(r.get_timeline("b").unwrap(), None);
    }

    #[test]
    fn media_rows_belong_to_their_take() {
        let mut r = repo();
        r.insert(&sample("a", 100)).unwrap();
        let m = MediaRow {
            id: "md-1".into(),
            recording_id: "a".into(),
            name: "Loop".into(),
            file_name: "media/md-1.wav".into(),
            has_video: false,
            has_audio: true,
            duration_ms: 4_000,
            width: 0,
            height: 0,
            fps: 0.0,
            created_at: 5,
        };
        r.insert_media(&m).unwrap();
        r.insert_media(&MediaRow { id: "md-2".into(), file_name: "media/md-2.mp4".into(), created_at: 6, ..m.clone() }).unwrap();
        assert_eq!(r.get_media("md-1").unwrap(), Some(m.clone()));
        assert_eq!(r.list_media("a").unwrap().len(), 2);
        assert_eq!(r.delete_media("md-2").unwrap().as_deref(), Some("media/md-2.mp4"));
        assert_eq!(r.delete_media_of("a").unwrap(), ["media/md-1.wav"]);
        r.insert_media(&m).unwrap();
        r.delete("a").unwrap();
        assert!(r.list_media("a").unwrap().is_empty(), "gone with the take");
    }

    #[test]
    fn delete_removes_row() {
        let mut r = repo();
        r.insert(&sample("a", 100)).unwrap();
        r.delete("a").unwrap();
        assert!(r.get("a").unwrap().is_none());
        assert!(r.list().unwrap().is_empty());
    }
}
