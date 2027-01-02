//! RayNote SQLite Persistence Layer (database.rs)
//!
//! Architectural highlights:
//! - Dual Connections (Reader / Writer): Separates writes (writer Mutex) from concurrent reads
//!   (reader Mutex with SQLITE_OPEN_READ_ONLY and PRAGMA query_only = true) in WAL mode.
//! - Gated Migrations: Gated behind PRAGMA user_version to prevent full index re-wipes on startup.
//! - SQLite FTS5 Full-Text Search: Automatically indexes titles, previews, and contents via
//!   SQL triggers (`notes_fts_ai`, `notes_fts_ad`, `notes_fts_au`) for rapid keyword matching.
//! - In-Place Metadata Cache: Thread-safe RwLock<Option<Arc<Vec<NoteSummary>>>> updated in-place
//!   on note mutations with precomputed lowercase titles, eliminating heap re-allocations on reads.

mod drafts;
mod media;
pub use media::MediaTransfer;
mod trash;
pub use trash::TrashOutcome;
pub(crate) mod recovery;
use rusqlite::{Connection, Result, params, OpenFlags, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::sync::{Mutex, RwLock, Arc};
use std::sync::atomic::{AtomicBool, Ordering};
use std::path::PathBuf;
use crate::search::{
    calculate_recency_bonus, normalize_query, score_title_fuzzy, score_title_match, tokenize,
    SearchResult,
};

#[cfg(test)]
/// Per-stage nanosecond latency diagnostics for search_documents.
#[derive(Debug, Default, Clone, Copy, Serialize, Deserialize)]
pub struct SearchStageTimings {
    pub setup_ns: u64,
    pub cache_fetch_ns: u64,
    pub title_pass_ns: u64,
    pub fts_query_ns: u64,
    pub merge_sort_ns: u64,
    pub snippet_build_ns: u64,
    pub total_ns: u64,
}

/// Lightweight note summary row structure returned for lists and searches.
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct NoteSummary {
    pub id: String,
    pub title: String,
    #[serde(skip)]
    #[serde(default)]
    #[allow(dead_code)]
    pub title_lower: String,
    pub preview: String,
    pub created_at: String,
    pub updated_at: String,
    pub is_pinned: bool,
}

#[derive(Debug, Serialize)]
pub struct TrashedNoteSummary {
    pub id: String,
    pub title: String,
}

/// Full note document containing the complete TipTap JSON/HTML or Markdown content payload.
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Note {
    pub id: String,
    pub title: String,
    pub content: String, // Full JSON or Markdown from Tiptap
    pub preview: String, // Lightweight plain text preview
    pub created_at: String,
    pub updated_at: String,
    pub is_pinned: bool,
}

/// Thread-safe database wrapper maintaining separate writer and reader connections in WAL mode,
/// with an in-memory metadata cache for sub-millisecond search and switcher performance.
pub struct Database {
    db_path: PathBuf,
    draft_lock: Mutex<()>,
    pub(crate) damaged_drafts: usize,
    pub writer: Mutex<Connection>,
    pub reader: Mutex<Connection>,
    meta_cache: RwLock<Option<Arc<Vec<NoteSummary>>>>,
    search_index_checked: AtomicBool,
    pub cache_gen: std::sync::atomic::AtomicU64,
}

/// Helper function defining canonical sort ordering:
/// Pinned notes strictly precede unpinned notes, tie-broken by `updated_at` descending,
/// then deterministic `id` ascending.
#[inline]
pub fn sorts_before(s: &NoteSummary, n: &NoteSummary) -> bool {
    if s.is_pinned != n.is_pinned {
        s.is_pinned
    } else if s.updated_at != n.updated_at {
        s.updated_at > n.updated_at
    } else {
        s.id < n.id
    }
}

/// Binary-search based sorted insertion maintaining canonical note order in O(log N).
pub fn insert_sorted(vec: &mut Vec<NoteSummary>, s: NoteSummary) {
    let idx = vec.partition_point(|n| !sorts_before(&s, n));
    vec.insert(idx, s);
}

/// Recursively extracts clean human-readable plain text from note content:
/// - Walks TipTap/ProseMirror JSON nodes (headings, paragraphs, lists, tasks, blockquotes, code blocks, tables)
/// - Strips Markdown markers and HTML tags without concatenating adjacent blocks
/// - Eliminates all JSON formatting keys and markup tokens
pub fn extract_searchable_text(content: &str) -> String {
    let trimmed = content.trim();
    if trimmed.is_empty() {
        return String::new();
    }

    if trimmed.starts_with('{') {
        if let Ok(value) = serde_json::from_str::<SearchNode<'_>>(trimmed) {
            let mut extracted = String::new();
            extract_text_recursive(&value, &mut extracted);
            if value.kind == "doc" || !extracted.trim().is_empty() {
                return collapse_whitespace(extracted);
            }
        }
    }

    strip_markdown_and_html(trimmed)
}

// Skip attributes (especially inline base64 images) and marks entirely.
// Borrow unescaped strings from the original note for the duration of indexing.
#[derive(Deserialize)]
struct SearchNode<'a> {
    #[serde(rename = "type", borrow, default)]
    kind: std::borrow::Cow<'a, str>,
    #[serde(borrow, default)]
    text: std::borrow::Cow<'a, str>,
    #[serde(default)]
    content: Vec<SearchNode<'a>>,
}

fn collapse_whitespace(mut text: String) -> String {
    let mut space = true;
    text.retain(|c| {
        let duplicate = space && c.is_whitespace();
        space = c.is_whitespace();
        !duplicate
    });
    if space {
        text.pop();
    }
    if text.chars().any(|c| c != ' ' && c.is_whitespace()) {
        return text.replace(char::is_whitespace, " ");
    }
    text
}

fn extract_text_recursive(node: &SearchNode<'_>, out: &mut String) {
    out.push_str(&node.text);
    for child in &node.content {
        extract_text_recursive(child, out);
    }
    // Inline marks split text nodes, not words. Only structural boundaries separate text.
    let kind = node.kind.as_ref();
    if matches!(kind, "paragraph" | "heading" | "codeBlock" | "hardBreak" | "tableCell" | "tableHeader") && !out.ends_with(' ') {
        out.push(' ');
    }
}

/// Extracts a plain-text preview snippet from note content.
#[allow(dead_code)]
pub fn extract_preview(content: &str, max_chars: usize) -> String {
    let plain = extract_searchable_text(content);
    truncate_preview(&plain, max_chars)
}

/// Borrow SQLite's UTF-8 column until the cursor advances, including large bodies.
fn row_text<'a>(row: &'a rusqlite::Row<'_>, index: usize) -> Result<&'a str> {
    let value = row.get_ref(index)?;
    value.as_str().map_err(|e| rusqlite::Error::FromSqlConversionFailure(
        index, value.data_type(), Box::new(e),
    ))
}

