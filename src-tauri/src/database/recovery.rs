//! Upgrade checkpoints live beside the profile, never inside the replaceable app bundle.
use super::Database;
use rusqlite::{Connection, OpenFlags, Result};
use std::{
    fs,
    path::{Path, PathBuf},
};
use uuid::Uuid;

pub(super) const SCHEMA: i32 = 7;
const VERSION: &str = env!("CARGO_PKG_VERSION");
const MARKER: &str = "last-opened-version";
const RECOVERY: &str = "Upgrade Backups";
const REVIEWED: &str = "legacy-recovery-reviewed";

fn failure(message: impl ToString) -> rusqlite::Error {
    rusqlite::Error::SqliteFailure(
        rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_IOERR),
        Some(message.to_string()),
    )
}

fn exists(path: &Path) -> Result<bool> {
    path.try_exists().map_err(failure)
}

fn has_notes_table(conn: &Connection) -> Result<bool> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='notes')",
        [],
        |r| r.get(0),
    )
}

fn incomplete_legacy_file(path: &Path) -> Result<bool> {
    Ok(exists(&path.with_file_name("notefast.db-wal"))?
        || exists(&path.with_file_name("notefast.db-journal"))?)
}

// SQLite's backup API includes committed WAL frames. Validate the standalone
// file before publishing it. Never replace an existing recovery point.
fn copy_checked(source: &Connection, dest: &Path) -> Result<()> {
    let dir = dest.parent().unwrap();
    let temp = dir.join(format!(".{}.partial", Uuid::new_v4()));
    let mut options = fs::OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let file = options.open(&temp).map_err(failure)?;
    let result = (|| {
        source.backup(rusqlite::MAIN_DB, &temp, None::<fn(_)>)?;
        let copy = Connection::open(&temp)?;
        copy.pragma_update(None, "journal_mode", "DELETE")?;
        let check: String = copy.query_row("PRAGMA integrity_check", [], |r| r.get(0))?;
        if check != "ok" || !has_notes_table(&copy)? {
            return Err(failure("Invalid RayNote backup"));
        }
        drop(copy);
        file.sync_all().map_err(failure)?;
        fs::hard_link(&temp, dest).map_err(failure)?;
        #[cfg(unix)]
        fs::File::open(dir)
            .and_then(|d| d.sync_all())
            .map_err(failure)?;
        Ok(())
    })();
    let _ = fs::remove_file(temp);
    result
}

pub(crate) fn checkpoint(conn: &Connection) -> Result<()> {
    let path = Path::new(
        conn.path()
            .ok_or_else(|| failure("Missing database path"))?,
    );
    let dir = path
        .parent()
        .ok_or_else(|| failure("Missing profile directory"))?
        .join(RECOVERY);
    fs::create_dir_all(&dir).map_err(failure)?;
    let dest = dir.join(format!("upgrade-{}.sqlite3", Uuid::new_v4()));
    copy_checked(conn, &dest)?;

    // Retain the latest three, pruning only our own completed snapshots.
    if let Ok(entries) = fs::read_dir(&dir) {
        let mut older: Vec<_> = entries
            .flatten()
            .filter_map(|entry| {
                let p = entry.path();
                if p == dest || p.extension()? != "sqlite3" {
                    return None;
                }
                Uuid::parse_str(p.file_stem()?.to_str()?.strip_prefix("upgrade-")?).ok()?;
                Some((entry.metadata().ok()?.modified().ok()?, p))
            })
            .collect();
        older.sort_by_key(|(time, _)| std::cmp::Reverse(*time));
        for (_, p) in older.into_iter().skip(2) {
            let _ = fs::remove_file(p);
        }
    }
    Ok(())
}

