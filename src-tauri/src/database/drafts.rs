//! Crash journal for documents that cannot use the WebKit recovery snapshot.
//! Separate from SQLite so a busy or read-only database cannot block staging.
use super::{Database, Note};
use rusqlite::Result;
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
};
use uuid::Uuid;

#[derive(Serialize, Deserialize)]
struct Header {
    id: String,
    title: String,
    base: Option<String>,
    copy_id: String,
    length: usize,
}

fn failure(error: impl ToString) -> rusqlite::Error {
    rusqlite::Error::ToSqlConversionFailure(Box::new(io::Error::other(error.to_string())))
}

fn filename(id: &str) -> io::Result<String> {
    // Historical imports may have non-UUID IDs. Never interpret them as paths.
    if id.is_empty() || id.len() > 100 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Invalid recovery ID",
        ));
    }
    Ok(id.bytes().map(|b| format!("{b:02x}")).collect::<String>() + ".draft")
}

fn stage(dir: &Path, id: &str, title: &str, body: &str, base: Option<&str>) -> io::Result<()> {
    let path = dir.join(filename(id)?);
    fs::create_dir_all(dir)?;
    let token = Uuid::new_v4().to_string();
    let temp = dir.join(format!("{token}.pending"));
    let mut opts = fs::OpenOptions::new();
    opts.create_new(true).write(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut opts, 0o600);
    let mut file = opts.open(&temp)?;
    let result = (|| {
        let mut header = serde_json::to_vec(&Header {
            id: id.into(),
            title: title.into(),
            base: base.map(str::to_owned),
            copy_id: token,
            length: body.len(),
        })?;
        header.push(b'\n');
        file.write_all(&header)?;
        file.write_all(body.as_bytes())?;
        file.sync_all()?;
        fs::rename(&temp, path)?;
        #[cfg(unix)]
        fs::File::open(dir)?.sync_all()?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result
}

impl Database {
    fn drafts_dir(&self) -> PathBuf {
        self.db_path.with_file_name("Recovery Drafts")
    }

    pub fn discard_draft(&self, id: &str) -> io::Result<()> {
        let _guard = self.draft_lock.lock().unwrap_or_else(|e| e.into_inner());
        self.clear_draft(id)
    }

    fn clear_draft(&self, id: &str) -> io::Result<()> {
        match fs::remove_file(self.drafts_dir().join(filename(id)?)) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
            other => other,
        }
    }

    pub fn save_editor_note(
        &self,
        id: &str,
        title: &str,
        content: &str,
        base: Option<&str>,
        needs_journal: bool,
    ) -> std::result::Result<Option<String>, String> {
        // One owner across staging, commit and cleanup. Never let an old completion
        // delete a newer record. Even if staging fails, try the primary store.
        let _guard = self.draft_lock.lock().unwrap_or_else(|e| e.into_inner());
        let dir = self.drafts_dir();
        let stage_error = if needs_journal {
            stage(&dir, id, title, content, base).err()
        } else {
            None
        };
        match self.update_note_if_current(id, title, content, base) {
            Ok(Some(rev)) => {
                if needs_journal || dir.exists() {
                    if let Err(e) = self.clear_draft(id) {
                        eprintln!("RayNote: committed draft cleanup failed: {e}");
                    }
                }
                Ok(Some(rev))
            }
            Ok(None) => Ok(None),
            Err(rusqlite::Error::QueryReturnedNoRows) => Err("NOTE_NOT_FOUND".into()),
            Err(e) => Err(match stage_error {
                Some(other) => format!("DRAFT_AND_SAVE_FAILED: {other}, {e}"),
                None => e.to_string(),
            }),
        }
    }

    // Only called during startup, before commands can mutate this library.
    pub(super) fn replay_drafts(&self) -> Result<()> {
        let dir = self.drafts_dir();
        if !dir.try_exists().map_err(failure)? {
            return Ok(());
        }
        for entry in fs::read_dir(&dir).map_err(failure)? {
            let path = entry.map_err(failure)?.path();
            if path.extension().and_then(|s| s.to_str()) != Some("draft") {
                continue;
            }
            let raw = fs::read_to_string(&path).map_err(failure)?;
            let (header, body) = raw
                .split_once('\n')
                .ok_or_else(|| failure("Incomplete draft"))?;
            let h: Header = serde_json::from_str(header).map_err(failure)?;
            if path != dir.join(filename(&h.id).map_err(failure)?) || body.len() != h.length {
                return Err(failure("Draft metadata mismatch"));
            }
            let current = self.get_note(&h.id)?;
            let committed = current
                .as_ref()
                .is_some_and(|n| n.content == body && n.title == h.title);
            if !committed {
                if h.base.is_some() && current.as_ref().map(|n| &n.updated_at) == h.base.as_ref() {
                    self.update_note_if_current(&h.id, &h.title, body, h.base.as_deref())?
                        .ok_or_else(|| failure("Draft revision changed during recovery"))?;
                } else if let Some(copy) = self.get_note(&h.copy_id)? {
                    // A crash between insertion and cleanup must not duplicate the copy.
                    if copy.content != body {
                        return Err(failure("Recovery copy changed"));
                    }
                } else {
                    let now = chrono::Utc::now().to_rfc3339();
                    self.create_note_with_preview(&Note {
                        id: h.copy_id,
                        title: format!("Recovered — {}", h.title),
                        content: body.to_string(),
                        preview: String::new(),
                        created_at: now.clone(),
                        updated_at: now,
                        is_pinned: false,
                    })?;
                }
            }
            fs::remove_file(path).map_err(failure)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine;

    fn seed(dir: &Path) -> Database {
        let db = Database::new(dir.to_owned()).unwrap();
        db.create_note_with_preview(&Note {
            id: "a".into(),
            content: "original".into(),
            title: "Photo".into(),
            preview: String::new(),
            created_at: "v1".into(),
            updated_at: "v1".into(),
            is_pinned: true,
        })
        .unwrap();
        db
    }

    fn photos() -> String {
        let data = fs::read(Path::new(env!("CARGO_MANIFEST_DIR")).join("../app-icon.png")).unwrap();
        let src = format!(
            "data:image/png;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(data)
        );
        let photo = serde_json::json!({"type":"image","attrs":{"src":src}});
        let mut images = vec![photo; 4];
        images.push(serde_json::json!({"type":"paragraph","content":[{"type":"text","text":"latest edit 🖊"}]}));
        serde_json::json!({"type":"doc","content":images}).to_string()
    }

    #[test]
    fn restart_after_failed_image_save() {
        // Child exits without running destructors, with SQLite still open.
        const KEY: &str = "RAYNOTE_TEST_CHILD_UUID";
        if let Ok(value) = std::env::var(KEY) {
            let uuid = Uuid::parse_str(&value).unwrap();
            let dir = std::env::temp_dir().join(format!("raynote-crash-{uuid}"));
            let db = seed(&dir);
            db.writer
                .lock()
                .unwrap()
                .execute_batch(
                    "CREATE TEMP TRIGGER reject_save BEFORE UPDATE ON notes
                 BEGIN SELECT RAISE(ABORT,'injected failure'); END;",
                )
                .unwrap();
            let doc = photos();
            assert!(doc.len() > 6_000_000);
            assert!(db
                .save_editor_note("a", "Photo", &doc, Some("v1"), true)
                .unwrap_err()
                .contains("injected failure"));
            assert_eq!(db.get_note("a").unwrap().unwrap().content, "original");
            std::process::exit(73);
        }
        let uuid = Uuid::new_v4().to_string();
        let dir = std::env::temp_dir().join(format!("raynote-crash-{uuid}"));
        let result = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "database::drafts::tests::restart_after_failed_image_save",
            ])
            .env(KEY, uuid)
            .status()
            .unwrap();
        assert_eq!(result.code(), Some(73));
        let t = std::time::Instant::now();
        let db = Database::new(dir.clone()).unwrap();
        eprintln!("Failed image save replay and open: {:?}", t.elapsed());
        let note = db.get_note("a").unwrap().unwrap();
        assert_eq!(note.content, photos());
        assert!(note.is_pinned);
        assert_eq!(db.search_documents("latest", 30).unwrap().len(), 1);
        drop(db);
        assert_eq!(
            Database::new(dir.clone())
                .unwrap()
                .get_note_count()
                .unwrap(),
            1
        );
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn conflict_replay_is_idempotent_and_never_overwrites_newer_content() {
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let db = seed(&dir);
        let file = db.drafts_dir().join(filename("a").unwrap());
        stage(&db.drafts_dir(), "a", "Local", "pending", Some("v1")).unwrap();
        let before = fs::read(&file).unwrap();
        db.update_note("a", "Remote", "newer").unwrap();
        drop(db);
        let db = Database::new(dir.clone()).unwrap();
        assert_eq!(db.get_note("a").unwrap().unwrap().content, "newer");
        assert_eq!(db.get_note_count().unwrap(), 2);
        drop(db);
        fs::write(file, before).unwrap();
        assert_eq!(
            Database::new(dir.clone())
                .unwrap()
                .get_note_count()
                .unwrap(),
            2
        );
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn successful_retry_or_explicit_discard_retires_only_its_draft() {
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let db = seed(&dir);
        stage(&db.drafts_dir(), "a", "Local", "pending", Some("v1")).unwrap();
        stage(&db.drafts_dir(), "b", "Local", "abandoned", Some("v1")).unwrap();
        db.discard_draft("b").unwrap();
        assert!(db.drafts_dir().join(filename("a").unwrap()).exists());
        db.save_editor_note("a", "Local", "latest", Some("v1"), false)
            .unwrap()
            .unwrap();
        assert_eq!(fs::read_dir(db.drafts_dir()).unwrap().count(), 0);
        drop(db);
        fs::remove_dir_all(dir).unwrap();
    }
}