fn strip_markdown_and_html(s: &str) -> String {
    // Require a complete tag, not an arbitrary '<' comparison in Markdown or code.
    static MARKUP: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(
            r#"(?m)^[ \t]*>+|[#*_\x60~|]|(?s:<!--.*?-->)|</?[A-Za-z][\w:.-]*(?:\s+(?:[^<>"']|"[^"]*"|'[^']*')*)?/?>"#,
        ).expect("valid markup pattern")
    });
    collapse_whitespace(MARKUP.replace_all(s, " ").into_owned())
}

pub fn truncate_preview(s: &str, max_chars: usize) -> String {
    let mut chars = s.chars();
    let truncated: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{}…", truncated.trim_end())
    } else {
        truncated
    }
}

/// Sanitizes a search string into an SQLite FTS5 prefix match expression.
/// Splits on non-alphanumeric characters (including hyphens and punctuation).
/// Only tokens with >= 3 alphanumeric characters receive prefix wildcard '*' for typeahead search.
/// Tokens with < 3 characters are matched as exact words to prevent massive index expansions.
#[allow(dead_code)]
pub fn sanitize_fts5_query(query: &str) -> String {
    // A decomposed diacritic must stay with its base letter before token splitting.
    let clean = icu_normalizer::ComposingNormalizer::new_nfc().normalize(query);
    fts_tokens(&clean)
}

fn fts_tokens(clean: &str) -> String {
    let mut tokens = Vec::new();
    for word in clean.split(|c: char| !c.is_alphanumeric() && c != '_') {
        let cleaned = word.trim();
        if !cleaned.is_empty() {
            if cleaned.chars().count() >= 3 {
                tokens.push(format!("\"{}\"*", cleaned));
            } else {
                tokens.push(format!("\"{}\"", cleaned));
            }
        }
    }
    tokens.join(" ")
}

// unicode61 splits Indic words at vowel marks. Existing libraries can also
// contain both spellings of letters excluded from Unicode recomposition.
// Query both spellings without changing stored notes or rebuilding the index.
fn indic_spellings(query: &str) -> Vec<String> {
    let canonical = icu_normalizer::ComposingNormalizer::new_nfc().normalize(query);
    let mut forms = vec![canonical.to_string()];
    let decomposed = icu_normalizer::DecomposingNormalizer::new_nfd().normalize(query);
    if decomposed != canonical {
        forms.push(decomposed.into_owned());
    }
    let mut compact = canonical.into_owned();
    for (pair, letter) in [
        ("क़", "क़"), ("ख़", "ख़"), ("ग़", "ग़"), ("ज़", "ज़"), ("ड़", "ड़"),
        ("ढ़", "ढ़"), ("फ़", "फ़"), ("य़", "य़"), ("ড়", "ড়"), ("ঢ়", "ঢ়"),
        ("য়", "য়"), ("ଡ଼", "ଡ଼"), ("ଢ଼", "ଢ଼"),
    ] {
        if compact.contains(pair) {
            compact = compact.replace(pair, letter);
        }
    }
    for form in [compact, query.to_owned()] {
        if !forms.contains(&form) {
            forms.push(form);
        }
    }
    forms
}

// unicode61 indexes a run of Chinese, Japanese, Korean or Thai text as one
// word, so it only matches from the start of the run.
fn is_unspaced_script(c: char) -> bool {
    matches!(c, '\u{0e00}'..='\u{0e7f}' | '\u{3040}'..='\u{30ff}' | '\u{3400}'..='\u{4dbf}'
        | '\u{4e00}'..='\u{9fff}' | '\u{ac00}'..='\u{d7af}' | '\u{f900}'..='\u{faff}' | '\u{20000}'..='\u{2fa1f}')
}

fn body_match(tokens: &str) -> String {
    if tokens.contains(' ') {
        let any_token = tokens.replace(' ', " OR ");
        format!("({tokens}) AND search_text:({any_token})")
    } else {
        format!("search_text:{tokens}")
    }
}

fn repair_search_text(tx: &rusqlite::Transaction<'_>, table: &'static str, all: bool) -> Result<()> {
    // A rowid scan avoids walking an index whose preview keys change as we write.
    let mut select = tx.prepare(&format!(
        "SELECT rowid, content FROM {table} NOT INDEXED WHERE ?1 OR instr(content, '<') > 0"
    ))?;
    let mut update = tx.prepare(&format!(
        "UPDATE {table} SET search_text = ?1, preview = ?2
         WHERE rowid = ?3 AND (?4 OR search_text IS NOT ?1)"
    ))?;
    let mut rows = select.query([all])?;
    while let Some(row) = rows.next()? {
        let text = extract_searchable_text(row_text(row, 1)?);
        update.execute(params![text, truncate_preview(&text, 120), row.get::<_, i64>(0)?, all])?;
    }
    Ok(())
}

fn replace_fts_rows(tx: &rusqlite::Transaction<'_>) -> Result<()> {
    tx.execute("DELETE FROM notes_fts", [])?;
    tx.execute(
        "INSERT INTO notes_fts(rowid, id, title, search_text)
         SELECT rowid, id, title, search_text FROM notes",
        [],
    )?;
    Ok(())
}

// A statement can complete without writing its row (e.g. a trigger using
// RAISE(IGNORE)). Never acknowledge a save or retire its source in that case.
fn require_changes(actual: usize, expected: usize) -> Result<()> {
    if actual != expected {
        return Err(rusqlite::Error::StatementChangedRows(actual));
    }
    Ok(())
}

impl Database {
    /// Opens writer and reader connections to `raynote.db`, applies PRAGMA optimizations,
    /// runs migrations gated by user_version, and initializes lazy in-memory caching.
    pub fn new(app_dir: PathBuf) -> Result<Self> {
        let db_path = app_dir.join("raynote.db");
        let mut writer = recovery::open(&app_dir)?;
        writer.pragma_update(None, "journal_mode", "WAL")?;
        writer.pragma_update(None, "synchronous", "FULL")?;
        #[cfg(target_os = "macos")]
        writer.pragma_update(None, "fullfsync", true)?;
        let _ = writer.pragma_update(None, "cache_size", -1000);
        let _ = writer.pragma_update(None, "temp_store", "MEMORY");
        let _ = writer.pragma_update(None, "mmap_size", 0);
        let _ = writer.pragma_update(None, "journal_size_limit", 8388608);

        writer.execute_batch(
            "CREATE TABLE IF NOT EXISTS notes (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL DEFAULT '',
                content TEXT NOT NULL DEFAULT '',
                preview TEXT NOT NULL DEFAULT '',
                search_text TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                is_pinned INTEGER NOT NULL DEFAULT 0
            );

            CREATE INDEX IF NOT EXISTS idx_notes_updated_at ON notes(updated_at DESC);

            CREATE TABLE IF NOT EXISTS trashed_notes (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                content TEXT NOT NULL,
                preview TEXT NOT NULL,
                search_text TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                is_pinned INTEGER NOT NULL,
                trashed_at TEXT NOT NULL
            );
            "
        )?;

