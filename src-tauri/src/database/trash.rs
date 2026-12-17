use super::{Database, Result};
use rusqlite::{params, TransactionBehavior};
use serde::Serialize;
use std::sync::atomic::Ordering;

#[derive(Serialize, Debug, Default)]
pub struct TrashOutcome {
    pub moved: Vec<String>,
    pub failed: usize,
}

impl Database {
    /// Freeze eligibility once, after the user's confirmation and editor flush.
    /// Never sweep up a new note or silently trash a concurrent edit.
    pub fn move_library_to_trash(&self) -> Result<TrashOutcome> {
        let targets = {
            let reader = self.reader.lock().unwrap_or_else(|e| e.into_inner());
            let mut select = reader.prepare("SELECT id, updated_at FROM notes")?;
            let rows = select.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
            rows.collect::<Result<Vec<(String, String)>>>()?
        };
        Ok(self.move_confirmed_to_trash(&targets))
    }

    pub(crate) fn move_confirmed_to_trash(&self, targets: &[(String, String)]) -> TrashOutcome {
        let mut outcome = TrashOutcome::default();
        for group in targets.chunks(100) {
            match self.trash_group(group) {
                Ok(moved) => outcome.moved.extend(moved),
                // A failed commit rolls the complete group back. Report only
                // previously committed IDs and leave the remaining rows intact.
                Err(_) => break,
            }
        }
        outcome.failed = targets.len() - outcome.moved.len();
        outcome
    }

    fn trash_group(&self, group: &[(String, String)]) -> Result<Vec<String>> {
        let mut conn = self.writer.lock().unwrap_or_else(|e| e.into_inner());
        let mut tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut moved = Vec::with_capacity(group.len());
        for (id, revision) in group {
            let row = tx.savepoint()?;
            let copied = row.prepare_cached(
                "INSERT INTO trashed_notes (id,title,content,preview,search_text,created_at,updated_at,is_pinned,trashed_at)
                 SELECT id,title,content,preview,search_text,created_at,updated_at,is_pinned,?3
                 FROM notes WHERE id=?1 AND updated_at=?2"
            )?.execute(params![id,revision,chrono::Utc::now().to_rfc3339()]);
            if matches!(copied, Ok(1))
                && matches!(
                    row.prepare_cached("DELETE FROM notes WHERE id=?1")?
                        .execute([id]),
                    Ok(1)
                )
            {
                row.commit()?;
                moved.push(id.clone());
            } else {
                // Roll back both operations, including a successful copy followed
                // by a failed delete. Surface any rollback failure to the group.
                row.finish()?;
            }
        }
        tx.commit()?;
        if !moved.is_empty() {
            // Rebuild lazily instead of copying a shared vector or filtering it
            // once per ID. Invalidate before releasing the writer lock.
            let mut cache = self.meta_cache.write().unwrap_or_else(|e| e.into_inner());
            self.cache_gen.fetch_add(1, Ordering::SeqCst);
            *cache = None;
        }
        Ok(moved)
    }
}