pub(super) fn open(dir: &Path) -> Result<Connection> {
    fs::create_dir_all(dir).map_err(failure)?;
    let db = dir.join("raynote.db");
    let marker = dir.join(MARKER);
    let previous = match fs::read_to_string(&marker) {
        Ok(v) => Some(v),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(failure(e)),
    };
    if !exists(&db)? {
        // A missing file in an established profile is not a new installation.
        if previous.is_some()
            || [
                RECOVERY,
                "raynote.db-wal",
                "raynote.db-shm",
                "raynote.db-journal",
                "raynote.db.backup",
            ]
            .iter()
            .map(|name| exists(&dir.join(name)))
            .collect::<Result<Vec<_>>>()?
            .contains(&true)
        {
            return Err(failure("Existing RayNote database is missing"));
        }
        let mut candidates = vec![dir.join("notefast.db")];
        if dir.ends_with("com.raynote.desktop") {
            if let Some(parent) = dir.parent() {
                candidates.push(parent.join("com.notefast.app/notefast.db"));
            }
        }
        let mut legacy = None;
        for p in candidates {
            if !exists(&p)? || fs::metadata(&p).map_err(failure)?.len() == 0 {
                if incomplete_legacy_file(&p)? {
                    return Err(failure("Incomplete legacy database"));
                }
                continue;
            }
            let source = Connection::open_with_flags(p, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
            let schema: i32 = source.pragma_query_value(None, "user_version", |row| row.get(0))?;
            if schema > SCHEMA || !has_notes_table(&source)? {
                return Err(failure("Unrecognized legacy database"));
            }
            let populated = !empty_library(&source)?;
            if populated || legacy.is_none() {
                legacy = Some(source);
            }
            if populated {
                break;
            }
        }
        if let Some(source) = legacy {
            copy_checked(&source, &db)?;
        } else {
            return Connection::open(db);
        }
    }

    // Opening a truncated file in write mode can invalidate a surviving WAL.
    if fs::metadata(&db).map_err(failure)?.len() < 100 {
        return Err(failure("Truncated RayNote database"));
    }
    let writer = Connection::open_with_flags(db, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    let schema: i32 = writer.pragma_query_value(None, "user_version", |r| r.get(0))?;
    if schema > SCHEMA || !has_notes_table(&writer)? {
        return Err(failure("Incompatible or incomplete RayNote database"));
    }
    if schema < SCHEMA || previous.as_deref() != Some(VERSION) {
        checkpoint(&writer)?;
    }
    Ok(writer)
}

pub(super) fn mark_opened(dir: &Path) -> Result<()> {
    let marker = dir.join(MARKER);
    if fs::read_to_string(&marker).ok().as_deref() == Some(VERSION) {
        return Ok(());
    }
    let temp: PathBuf = dir.join(format!(".version-{}", Uuid::new_v4()));
    fs::write(&temp, VERSION).map_err(failure)?;
    fs::rename(temp, marker).map_err(failure)
}

fn empty_library(conn: &Connection) -> Result<bool> {
    // Libraries predating Trash only have the active table. In newer ones,
    // recoverable deletions must take precedence over an older active copy.
    if conn.query_row("SELECT EXISTS(SELECT 1 FROM notes)", [], |row| {
        row.get::<_, bool>(0)
    })? {
        return Ok(false);
    }
    let has_trash: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='trashed_notes')",
        [],
        |row| row.get(0),
    )?;
    if !has_trash {
        return Ok(true);
    }
    conn.query_row(
        "SELECT NOT EXISTS(SELECT 1 FROM trashed_notes)",
        [],
        |row| row.get(0),
    )
}