        // A missing trigger can leave stale rows even when the FTS and source
        // row counts still match. Install and repair in one transaction so a
        // failed rebuild remains detectable on the next launch.
        const INSTALL_FTS: &str = "CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
                id UNINDEXED,
                title,
                search_text,
                tokenize='unicode61'
            );

            CREATE TRIGGER IF NOT EXISTS notes_fts_ai AFTER INSERT ON notes BEGIN
                INSERT INTO notes_fts(rowid, id, title, search_text)
                VALUES (new.rowid, new.id, new.title, new.search_text);
            END;

            CREATE TRIGGER IF NOT EXISTS notes_fts_ad AFTER DELETE ON notes BEGIN
                DELETE FROM notes_fts WHERE rowid = old.rowid;
            END;

            CREATE TRIGGER IF NOT EXISTS notes_fts_au AFTER UPDATE OF title, search_text ON notes
            WHEN old.title IS NOT new.title OR old.search_text IS NOT new.search_text
            BEGIN
                DELETE FROM notes_fts WHERE rowid = old.rowid;
                INSERT INTO notes_fts(rowid, id, title, search_text)
                VALUES (new.rowid, new.id, new.title, new.search_text);
            END;";
        let user_version: i32 = writer.pragma_query_value(None, "user_version", |r| r.get(0))?;
        if user_version >= 2 {
            let tx = writer.transaction()?;
            let missing_trigger: bool = tx.query_row(
                "SELECT count(*) < 3 FROM sqlite_master WHERE type='trigger' AND tbl_name='notes'
                 AND name IN ('notes_fts_ai','notes_fts_au','notes_fts_ad')",
                [], |row| row.get(0),
            )?;
            tx.execute_batch(INSTALL_FTS)?;
            if missing_trigger {
                replace_fts_rows(&tx)?;
            }
            tx.commit()?;
        }

        if user_version < 3 {
            let tx = writer.transaction()?;

            if user_version < 1 {
                // Ensure preview and search_text columns exist on legacy tables
                let _ = tx.execute("ALTER TABLE notes ADD COLUMN preview TEXT NOT NULL DEFAULT ''", []);
                let _ = tx.execute("ALTER TABLE notes ADD COLUMN search_text TEXT NOT NULL DEFAULT ''", []);

                // The v4 backfill below streams all old rows after installing FTS.
            }

            if user_version < 2 {
                // Drop old triggers and virtual table
                tx.execute_batch(
                    "DROP TRIGGER IF EXISTS notes_fts_ai;
                     DROP TRIGGER IF EXISTS notes_fts_ad;
                     DROP TRIGGER IF EXISTS notes_fts_au;
                     DROP TABLE IF EXISTS notes_fts;"
                )?;

                tx.execute_batch(INSTALL_FTS)?;

                // Populate notes_fts once for pre-existing notes
                tx.execute(
                    "INSERT INTO notes_fts(rowid, id, title, search_text)
                     SELECT rowid, id, title, search_text FROM notes",
                    [],
                )?;
            }

            if user_version < 3 {
                // idx_notes_pinned is provably redundant because (is_pinned DESC, updated_at DESC) is a left prefix of idx_notes_covering
                let _ = tx.execute("DROP INDEX IF EXISTS idx_notes_pinned", []);
                // Keep idx_notes_updated_at: updated_at alone is not a left prefix of idx_notes_covering (which starts with is_pinned)
                tx.execute(
                    "CREATE INDEX IF NOT EXISTS idx_notes_updated_at ON notes(updated_at DESC)",
                    [],
                )?;
            }

            tx.execute("PRAGMA user_version = 3", [])?;
            tx.commit()?;
        }

        if user_version < 4 {
            let tx = writer.transaction()?;
            repair_search_text(&tx, "notes", true)?;
            tx.pragma_update(None, "user_version", 4)?;
            tx.commit()?;
        }

        if user_version < 6 {
            let tx = writer.transaction()?;
            // Trash filters loaded titles locally. Remove the old body index, not the notes.
            tx.execute_batch(
                "DROP TRIGGER IF EXISTS trashed_notes_fts_ai;
                 DROP TRIGGER IF EXISTS trashed_notes_fts_ad;
                 DROP TABLE IF EXISTS trashed_notes_fts;",
            )?;
            tx.pragma_update(None, "user_version", 6)?;
            tx.commit()?;
        }

        if user_version < 7 {
            let tx = writer.transaction()?;
            // Earlier versions silently truncated Markdown following comparisons.
            // Active updates feed FTS via its trigger. Repair Trash before restore too.
            if user_version >= 4 {
                repair_search_text(&tx, "notes", false)?;
            }
            repair_search_text(&tx, "trashed_notes", false)?;
            tx.pragma_update(None, "user_version", 7)?;
            tx.commit()?;
        }

        // Legacy columns must exist before creating this index. Also restore it
        // if an otherwise current database is missing the index.
        writer.execute(
            "CREATE INDEX IF NOT EXISTS idx_notes_covering ON notes(is_pinned DESC, updated_at DESC, id, title, preview, created_at)",
            [],
        )?;

        // Open independent read-only connection
        let reader = Connection::open_with_flags(
            &db_path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        let _ = reader.pragma_update(None, "query_only", "true");
        let _ = reader.pragma_update(None, "cache_size", -256);

        recovery::mark_opened(&app_dir)?;
        let mut db = Database {
            damaged_drafts: 0,
            db_path,
            draft_lock: Mutex::new(()),
            writer: Mutex::new(writer),
            reader: Mutex::new(reader),
            meta_cache: RwLock::new(None),
            search_index_checked: AtomicBool::new(false),
            cache_gen: std::sync::atomic::AtomicU64::new(0),
        };
        db.replay_drafts()?;
        Ok(db)
    }

    // Ordinary note reads don't need FTS. Check it before the first body
    // search instead of counting two entire tables on every launch.
    fn ensure_search_index(&self) -> Result<()> {
        if self.search_index_checked.load(Ordering::Acquire) {
            return Ok(());
        }
        let mut conn = self.writer.lock().unwrap_or_else(|e| e.into_inner());
        if self.search_index_checked.load(Ordering::Relaxed) {
            return Ok(());
        }
        let notes_count: i64 = conn.query_row("SELECT COUNT(*) FROM notes", [], |row| row.get(0))?;
        let fts_count: i64 = conn.query_row("SELECT COUNT(*) FROM notes_fts", [], |row| row.get(0))?;
        if notes_count != fts_count {
            let tx = conn.transaction()?;
            replace_fts_rows(&tx)?;
            tx.commit()?;
        }
        self.search_index_checked.store(true, Ordering::Release);
        Ok(())
    }

    /// Completely rebuilds the SQLite FTS5 index from the `notes` table.
    /// Call this after any bulk restore or import operation.
    #[allow(dead_code)]
    pub fn rebuild_fts(&self) -> Result<()> {
        let mut conn = self.writer.lock().unwrap_or_else(|e| e.into_inner());
        let tx = conn.transaction()?;
        replace_fts_rows(&tx)?;
        tx.commit()?;
        self.invalidate_cache();
        Ok(())
    }

    /// Invalidates in-memory metadata cache when bulk operations occur.
    #[allow(dead_code)]
    pub fn invalidate_cache(&self) {
        if let Ok(mut lock) = self.meta_cache.write() {
            self.cache_gen.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            *lock = None;
        }
    }

    /// Returns the total number of notes in the database using a lightweight COUNT(*) query.
    pub fn get_note_count(&self) -> Result<usize> {
        let conn = self.reader.lock().unwrap_or_else(|e| e.into_inner());
        let count: i64 = conn.query_row("SELECT COUNT(*) FROM notes", [], |row| row.get(0))?;
        Ok(count as usize)
    }

    /// Returns Arc-wrapped note summaries WITHOUT copying the underlying Vec on cache hits.
    pub fn get_all_notes_arc(&self) -> Result<Arc<Vec<NoteSummary>>> {
        {
            if let Ok(lock) = self.meta_cache.read() {
                if let Some(ref cached) = *lock {
                    return Ok(Arc::clone(cached));
                }
            }
        }

        let conn = self.reader.lock().unwrap_or_else(|e| e.into_inner());
        // Another cold search may have populated this while we queued for the
        // reader. Reuse its allocation instead of duplicating the entire library.
        if let Some(cached) = self.meta_cache.read().unwrap_or_else(|e| e.into_inner()).as_ref() {
            return Ok(Arc::clone(cached));
        }

        // Record generation BEFORE running the SQL query to prevent race conditions
        let gen_before = self.cache_gen.load(std::sync::atomic::Ordering::SeqCst);

        let mut stmt = conn.prepare(
            "SELECT id, title, preview, created_at, updated_at, is_pinned
             FROM notes
             ORDER BY is_pinned DESC, updated_at DESC, id ASC"
        )?;

        let notes: Vec<NoteSummary> = stmt.query_map([], |row| {
            let title: String = row.get(1)?;
            let title_lower = normalize_query(&title);
            Ok(NoteSummary {
                id: row.get(0)?,
                title,
                title_lower,
                preview: row.get(2)?,
                created_at: row.get(3)?,
                updated_at: row.get(4)?,
                is_pinned: row.get::<_, i32>(5)? != 0,
            })
        })?.collect::<Result<Vec<_>>>()?;

        let arc = Arc::new(notes);
        if let Ok(mut lock) = self.meta_cache.write() {
            // Only populate cache if no concurrent write invalidated or updated it during our read query
            if self.cache_gen.load(std::sync::atomic::Ordering::SeqCst) == gen_before {
                *lock = Some(Arc::clone(&arc));
            }
        }

        Ok(arc)
    }

    /// Returns lightweight note summaries for external serialization.
    #[allow(dead_code)]
    pub fn get_all_notes(&self) -> Result<Vec<NoteSummary>> {
        let arc = self.get_all_notes_arc()?;
        Ok((*arc).clone())
    }

    /// Returns only the requested recent results, without warming the full search cache.
    pub fn get_recent_notes(&self, limit: usize) -> Result<Vec<SearchResult>> {
        Ok(self.get_recent_summaries(limit)?.into_iter().map(|note| SearchResult {
            id: note.id,
            title: note.title,
            snippet: note.preview,
            score: if note.is_pinned { 100.0 } else { 50.0 },
            match_type: "recent".to_string(),
            updated_at: note.updated_at,
            is_pinned: note.is_pinned,
        }).collect())
    }

    pub fn get_recent_summaries(&self, limit: usize) -> Result<Vec<NoteSummary>> {
        if let Ok(cache) = self.meta_cache.read() {
            if let Some(notes) = cache.as_ref() {
                return Ok(notes.iter().take(limit).cloned().collect());
            }
        }

        let conn = self.reader.lock().unwrap_or_else(|e| e.into_inner());
        let mut stmt = conn.prepare_cached(
            "SELECT id, title, preview, created_at, updated_at, is_pinned
             FROM notes
             ORDER BY is_pinned DESC, updated_at DESC, id ASC
             LIMIT ?1",
        )?;
        let rows = stmt.query_map([i64::try_from(limit).unwrap_or(i64::MAX)], |row| {
            let title: String = row.get(1)?;
            Ok(NoteSummary {
                id: row.get(0)?,
                title_lower: normalize_query(&title),
                title,
                preview: row.get(2)?,
                created_at: row.get(3)?,
                updated_at: row.get(4)?,
                is_pinned: row.get::<_, i32>(5)? != 0,
            })
        })?;
        rows.collect()
    }

    /// Keyset navigation for Option+Up / Option+Down across all notes in (is_pinned DESC, updated_at DESC, id ASC) order.
    /// Reuse a warm, sorted cache. Cold navigation should never load every preview.
    pub fn get_adjacent_note(&self, current_id: &str, direction: &str) -> Result<Option<String>> {
        if let Some(notes) = self.meta_cache.read().unwrap_or_else(|e| e.into_inner()).as_ref() {
            let target = match notes.iter().position(|n| n.id == current_id) {
                None => 0,
                Some(i) if direction == "prev" => (i + notes.len() - 1) % notes.len(),
                Some(i) => (i + 1) % notes.len(),
            };
            return Ok(notes.get(target).map(|n| n.id.clone()));
        }

        let mut reader = self.reader.lock().unwrap_or_else(|e| e.into_inner());
        let conn = reader.transaction()?;
        let current: Option<(i32, String)> = conn
            .prepare_cached("SELECT is_pinned, updated_at FROM notes WHERE id = ?1")?
            .query_row([current_id], |row| Ok((row.get(0)?, row.get(1)?)))
            .optional()?;
        let Some((is_pinned, updated_at)) = current else {
            return conn.query_row(
                "SELECT id FROM notes ORDER BY is_pinned DESC, updated_at DESC, id ASC LIMIT 1",
                [], |row| row.get(0),
            ).optional();
        };

        let target_id: Option<String> = if direction == "prev" {
            let mut stmt = conn.prepare_cached(
                "SELECT id FROM (
                     SELECT id FROM notes WHERE is_pinned = ?1 AND updated_at = ?2 AND id < ?3 ORDER BY is_pinned ASC, updated_at ASC, id DESC LIMIT 1
                 ) UNION ALL SELECT id FROM (
                     SELECT id FROM notes WHERE is_pinned = ?1 AND updated_at > ?2 ORDER BY is_pinned ASC, updated_at ASC, id DESC LIMIT 1
                 ) UNION ALL SELECT id FROM (
                     SELECT id FROM notes WHERE is_pinned > ?1 ORDER BY is_pinned ASC, updated_at ASC, id DESC LIMIT 1
                 ) LIMIT 1",
            )?;
            let found: Option<String> = stmt.query_row(
                params![is_pinned, updated_at, current_id],
                |r| r.get(0),
            ).optional()?;
            match found {
                Some(id) => Some(id),
                None => {
                    let mut wrap_stmt = conn.prepare_cached(
                        "SELECT id FROM notes ORDER BY is_pinned ASC, updated_at ASC, id DESC LIMIT 1",
                    )?;
                    wrap_stmt.query_row([], |r| r.get(0)).optional()?
                }
            }
        } else {
            let mut stmt = conn.prepare_cached(
                "SELECT id FROM (
                     SELECT id FROM notes WHERE is_pinned = ?1 AND updated_at = ?2 AND id > ?3 ORDER BY is_pinned DESC, updated_at DESC, id ASC LIMIT 1
                 ) UNION ALL SELECT id FROM (
                     SELECT id FROM notes WHERE is_pinned = ?1 AND updated_at < ?2 ORDER BY is_pinned DESC, updated_at DESC, id ASC LIMIT 1
                 ) UNION ALL SELECT id FROM (
                     SELECT id FROM notes WHERE is_pinned < ?1 ORDER BY is_pinned DESC, updated_at DESC, id ASC LIMIT 1
                 ) LIMIT 1",
            )?;
            let found: Option<String> = stmt.query_row(
                params![is_pinned, updated_at, current_id],
                |r| r.get(0),
            ).optional()?;
            match found {
                Some(id) => Some(id),
                None => {
                    let mut wrap_stmt = conn.prepare_cached(
                        "SELECT id FROM notes ORDER BY is_pinned DESC, updated_at DESC, id ASC LIMIT 1",
                    )?;
                    wrap_stmt.query_row([], |r| r.get(0)).optional()?
                }
            }
        };

        Ok(target_id)
    }

    /// High-performance hybrid relevance-ranked search engine:
    /// (a) Fast title-only scoring with 0 heap allocations per note (exact, prefix, substring, all-words).
    /// (b) Fuzzy title search ONLY triggered if cheap title matching produces fewer than `limit` candidates.
    /// (c) Sub-millisecond FTS5 query on reader connection using quoted prefix tokens with snippet().
    /// (d) Cheaply score candidates, partition top-K via `select_nth_unstable_by`, and build SearchResult
    ///     structures ONLY for the final K results.
    pub fn search_documents(&self, query: &str, limit: usize) -> Result<Vec<SearchResult>> {
        self.search_documents_inner(
            query, limit,
            #[cfg(test)]
            &mut SearchStageTimings::default(),
        )
    }

    #[cfg(test)]
    pub fn search_documents_profiled(
        &self, query: &str, limit: usize,
    ) -> Result<(Vec<SearchResult>, SearchStageTimings)> {
        let started = std::time::Instant::now();
        let mut timings = SearchStageTimings::default();
        let results = self.search_documents_inner(query, limit, &mut timings)?;
        timings.total_ns = started.elapsed().as_nanos() as u64;
        Ok((results, timings))
    }

    fn search_documents_inner(
        &self,
        query: &str,
        limit: usize,
        #[cfg(test)] timings: &mut SearchStageTimings,
    ) -> Result<Vec<SearchResult>> {
        #[cfg(test)]
        let started = std::time::Instant::now();
        let trimmed_query = query.trim();

        // 1. Empty query falls back to recents directly
        if trimmed_query.is_empty() {
            return self.get_recent_notes(limit);
        }

        let norm_query = normalize_query(trimmed_query);
        #[cfg(test)]
        { timings.setup_ns = started.elapsed().as_nanos() as u64; }
        #[cfg(test)]
        let started = std::time::Instant::now();
        let all_notes = self.get_all_notes_arc()?;
        #[cfg(test)]
        { timings.cache_fetch_ns = started.elapsed().as_nanos() as u64; }
        let limit = limit.min(all_notes.len());
        if limit == 0 {
            return Ok(Vec::new());
        }

        // 2. Non-empty query with no alphanumeric FTS tokens (emoji, symbols, quotes only)
        if norm_query.is_empty() {
            let query_words: Vec<&str> = trimmed_query.split_whitespace().collect();
            let query_lower = trimmed_query.to_lowercase();
            let mut matches = Vec::new();
            for note in all_notes.iter() {
                let title_lower = note.title.to_lowercase();
                let is_match = if query_words.len() > 1 {
                    query_words.iter().all(|w| title_lower.contains(&w.to_lowercase()))
                } else {
                    title_lower.contains(&query_lower)
                };

                if is_match {
                    let pinned_bonus = if note.is_pinned { 15.0 } else { 0.0 };
                    let recency_bonus = calculate_recency_bonus(&note.updated_at);
                    matches.push(SearchResult {
                        id: note.id.clone(),
                        title: note.title.clone(),
                        snippet: note.preview.clone(),
                        score: 500.0 + pinned_bonus + recency_bonus,
                        match_type: "title_substring".to_string(),
                        updated_at: note.updated_at.clone(),
                        is_pinned: note.is_pinned,
                    });
                    if matches.len() >= limit {
                        break;
                    }
                }
            }
            return Ok(matches);
        }

        #[cfg(test)]
        let started = std::time::Instant::now();
        let query_tokens = tokenize(&norm_query);

        struct ScoredCandidate {
            note_idx: usize,
            score: f64,
            match_type: &'static str,
            fts_snippet: Option<String>,
        }

        let mut candidates: Vec<ScoredCandidate> = Vec::with_capacity(limit * 2);
        let mut strong_titles = 0;
        let mut positions = std::collections::HashMap::with_capacity(limit * 2);
        let bonus = |note: &NoteSummary| {
            calculate_recency_bonus(&note.updated_at) + if note.is_pinned { 15.0 } else { 0.0 }
        };

        for (idx, note) in all_notes.iter().enumerate() {
            let (base_score, match_type) = score_title_match(&norm_query, &query_tokens, &note.title_lower, false);
            if base_score >= 50.0 {
                if match_type != "partial_title" {
                    strong_titles += 1;
                }
                positions.insert(idx, candidates.len());
                candidates.push(ScoredCandidate {
                    note_idx: idx,
                    score: base_score + bonus(note),
                    match_type,
                    fts_snippet: None,
                });
            }
        }

        // A partial title scores below a complete body or fuzzy match. Only
        // full title matches can satisfy the limit and skip the later passes.
        if strong_titles < limit {
            for (idx, note) in all_notes.iter().enumerate() {
                let existing = positions.get(&idx).copied();
                if existing.is_some_and(|pos| candidates[pos].match_type != "partial_title") {
                    continue;
                }
                let (base_score, match_type) = score_title_fuzzy(&norm_query, &query_tokens, &note.title_lower);
                if base_score >= 50.0 {
                    let candidate = ScoredCandidate {
                        note_idx: idx,
                        score: base_score + bonus(note),
                        match_type,
                        fts_snippet: None,
                    };
                    if let Some(pos) = existing {
                        candidates[pos] = candidate;
                    } else {
                        positions.insert(idx, candidates.len());
                        candidates.push(candidate);
                    }
                }
            }
        }

        #[cfg(test)]
        { timings.title_pass_ns = started.elapsed().as_nanos() as u64; }
        #[cfg(test)]
        let started = std::time::Instant::now();
        let unspaced = trimmed_query.chars().any(is_unspaced_script);
        // Keep single-byte typeahead title-only. FTS prefixes start at three letters.
        if strong_titles < limit && norm_query.len() >= 2 {
            let clean_fts = sanitize_fts5_query(trimmed_query);
            if !clean_fts.is_empty() && !unspaced {
                // A body result needs at least one hit in the body. Otherwise
                // unicode61 can turn unrelated titles into "content" matches
                // by dropping significant vowel marks. A multiword query may
                // still span the title and the body.
                let indic = trimmed_query.chars().any(|c| matches!(c, '\u{0900}'..='\u{09ff}' | '\u{0b00}'..='\u{0b7f}'));
                let mut body_query = body_match(&clean_fts);
                if indic {
                    for form in indic_spellings(trimmed_query).into_iter().skip(1) {
                        let tokens = fts_tokens(&form);
                        if !tokens.is_empty() && tokens != clean_fts {
                            body_query = format!("({body_query}) OR ({})", body_match(&tokens));
                        }
                    }
                }
                self.ensure_search_index()?;
                let conn = self.reader.lock().unwrap_or_else(|e| e.into_inner());
                let mut sql = String::from(
                    "SELECT f.id, snippet(notes_fts, 2, '', '', '…', 15), rank
                     FROM notes_fts f WHERE notes_fts MATCH ?1",
                );
                let mut args = vec![rusqlite::types::Value::Text(body_query)];
                if indic {
                    static WORDS: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
                        regex::Regex::new(r"[\p{Devanagari}\p{Bengali}\p{Oriya}]+").unwrap()
                    });
                    // Check the un-tokenized source before applying the UI result limit.
                    for word in WORDS.find_iter(trimmed_query) {
                        let mut checks = Vec::new();
                        for spelling in indic_spellings(word.as_str()) {
                            args.push(spelling.into());
                            let n = args.len();
                            checks.push(format!("instr(f.search_text, ?{n})"));
                            if clean_fts.contains(' ') {
                                checks.push(format!("instr(f.title, ?{n})"));
                            }
                        }
                        sql.push_str(&format!(" AND ({})", checks.join(" OR ")));
                    }
                }
                sql.push_str(" ORDER BY rank LIMIT ?");
                args.push(((limit * 2) as i64).into());
                let mut stmt = conn.prepare(&sql)?;
                let mut rows = stmt.query(rusqlite::params_from_iter(args))?;
                while let Some(row) = rows.next()? {
                    let fts_id = row_text(row, 0)?;
                    let Some(idx) = all_notes.iter().position(|n| n.id == fts_id) else {
                        continue;
                    };
                    let snippet = row.get::<_, String>(1)?;
                    let fts_score = (-row.get::<_, f64>(2)?).max(0.0) * 10.0;
                    let body_score = 200.0 + fts_score + bonus(&all_notes[idx]);
                    if let Some(&pos) = positions.get(&idx) {
                        let candidate = &mut candidates[pos];
                        if candidate.match_type == "partial_title" {
                            candidate.score = body_score;
                            candidate.match_type = "content";
                        } else {
                            candidate.score += fts_score + 50.0;
                        }
                        candidate.fts_snippet = Some(snippet);
                    } else {
                        candidates.push(ScoredCandidate {
                            note_idx: idx,
                            score: body_score,
                            match_type: "content",
                            fts_snippet: Some(snippet),
                        });
                    }
                }
            }
        }

        if strong_titles < limit && unspaced {
            // Scan the extracted text. Every word must appear in the note, with
            // at least one of them in its body.
            let clean = icu_normalizer::ComposingNormalizer::new_nfc().normalize(trimmed_query);
            let words: Vec<&str> = clean.split_whitespace().collect();
            let position = |n: usize| format!("instr(lower(search_text), lower(?{n}))");
            let all: Vec<String> = (1..=words.len())
                .map(|n| format!("({0} OR instr(lower(title), lower(?{n})))", position(n))).collect();
            let any: Vec<String> = (1..=words.len()).map(position).collect();
            let sql = format!(
                "SELECT id, substr(search_text, max(1, max({0}) - 20), 80) FROM notes
                 WHERE {1} AND ({2}) ORDER BY is_pinned DESC, updated_at DESC LIMIT {3}",
                // max() with one argument is an aggregate, so always give it two.
                format!("0, {}", any.join(", ")), all.join(" AND "), any.join(" OR "), limit * 2,
            );
            let conn = self.reader.lock().unwrap_or_else(|e| e.into_inner());
            let mut stmt = conn.prepare(&sql)?;
            let mut rows = stmt.query(rusqlite::params_from_iter(words))?;
            while let Some(row) = rows.next()? {
                let id = row_text(row, 0)?;
                let Some(idx) = all_notes.iter().position(|n| n.id == id) else { continue };
                let snippet = Some(row.get::<_, String>(1)?);
                if let Some(&pos) = positions.get(&idx) {
                    let candidate = &mut candidates[pos];
                    if candidate.match_type == "partial_title" {
                        candidate.score = 200.0 + bonus(&all_notes[idx]);
                        candidate.match_type = "content";
                    }
                    candidate.fts_snippet = snippet;
                } else {
                    candidates.push(ScoredCandidate {
                        note_idx: idx, score: 200.0 + bonus(&all_notes[idx]),
                        match_type: "content", fts_snippet: snippet,
                    });
                }
            }
        }

        #[cfg(test)]
        { timings.fts_query_ns = started.elapsed().as_nanos() as u64; }
        #[cfg(test)]
        let started = std::time::Instant::now();
        if candidates.len() > limit {
            candidates.select_nth_unstable_by(limit, |a, b| {
                b.score
                    .partial_cmp(&a.score)
                    .unwrap_or(std::cmp::Ordering::Equal)
                    .then_with(|| all_notes[b.note_idx].is_pinned.cmp(&all_notes[a.note_idx].is_pinned))
                    .then_with(|| all_notes[b.note_idx].updated_at.cmp(&all_notes[a.note_idx].updated_at))
                    .then_with(|| all_notes[a.note_idx].id.cmp(&all_notes[b.note_idx].id))
            });
            candidates.truncate(limit);
        }

        candidates.sort_by(|a, b| {
            b.score
                .partial_cmp(&a.score)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| all_notes[b.note_idx].is_pinned.cmp(&all_notes[a.note_idx].is_pinned))
                .then_with(|| all_notes[b.note_idx].updated_at.cmp(&all_notes[a.note_idx].updated_at))
                .then_with(|| all_notes[a.note_idx].id.cmp(&all_notes[b.note_idx].id))
        });

        #[cfg(test)]
        { timings.merge_sort_ns = started.elapsed().as_nanos() as u64; }
        #[cfg(test)]
        let started = std::time::Instant::now();
        let results: Vec<SearchResult> = candidates
            .into_iter()
            .map(|c| {
                let note = &all_notes[c.note_idx];
                let snippet = c.fts_snippet.unwrap_or_else(|| note.preview.clone());
                SearchResult {
                    id: note.id.clone(),
                    title: note.title.clone(),
                    snippet,
                    score: c.score,
                    match_type: c.match_type.to_string(),
                    updated_at: note.updated_at.clone(),
                    is_pinned: note.is_pinned,
                }
            })
            .collect();

        #[cfg(test)]
        { timings.snippet_build_ns = started.elapsed().as_nanos() as u64; }
        Ok(results)
    }

    /// Stream a single WAL snapshot, without locking the interactive reader
    /// while writing export files. Return the snapshot size even on early stop.
    pub fn for_each_export_note(
        &self,
        mut visit: impl FnMut(usize, &str, &str) -> bool,
    ) -> Result<usize> {
        let mut conn = Connection::open_with_flags(
            &self.db_path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        conn.pragma_update(None, "cache_size", -256)?;
        let tx = conn.transaction()?;
        let total = tx.query_row("SELECT count(*) FROM notes", [], |row| row.get::<_, i64>(0))? as usize;
        let mut stmt = tx.prepare(
            "SELECT title, content FROM notes ORDER BY is_pinned DESC, updated_at DESC, id ASC",
        )?;
        let mut rows = stmt.query([])?;
        let mut index = 0;
        while let Some(row) = rows.next()? {
            if !visit(index, row_text(row, 0)?, row_text(row, 1)?) {
                break;
            }
            index += 1;
        }
        Ok(total)
    }

    /// Fetches ONE note's full content on demand via reader connection
    pub fn get_note(&self, id: &str) -> Result<Option<Note>> {
        self.get_note_if_changed(id, None)
    }

    /// Always refresh metadata, including pin state. Only omit the body if
    /// the caller already owns an unmodified copy of this exact revision.
    pub fn get_note_if_changed(
        &self,
        id: &str,
        known_updated_at: Option<&str>,
    ) -> Result<Option<Note>> {
        let conn = self.reader.lock().unwrap_or_else(|e| e.into_inner());
        let mut stmt = conn.prepare_cached(
            "SELECT id, title, CASE WHEN updated_at = ?2 THEN '' ELSE content END,
                    preview, created_at, updated_at, is_pinned
             FROM notes WHERE id = ?1"
        )?;

        let mut notes = stmt.query_map(params![id, known_updated_at], |row| {
            Ok(Note {
                id: row.get(0)?,
                title: row.get(1)?,
                content: row.get(2)?,
                preview: row.get(3)?,
                created_at: row.get(4)?,
                updated_at: row.get(5)?,
                is_pinned: row.get::<_, i32>(6)? != 0,
            })
        })?;

        match notes.next() {
            Some(note) => Ok(Some(note?)),
            None => Ok(None),
        }
    }

    /// Inserts a newly generated note row into SQLite and patches meta_cache in-place.
    pub fn create_note(&self, note: &Note) -> Result<()> {
        self.create_note_with_preview(note).map(|_| ())
    }

    pub fn create_note_with_preview(&self, note: &Note) -> Result<String> {
        let search_text = extract_searchable_text(&note.content);
        let preview = if note.preview.is_empty() {
            truncate_preview(&search_text, 120)
        } else {
            note.preview.clone()
        };

        let conn = self.writer.lock().unwrap_or_else(|e| e.into_inner());
        {
            let inserted = conn.execute(
                "INSERT INTO notes (id, title, content, preview, search_text, created_at, updated_at, is_pinned)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![
                    note.id,
                    note.title,
                    note.content,
                    preview,
                    search_text,
                    note.created_at,
                    note.updated_at,
                    note.is_pinned as i32,
                ],
            )?;
            require_changes(inserted, 1)?;
        }

        // Bump cache generation and patch cache in-place inside the SAME write lock critical section
        if let Ok(mut lock) = self.meta_cache.write() {
            self.cache_gen.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            if let Some(ref mut arc) = *lock {
                let vec = Arc::make_mut(arc);
                // Idempotent: remove any existing entry with the same ID before inserting
                vec.retain(|n| n.id != note.id);
                let title_lower = normalize_query(&note.title);
                let summary = NoteSummary {
                    id: note.id.clone(),
                    title: note.title.clone(),
                    title_lower,
                    preview: preview.clone(),
                    created_at: note.created_at.clone(),
                    updated_at: note.updated_at.clone(),
                    is_pinned: note.is_pinned,
                };
                insert_sorted(vec, summary);
            }
        }

        Ok(preview)
    }

    /// Updates title, content, computed preview, search_text, and updated_at timestamp for a note in SQLite.
    /// Parses JSON AST before acquiring writer lock and patches meta_cache in-place.
    /// Returns the updated RFC3339 timestamp.
    pub fn update_note(&self, id: &str, title: &str, content: &str) -> Result<String> {
        self.update_note_if_current(id, title, content, None)?
            .ok_or(rusqlite::Error::QueryReturnedNoRows)
    }

    /// A stale revision returns Ok(None). A deleted note returns QueryReturnedNoRows.
    /// The revision check and write share a transaction, including across processes.
    pub fn update_note_if_current(
        &self,
        id: &str,
        title: &str,
        content: &str,
        expected_updated_at: Option<&str>,
    ) -> Result<Option<String>> {
        let search_text = extract_searchable_text(content);
        let preview = truncate_preview(&search_text, 120);
        let title_trimmed = title.trim();

        let mut conn = self.writer.lock().unwrap_or_else(|e| e.into_inner());
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let current: String = tx.query_row(
            "SELECT updated_at FROM notes WHERE id = ?1", [id], |row| row.get(0),
        )?;
        if expected_updated_at.is_some_and(|expected| expected != current) {
            return Ok(None);
        }
        let now = crate::timestamp::next_revision(&current);
        let updated = tx.execute(
            "UPDATE notes SET title = CASE WHEN length(trim(?1)) > 0 THEN ?1 ELSE title END, content = ?2, preview = ?3, search_text = ?4, updated_at = ?5 WHERE id = ?6",
            params![title_trimmed, content, preview, search_text, now, id],
        )?;
        require_changes(updated, 1)?;
        tx.commit()?;

        // Bump cache generation and patch cache in-place inside the SAME write lock critical section
        if let Ok(mut lock) = self.meta_cache.write() {
            self.cache_gen.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            if let Some(ref mut arc) = *lock {
                let vec = Arc::make_mut(arc);
                if let Some(pos) = vec.iter().position(|n| n.id == id) {
                    let is_pinned = vec[pos].is_pinned;
                    let created_at = vec[pos].created_at.clone();
                    let final_title = if title_trimmed.is_empty() {
                        vec[pos].title.clone()
                    } else {
                        title_trimmed.to_string()
                    };
                    vec.remove(pos);
                    let title_lower = normalize_query(&final_title);
                    let summary = NoteSummary {
                        id: id.to_string(),
                        title: final_title,
                        title_lower,
                        preview,
                        created_at,
                        updated_at: now.clone(),
                        is_pinned,
                    };
                    insert_sorted(vec, summary);
                }
            }
        }

        Ok(Some(now))
    }

    /// Moves a note into Trash atomically. The active table's triggers remove it from search.
    pub fn delete_note(&self, id: &str) -> Result<()> {
        let mut conn = self.writer.lock().unwrap_or_else(|e| e.into_inner());
        let tx = conn.transaction()?;
        let copied = tx.execute(
            "INSERT INTO trashed_notes (id, title, content, preview, search_text, created_at, updated_at, is_pinned, trashed_at)
             SELECT id, title, content, preview, search_text, created_at, updated_at, is_pinned, ?2
             FROM notes WHERE id = ?1",
            params![id, crate::timestamp::now()],
        )?;
        // Repeating a completed delete is a no-op. An existing source must
        // have a Trash copy before it can be removed.
        if copied == 0 {
            let exists: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM notes WHERE id = ?1)", [id], |row| row.get(0),
            )?;
            if exists {
                return Err(rusqlite::Error::StatementChangedRows(copied));
            }
        } else {
            let deleted = tx.execute("DELETE FROM notes WHERE id = ?1", params![id])?;
            require_changes(deleted, copied)?;
        }
        tx.commit()?;

        // Bump cache generation and patch cache in-place inside the SAME write lock critical section
        if let Ok(mut lock) = self.meta_cache.write() {
            self.cache_gen.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            if let Some(ref mut arc) = *lock {
                let vec = Arc::make_mut(arc);
                vec.retain(|n| n.id != id);
            }
        }

        Ok(())
    }

    pub fn list_trashed_notes(&self) -> Result<Vec<TrashedNoteSummary>> {
        let conn = self.reader.lock().unwrap_or_else(|e| e.into_inner());
        let mut stmt = conn.prepare_cached(
            "SELECT id, title FROM trashed_notes ORDER BY trashed_at DESC, id ASC",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(TrashedNoteSummary { id: row.get(0)?, title: row.get(1)? })
        })?;
        rows.collect()
    }

    pub fn restore_trashed_note(&self, id: &str) -> Result<()> {
        let mut conn = self.writer.lock().unwrap_or_else(|e| e.into_inner());
        let tx = conn.transaction()?;
        let inserted = tx.execute(
            "INSERT INTO notes (id, title, content, preview, search_text, created_at, updated_at, is_pinned)
             SELECT id, title, content, preview, search_text, created_at, updated_at, is_pinned
             FROM trashed_notes WHERE id = ?1",
            params![id],
        )?;
        if inserted == 0 {
            return Err(rusqlite::Error::QueryReturnedNoRows);
        }
        let deleted = tx.execute("DELETE FROM trashed_notes WHERE id = ?1", params![id])?;
        require_changes(deleted, inserted)?;
        tx.commit()?;
        self.invalidate_cache();
        Ok(())
    }

    pub fn purge_trashed_note(&self, id: &str) -> Result<()> {
        let conn = self.writer.lock().unwrap_or_else(|e| e.into_inner());
        let deleted = conn.execute("DELETE FROM trashed_notes WHERE id = ?1", params![id])?;
        if deleted == 0 {
            return Err(rusqlite::Error::QueryReturnedNoRows);
        }
        Ok(())
    }

    pub fn restore_all_trashed_notes(&self) -> Result<usize> {
        let mut conn = self.writer.lock().unwrap_or_else(|e| e.into_inner());
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let expected: i64 = tx.query_row("SELECT COUNT(*) FROM trashed_notes", [], |r| r.get(0))?;
        let restored = tx.execute(
            "INSERT INTO notes (id, title, content, preview, search_text, created_at, updated_at, is_pinned)
             SELECT id, title, content, preview, search_text, created_at, updated_at, is_pinned
             FROM trashed_notes",
            [],
        )?;
        require_changes(restored, expected as usize)?;
        let deleted = tx.execute("DELETE FROM trashed_notes", [])?;
        require_changes(deleted, restored)?;
        tx.commit()?;
        if restored > 0 {
            self.invalidate_cache();
        }
        Ok(restored)
    }

    /// Permanently deletes only the notes included in the confirmation.
    pub fn purge_trashed_notes(&self, ids: &[String]) -> Result<usize> {
        let mut conn = self.writer.lock().unwrap_or_else(|e| e.into_inner());
        let tx = conn.transaction()?;
        let mut deleted = 0;
        {
            let mut delete = tx.prepare("DELETE FROM trashed_notes WHERE id = ?1")?;
            for id in ids {
                deleted += delete.execute(params![id])?;
            }
        }
        tx.commit()?;
        Ok(deleted)
    }

    /// Toggles the is_pinned boolean flag for a note and updates meta_cache in-place with re-sorting.
    pub fn toggle_pin(&self, id: &str) -> Result<bool> {
        let conn = self.writer.lock().unwrap_or_else(|e| e.into_inner());
        let new_pinned = {
            let current: i32 = conn.query_row(
                "SELECT is_pinned FROM notes WHERE id = ?1",
                params![id],
                |row| row.get(0),
            )?;
            let new_pinned = current == 0;
            conn.execute(
                "UPDATE notes SET is_pinned = ?1 WHERE id = ?2",
                params![new_pinned as i32, id],
            )?;
            new_pinned
        };

        // Bump cache generation and patch cache in-place inside the SAME write lock critical section
        if let Ok(mut lock) = self.meta_cache.write() {
            self.cache_gen.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            if let Some(ref mut arc) = *lock {
                let vec = Arc::make_mut(arc);
                if let Some(pos) = vec.iter().position(|n| n.id == id) {
                    let mut note = vec.remove(pos);
                    note.is_pinned = new_pinned;
                    insert_sorted(vec, note);
                }
            }
        }

        Ok(new_pinned)
    }
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod regressions;
