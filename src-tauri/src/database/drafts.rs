//! Crash journal for documents that cannot use the WebKit recovery snapshot.
//! Separate from SQLite so a busy or read-only database cannot block staging.
use super::{
    media::{expand, MediaTransfer, PackedImages},
    Database, Note,
};
use rusqlite::Result;
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
};
use uuid::Uuid;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Header {
    id: String,
    title: String,
    base: Option<String>,
    copy_id: String,
    length: usize,
    #[serde(default)]
    order: Vec<usize>,
    #[serde(default)]
    sizes: Vec<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    crc32: Option<u32>,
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

fn stage(
    dir: &Path,
    id: &str,
    title: &str,
    body: &str,
    base: Option<&str>,
    media: Option<&PackedImages>,
) -> io::Result<()> {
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
        let mut metadata = Header {
            id: id.into(),
            title: title.into(),
            base: base.map(str::to_owned),
            copy_id: token,
            length: body.len(),
            order: media.map(|m| m.order.clone()).unwrap_or_default(),
            sizes: media
                .map(|m| m.images.iter().map(String::len).collect())
                .unwrap_or_default(),
            crc32: None,
        };
        // Cover the revision, title, image map and all bytes without buffering
        // a second copy of an image-heavy document.
        let mut checksum = crc32fast::Hasher::new();
        checksum.update(&serde_json::to_vec(&metadata)?);
        checksum.update(body.as_bytes());
        if let Some(media) = media {
            for image in &media.images {
                checksum.update(image.as_bytes());
            }
        }
        metadata.crc32 = Some(checksum.finalize());
        let mut header = serde_json::to_vec(&metadata)?;
        header.push(b'\n');
        file.write_all(&header)?;
        file.write_all(body.as_bytes())?;
        if let Some(media) = media {
            for image in &media.images {
                file.write_all(image.as_bytes())?;
            }
        }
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

fn decode_draft<'a>(raw: &'a [u8], path: &Path, dir: &Path) -> Result<(Header, std::borrow::Cow<'a, str>)> {
    let raw = std::str::from_utf8(raw).map_err(failure)?;
    let (header, body) = raw
        .split_once('\n')
        .ok_or_else(|| failure("Incomplete draft"))?;
    let mut h: Header = serde_json::from_str(header).map_err(failure)?;
    if let Some(expected) = h.crc32.take() {
        let mut checksum = crc32fast::Hasher::new();
        checksum.update(&serde_json::to_vec(&h).map_err(failure)?);
        checksum.update(body.as_bytes());
        if checksum.finalize() != expected {
            return Err(failure("Draft checksum mismatch"));
        }
        h.crc32 = Some(expected);
    }
    let (template, mut payload) = body
        .split_at_checked(h.length)
        .ok_or_else(|| failure("Truncated draft"))?;
    let mut images = Vec::new();
    for &length in &h.sizes {
        let (image, rest) = payload
            .split_at_checked(length)
            .ok_or_else(|| failure("Truncated image"))?;
        images.push(image);
        payload = rest;
    }
    let expanded = if h.order.is_empty() {
        None
    } else {
        Some(
            expand(template, &images, &h.order)
                .ok_or_else(|| failure("Invalid image references"))?,
        )
    };
    if path != dir.join(filename(&h.id).map_err(failure)?) || !payload.is_empty() {
        return Err(failure("Draft metadata mismatch"));
    }
    let content = expanded.map_or(std::borrow::Cow::Borrowed(template), std::borrow::Cow::Owned);
    // Old journals have no checksum. Validate document structure after expanding
    // image placeholders, while continuing to accept legacy plain-text notes.
    if content.trim_start().starts_with('{') {
        #[derive(Deserialize)]
        struct Document {
            #[serde(rename = "type")]
            kind: String,
            content: Vec<serde::de::IgnoredAny>,
        }
        let doc: Document = serde_json::from_str(&content).map_err(failure)?;
        if doc.kind != "doc" || doc.content.is_empty() {
            return Err(failure("Invalid draft document"));
        }
    }
    Ok((h, content))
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
        media: Option<MediaTransfer>,
    ) -> std::result::Result<Option<String>, String> {
        // One owner across staging, commit and cleanup. Never let an old completion
        // delete a newer record. Even if staging fails, try the primary store.
        let _guard = self.draft_lock.lock().unwrap_or_else(|e| e.into_inner());
        let packed = media.map(|m| m.resolve(self, id, base)).transpose()?;
        let expanded = if let Some(m) = &packed {
            Some(expand(content, &m.images, &m.order).ok_or("MEDIA_BASE_UNAVAILABLE")?)
        } else {
            None
        };
        let dir = self.drafts_dir();
        let stage_error = if needs_journal {
            stage(&dir, id, title, content, base, packed.as_ref()).err()
        } else {
            None
        };
        match self.update_note_if_current(id, title, expanded.as_deref().unwrap_or(content), base) {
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
    pub(super) fn replay_drafts(&mut self) -> Result<()> {
        let dir = self.drafts_dir();
        if !dir.try_exists().map_err(failure)? {
            return Ok(());
        }
        for entry in fs::read_dir(&dir).map_err(failure)? {
            let path = entry.map_err(failure)?.path();
            if path.extension().and_then(|s| s.to_str()) != Some("draft") {
                continue;
            }
            // Only isolate invalid content. I/O and database failures must still
            // stop startup so an unread or unsaved revision cannot be overwritten.
            let raw = fs::read(&path).map_err(failure)?;
            let (h, content) = match decode_draft(&raw, &path, &dir) {
                Ok(decoded) => decoded,
                Err(error) => {
                    let saved = dir.join(format!("{}.damaged", Uuid::new_v4()));
                    fs::rename(&path, saved).map_err(failure)?;
                    self.damaged_drafts += 1;
                    eprintln!("RayNote preserved an invalid recovery draft: {error}");
                    continue;
                }
            };
            let body = content.as_ref();
            let current = self.get_note(&h.id)?;
            let committed = current
                .as_ref()
                .is_some_and(|n| n.content == body && n.title == h.title);
            if !committed {
                // Older journals have no integrity check. Recover them as a separate
                // note, so even a valid-looking damaged file cannot overwrite SQLite.
                if h.crc32.is_some() && h.base.is_some()
                    && current.as_ref().map(|n| &n.updated_at) == h.base.as_ref()
                {
                    self.update_note_if_current(&h.id, &h.title, body, h.base.as_deref())?
                        .ok_or_else(|| failure("Draft revision changed during recovery"))?;
                } else if let Some(copy) = self.get_note(&h.copy_id)? {
                    // A crash between insertion and cleanup must not duplicate the copy.
                    if copy.content != body {
                        return Err(failure("Recovery copy changed"));
                    }
                } else {
                    let now = crate::timestamp::now();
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

    #[test]
    fn invalid_drafts_are_preserved_without_blocking_valid_recovery() {
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let db = seed(&dir);
        let drafts = db.drafts_dir();
        stage(&drafts, "a", "Photo", "new", Some("v1"), None).unwrap();
        drop(db);
        fs::write(drafts.join("62.draft"), b"partial").unwrap();
        fs::write(drafts.join("63.draft"), [255]).unwrap();
        let db = Database::new(dir.clone()).unwrap();
        assert_eq!(db.damaged_drafts, 2);
        assert_eq!(db.get_note("a").unwrap().unwrap().content, "new");
        let mut files: Vec<_> = fs::read_dir(&drafts).unwrap()
            .map(|e| fs::read(e.unwrap().path()).unwrap()).collect();
        files.sort();
        assert_eq!(files, [b"partial".to_vec(), vec![255]]);
        drop(db);
        assert_eq!(Database::new(dir.clone()).unwrap().damaged_drafts, 0);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn same_length_damage_never_replaces_the_saved_revision() {
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let db = seed(&dir);
        let drafts = db.drafts_dir();
        let file = drafts.join(filename("a").unwrap());
        let body = r#"{"type":"doc","content":[{"type":"paragraph"}]}"#;
        stage(&drafts, "a", "Photo", body, Some("v1"), None).unwrap();
        drop(db);
        let raw = fs::read_to_string(&file).unwrap();
        let (head, _) = raw.split_once('\n').unwrap();
        let mut legacy: Header = serde_json::from_str(head).unwrap();
        legacy.crc32 = None;
        let old = format!("{}\n{body}", serde_json::to_string(&legacy).unwrap());
        for damaged in [
            raw.replace("crc32", "crc33"),
            raw.replace("Photo", "Ph0to"),
            raw.replace("paragraph", "paragrapX"),
            format!("{}!", &old[..old.len() - 1]),
        ] {
            fs::write(&file, damaged).unwrap();
            let reopened = Database::new(dir.clone()).unwrap();
            assert_eq!(reopened.damaged_drafts, 1);
            assert_eq!(reopened.get_note("a").unwrap().unwrap().content, "original");
        }
        fs::write(&file, old).unwrap();
        let reopened = Database::new(dir.clone()).unwrap();
        assert_eq!(reopened.get_note("a").unwrap().unwrap().content, "original");
        assert_eq!(reopened.get_note(&legacy.copy_id).unwrap().unwrap().content, body);
        drop(reopened);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn corrupt_packed_image_does_not_modify_the_saved_note() {
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let db = seed(&dir);
        let drafts = db.drafts_dir();
        let media = PackedImages {
            images: vec!["data:image/png;base64,AAAA".into()],
            order: vec![0],
        };
        let template = "{\"type\":\"doc\",\"content\":[{\"type\":\"image\",\"attrs\":{\"src\":\"\0\"}}]}";
        stage(&drafts, "a", "Photo", template, Some("v1"), Some(&media)).unwrap();
        drop(db);
        let file = drafts.join(filename("a").unwrap());
        let raw = fs::read_to_string(&file).unwrap();
        fs::write(&file, raw.replace("AAAA", "BAAA")).unwrap();
        let reopened = Database::new(dir.clone()).unwrap();
        assert_eq!(reopened.damaged_drafts, 1);
        assert_eq!(reopened.get_note("a").unwrap().unwrap().content, "original");
        drop(reopened);
        fs::remove_dir_all(dir).unwrap();
    }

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
    fn compact_draft_is_self_contained_when_the_base_disappears() {
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let db = seed(&dir);
        let doc = photos();
        let base = db.update_note("a", "Photo", &doc).unwrap();
        let json = serde_json::from_str::<serde_json::Value>(&doc).unwrap();
        let url = json["content"][0]["attrs"]["src"].as_str().unwrap();
        let edited = doc.replace("latest edit", "recovered edit");
        let template = edited.replace(url, "\0");
        let manifest = || {
            serde_json::from_value(serde_json::json!({
                "images": [0], "order": [0, 0, 0, 0]
            }))
            .unwrap()
        };
        assert_eq!(
            db.save_editor_note("a", "Photo", &template, Some("v1"), true, Some(manifest()))
                .unwrap_err(),
            "MEDIA_BASE_UNAVAILABLE"
        );
        assert!(!db.drafts_dir().exists());
        db.writer.lock().unwrap().execute_batch(
            "CREATE TEMP TRIGGER refuse BEFORE UPDATE ON notes BEGIN SELECT RAISE(ABORT, 'busy'); END;"
        ).unwrap();
        assert!(db
            .save_editor_note("a", "Photo", &template, Some(&base), true, Some(manifest()))
            .unwrap_err()
            .contains("busy"));
        let path = db.drafts_dir().join(filename("a").unwrap());
        assert!(fs::metadata(&path).unwrap().len() < doc.len() as u64 / 3);
        db.delete_note("a").unwrap();
        drop(db);
        let db = Database::new(dir.clone()).unwrap();
        let copy: String = db
            .reader
            .lock()
            .unwrap()
            .query_row("SELECT content FROM notes WHERE id != 'a'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(copy, edited);
        assert_eq!(db.list_trashed_notes().unwrap().len(), 1);
        assert!(!path.exists());
        drop(db);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn unavailable_journal_still_tries_sqlite_and_reports_dual_failure() {
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let db = seed(&dir);
        fs::write(db.drafts_dir(), "not a writable directory").unwrap();
        let rev = db
            .save_editor_note("a", "OK", "saved", Some("v1"), true, None)
            .unwrap()
            .unwrap();
        db.writer
            .lock()
            .unwrap()
            .execute_batch("PRAGMA query_only=true")
            .unwrap();
        assert!(db
            .save_editor_note("a", "New", "unsaved", Some(&rev), true, None)
            .unwrap_err()
            .starts_with("DRAFT_AND_SAVE_FAILED"));
        assert_eq!(db.get_note("a").unwrap().unwrap().content, "saved");
        drop(db);
        fs::remove_dir_all(dir).unwrap();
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
                .save_editor_note("a", "Photo", &doc, Some("v1"), true, None)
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
        stage(&db.drafts_dir(), "a", "Local", "pending", Some("v1"), None).unwrap();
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
    fn ignored_update_preserves_the_journal_until_replay_succeeds() {
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let db = seed(&dir);
        let file = db.drafts_dir().join(filename("a").unwrap());
        db.writer.lock().unwrap().execute_batch(
            "CREATE TEMP TRIGGER skip_save BEFORE UPDATE ON notes
             BEGIN SELECT RAISE(IGNORE); END;",
        ).unwrap();
        let saved = db.save_editor_note("a", "Local", "pending", Some("v1"), true, None);
        assert_eq!(db.get_note("a").unwrap().unwrap().content, "original");
        assert!(saved.is_err() && file.exists(), "save result: {saved:?}");
        drop(db);
        let db = Database::new(dir.clone()).unwrap();
        assert_eq!(db.get_note("a").unwrap().unwrap().content, "pending");
        assert!(!file.exists());
        drop(db);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn ignored_recovery_copy_insert_cannot_discard_the_pending_draft() {
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let mut db = seed(&dir);
        let file = db.drafts_dir().join(filename("a").unwrap());
        stage(&db.drafts_dir(), "a", "Local", "pending", Some("stale"), None).unwrap();
        db.writer.lock().unwrap().execute_batch(
            "CREATE TEMP TRIGGER skip_copy BEFORE INSERT ON notes
             BEGIN SELECT RAISE(IGNORE); END;",
        ).unwrap();
        let replay = db.replay_drafts();
        assert!(replay.is_err() && file.exists(), "replay result: {replay:?}");
        assert_eq!(db.get_note_count().unwrap(), 1);
        drop(db);
        let db = Database::new(dir.clone()).unwrap();
        assert_eq!(db.get_note_count().unwrap(), 2);
        assert_eq!(db.search_documents("pending", 10).unwrap().len(), 1);
        assert!(!file.exists());
        drop(db);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn successful_retry_or_explicit_discard_retires_only_its_draft() {
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let db = seed(&dir);
        stage(&db.drafts_dir(), "a", "Local", "pending", Some("v1"), None).unwrap();
        stage(
            &db.drafts_dir(),
            "b",
            "Local",
            "abandoned",
            Some("v1"),
            None,
        )
        .unwrap();
        db.discard_draft("b").unwrap();
        assert!(db.drafts_dir().join(filename("a").unwrap()).exists());
        db.save_editor_note("a", "Local", "latest", Some("v1"), false, None)
            .unwrap()
            .unwrap();
        assert_eq!(fs::read_dir(db.drafts_dir()).unwrap().count(), 0);
        drop(db);
        fs::remove_dir_all(dir).unwrap();
    }
}