/// Older versions could migrate an empty local NoteFast file instead of the
/// populated sibling. A user might also have deliberately cleared their notes.
/// Only offer recovery for this exact layout, and never replace a current DB.
pub(crate) fn offer_legacy_recovery(
    db: &Database,
    dir: &Path,
    confirm: impl FnOnce(i64) -> bool,
) -> Result<()> {
    let local = dir.join("notefast.db");
    let reviewed = dir.join(REVIEWED);
    if !dir.ends_with("com.raynote.desktop") || !exists(&local)? || exists(&reviewed)? {
        return Ok(());
    }
    let Some(parent) = dir.parent() else {
        return Ok(());
    };
    let old = parent.join("com.notefast.app/notefast.db");
    if !exists(&old)? || !empty_library(&db.reader.lock().unwrap())? {
        return Ok(());
    }
    if fs::metadata(&local).map_err(failure)?.len() > 0 {
        let placeholder = Connection::open_with_flags(local, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        if !empty_library(&placeholder)? {
            return Ok(());
        }
    } else if incomplete_legacy_file(&local)? {
        return Err(failure("Incomplete legacy database"));
    }

    let mut source = Connection::open_with_flags(old, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let snapshot = source.transaction()?;
    let schema: i32 = snapshot.pragma_query_value(None, "user_version", |row| row.get(0))?;
    if schema > SCHEMA || !has_notes_table(&snapshot)? {
        return Ok(());
    }
    let count: i64 = snapshot.query_row("SELECT COUNT(*) FROM notes", [], |row| row.get(0))?;
    if count == 0 {
        return Ok(());
    }
    if !confirm(count) {
        return fs::write(reviewed, "declined").map_err(failure);
    }

    // Stream active notes only. The current database keeps its own schema,
    // triggers and search index. A bad source row rolls back the whole copy.
    let mut writer = db.writer.lock().unwrap();
    checkpoint(&writer)?;
    let tx = writer.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    if !empty_library(&tx)? {
        return Err(failure("The library changed during recovery"));
    }
    {
        let mut read = snapshot
            .prepare("SELECT id,title,content,created_at,updated_at,is_pinned FROM notes")?;
        let mut rows = read.query([])?;
        let mut insert = tx.prepare(
            "INSERT INTO notes(id,title,content,preview,search_text,created_at,updated_at,is_pinned)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
        )?;
        while let Some(row) = rows.next()? {
            let content = super::row_text(row, 2)?;
            let text = super::extract_searchable_text(content);
            // Require one inserted row before this recovery can be marked complete.
            insert.insert(rusqlite::params![
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                content,
                super::truncate_preview(&text, 120),
                text,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, bool>(5)?
            ])?;
        }
    }
    tx.commit()?;
    db.invalidate_cache();
    // Failure to record the decision cannot invalidate a committed import.
    let _ = fs::write(reviewed, "recovered");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn profile() -> PathBuf {
        std::env::temp_dir().join(format!("raynote-upgrade-{}", Uuid::new_v4()))
    }
    fn seed(dir: &Path) -> Database {
        let db = Database::new(dir.to_owned()).unwrap();
        db.writer.lock().unwrap().execute_batch("
            PRAGMA wal_autocheckpoint=0;
            INSERT INTO notes VALUES('keep','Pinned','first','','','date','date',1);
            INSERT INTO trashed_notes VALUES('trash','Deleted','still here','','','date','date',0,'date');
            UPDATE notes SET content='latest edit' WHERE id='keep';
        ").unwrap();
        db
    }
    fn verify(conn: &Connection) {
        let row: (String, String, i64) = conn
            .query_row(
                "SELECT title,content,is_pinned FROM notes WHERE id='keep'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(row, ("Pinned".into(), "latest edit".into(), 1));
        let trashed: String = conn
            .query_row(
                "SELECT content FROM trashed_notes WHERE id='trash'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(trashed, "still here");
    }
    #[test]
    fn update_captures_wal_and_manual_upgrade_preserves_data() {
        let dir = profile();
        let db = seed(&dir);
        assert!(fs::metadata(dir.join("raynote.db-wal")).unwrap().len() > 0);
        checkpoint(&db.writer.lock().unwrap()).unwrap();
        drop(db);
        fs::write(dir.join(MARKER), "0.1.2").unwrap();
        for _ in 0..2 {
            let reopened = Database::new(dir.clone()).unwrap();
            verify(&reopened.writer.lock().unwrap());
        }
        let files: Vec<_> = fs::read_dir(dir.join(RECOVERY)).unwrap().collect();
        assert_eq!(files.len(), 2);
        for file in files {
            verify(
                &Connection::open_with_flags(
                    file.unwrap().path(),
                    OpenFlags::SQLITE_OPEN_READ_ONLY,
                )
                .unwrap(),
            );
        }
        fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn rotation_keeps_three_verified_snapshots_and_unrelated_files() {
        let dir = profile();
        let db = seed(&dir);
        let backups = dir.join(RECOVERY);
        fs::create_dir(&backups).unwrap();
        let manual = backups.join("manual.sqlite3");
        fs::write(&manual, "preserve").unwrap();
        for _ in 0..5 {
            checkpoint(&db.writer.lock().unwrap()).unwrap();
        }
        assert_eq!(fs::read_to_string(&manual).unwrap(), "preserve");
        let mut retained = 0;
        for entry in fs::read_dir(&backups).unwrap() {
            let path = entry.unwrap().path();
            if path != manual {
                verify(
                    &Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap(),
                );
                retained += 1;
            }
        }
        assert_eq!(retained, 3);
        drop(db);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn failed_backup_prevents_migration() {
        let dir = profile();
        let db = seed(&dir);
        db.writer
            .lock()
            .unwrap()
            .pragma_update(None, "user_version", 5)
            .unwrap();
        drop(db);
        fs::write(dir.join(RECOVERY), "blocked").unwrap();
        assert!(Database::new(dir.clone()).is_err());
        let conn = Connection::open(dir.join("raynote.db")).unwrap();
        verify(&conn);
        assert_eq!(
            conn.pragma_query_value(None, "user_version", |r| r.get::<_, i32>(0))
                .unwrap(),
            5
        );
        drop(conn);
        fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn missing_damaged_and_newer_databases_never_become_empty_libraries() {
        let dir = profile();
        let db = seed(&dir);
        copy_checked(&db.writer.lock().unwrap(), &dir.join("notefast.db")).unwrap();
        drop(db);
        let path = dir.join("raynote.db");
        for name in ["raynote.db", "raynote.db-wal", "raynote.db-shm"] {
            let file = dir.join(name);
            if file.exists() {
                fs::rename(&file, dir.join(format!("saved-{name}"))).unwrap();
            }
        }
        assert!(Database::new(dir.clone()).is_err());
        assert!(!path.exists());
        for bytes in ["", "corrupt"] {
            fs::write(&path, bytes).unwrap();
            assert!(Database::new(dir.clone()).is_err());
            assert_eq!(fs::read(&path).unwrap(), bytes.as_bytes());
        }
        fs::rename(dir.join("notefast.db"), &path).unwrap();
        Connection::open(&path)
            .unwrap()
            .pragma_update(None, "user_version", SCHEMA + 1)
            .unwrap();
        assert!(Database::new(dir.clone()).is_err());
        verify(&Connection::open(&path).unwrap());
        fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn empty_placeholder_does_not_hide_legacy_notes() {
        let root = profile();
        let old = root.join("com.notefast.app");
        let original = seed(&old);
        copy_checked(&original.writer.lock().unwrap(), &old.join("notefast.db")).unwrap();
        drop(original);
        let dir = root.join("com.raynote.desktop");
        fs::create_dir(&dir).unwrap();
        fs::write(dir.join("notefast.db"), "").unwrap();
        let db = Database::new(dir).unwrap();
        verify(&db.writer.lock().unwrap());
        drop(db);
        assert!(old.join("notefast.db").exists());
        fs::remove_dir_all(root).unwrap();
    }

    fn legacy_pair() -> (PathBuf, PathBuf) {
        let root = profile();
        let old = root.join("com.notefast.app");
        let dir = root.join("com.raynote.desktop");
        let original = seed(&old);
        copy_checked(&original.writer.lock().unwrap(), &old.join("notefast.db")).unwrap();
        let placeholder = Database::new(root.join("placeholder")).unwrap();
        fs::create_dir(&dir).unwrap();
        copy_checked(
            &placeholder.writer.lock().unwrap(),
            &dir.join("notefast.db"),
        )
        .unwrap();
        (root, dir)
    }

    #[test]
    fn empty_valid_database_does_not_mask_a_populated_legacy_file() {
        let (root, dir) = legacy_pair();
        let db = Database::new(dir.clone()).unwrap();
        verify(&db.writer.lock().unwrap());
        offer_legacy_recovery(&db, &dir, |_| panic!("already migrated")).unwrap();
        drop(db);
        fs::remove_dir_all(root).unwrap();
    }

    fn add_local_deletion(dir: &Path) {
        Connection::open(dir.join("notefast.db")).unwrap().execute(
            "INSERT INTO trashed_notes VALUES('keep','Deleted','newest','','','date','date',0,'date')", [],
        ).unwrap();
    }

    #[test]
    fn local_deletions_take_precedence_over_older_active_notes() {
        let (root, dir) = legacy_pair();
        add_local_deletion(&dir);
        let db = Database::new(dir.clone()).unwrap();
        assert!(db.get_all_notes().unwrap().is_empty());
        assert_eq!(db.list_trashed_notes().unwrap()[0].id, "keep");
        db.restore_trashed_note("keep").unwrap();
        assert_eq!(db.get_note("keep").unwrap().unwrap().content, "newest");
        drop(db);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn local_deletions_are_not_treated_as_an_empty_placeholder() {
        let (root, dir, db) = already_migrated();
        add_local_deletion(&dir);
        offer_legacy_recovery(&db, &dir, |_| panic!("would resurrect an older version")).unwrap();
        assert!(db.get_all_notes().unwrap().is_empty());
        drop(db);
        fs::remove_dir_all(root).unwrap();
    }

    // Simulate a 0.1.3 profile after migrating the wrong, empty database.
    fn already_migrated() -> (PathBuf, PathBuf, Database) {
        let (root, dir) = legacy_pair();
        fs::copy(dir.join("notefast.db"), dir.join("raynote.db")).unwrap();
        let db = Database::new(dir.clone()).unwrap();
        assert!(db.get_all_notes().unwrap().is_empty());
        (root, dir, db)
    }

    #[test]
    fn ignored_legacy_insert_does_not_mark_recovery_complete() {
        let (root, dir, db) = already_migrated();
        db.writer.lock().unwrap().execute_batch(
            "CREATE TEMP TRIGGER skip_copy BEFORE INSERT ON notes
             BEGIN SELECT RAISE(IGNORE); END;",
        ).unwrap();
        let result = offer_legacy_recovery(&db, &dir, |_| true);
        assert!(result.is_err() && !dir.join(REVIEWED).exists());
        drop(db);
        let db = Database::new(dir.clone()).unwrap();
        offer_legacy_recovery(&db, &dir, |_| true).unwrap();
        assert_eq!(db.get_note("keep").unwrap().unwrap().content, "latest edit");
        drop(db);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn consent_recovers_searchable_notes_once_and_preserves_original_files() {
        let (root, dir, db) = already_migrated();
        let old = root.join("com.notefast.app/notefast.db");
        let original = fs::read(&old).unwrap();
        let placeholder = fs::read(dir.join("notefast.db")).unwrap();
        offer_legacy_recovery(&db, &dir, |count| {
            assert_eq!(count, 1);
            true
        })
        .unwrap();
        assert_eq!(db.get_all_notes().unwrap().len(), 1);
        let note = db.get_note("keep").unwrap().unwrap();
        assert_eq!(note.content, "latest edit");
        assert!(note.is_pinned);
        assert_eq!(db.search_documents("latest", 5).unwrap()[0].id, "keep");
        assert!(db.list_trashed_notes().unwrap().is_empty());
        assert_eq!(fs::read(old).unwrap(), original);
        assert_eq!(fs::read(dir.join("notefast.db")).unwrap(), placeholder);
        drop(db);
        let db = Database::new(dir.clone()).unwrap();
        assert_eq!(db.get_note_count().unwrap(), 1);
        offer_legacy_recovery(&db, &dir, |_| panic!("duplicate offer")).unwrap();
        drop(db);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn decline_is_remembered_and_never_resurrects_notes() {
        let (root, dir, db) = already_migrated();
        offer_legacy_recovery(&db, &dir, |_| false).unwrap();
        drop(db);
        let db = Database::new(dir.clone()).unwrap();
        offer_legacy_recovery(&db, &dir, |_| panic!("already declined")).unwrap();
        assert_eq!(db.get_note_count().unwrap(), 0);
        drop(db);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn recovery_aborts_if_current_library_changes_during_confirmation() {
        let (root, dir, db) = already_migrated();
        let result = offer_legacy_recovery(&db, &dir, |_| {
            db.writer
                .lock()
                .unwrap()
                .execute(
                    "INSERT INTO notes VALUES('current','New','Keep','','','date','date',0)",
                    [],
                )
                .unwrap();
            true
        });
        assert!(result.is_err());
        assert_eq!(db.get_note_count().unwrap(), 1);
        assert_eq!(db.get_note("current").unwrap().unwrap().content, "Keep");
        assert!(db.get_note("keep").unwrap().is_none());
        db.delete_note("current").unwrap();
        offer_legacy_recovery(&db, &dir, |_| panic!("trash must be preserved")).unwrap();
        assert_eq!(db.list_trashed_notes().unwrap().len(), 1);
        drop(db);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn invalid_legacy_row_rolls_back_the_whole_recovery() {
        let (root, dir, db) = already_migrated();
        let old = Connection::open(root.join("com.notefast.app/notefast.db")).unwrap();
        old.execute(
            "INSERT INTO notes VALUES('bad','Bad',x'ff','','','date','date',0)",
            [],
        )
        .unwrap();
        drop(old);
        assert!(offer_legacy_recovery(&db, &dir, |_| true).is_err());
        assert_eq!(db.get_note_count().unwrap(), 0);
        assert!(!dir.join(REVIEWED).exists());
        drop(db);
        fs::remove_dir_all(root).unwrap();
    }
}
