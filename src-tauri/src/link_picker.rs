//! Bounded [[ suggestions. Link search intentionally considers only the title
//! and preview, with no recency bonus. ⌘P additionally searches body text.
use crate::database::{Database, NoteSummary};
use icu_normalizer::DecomposingNormalizer;
use regex::Regex;
use serde::Serialize;
use std::sync::{atomic::Ordering, Arc, Mutex, OnceLock};

#[derive(Serialize)]
struct LinkItem {
    id: String,
    title: String,
    is_pinned: bool,
}

#[derive(Serialize)]
pub struct LinkPage {
    items: Vec<LinkItem>,
    total: usize,
    generation: u64,
}

struct Ranking {
    query: String,
    generation: u64,
    indices: Arc<Vec<usize>>,
}

// One search order per app. Do not retain an Arc to all summaries between
// pages, because a concurrent save would have to clone the whole library.
#[derive(Clone, Default)]
pub struct LinkPickerCache(Arc<Mutex<Option<Ranking>>>);

#[tauri::command]
pub async fn get_note_link_page(
    db: tauri::State<'_, Arc<Database>>,
    cache: tauri::State<'_, LinkPickerCache>,
    query: String,
    offset: usize,
    limit: usize,
) -> Result<LinkPage, String> {
    let db = db.inner().clone();
    let cache = cache.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        cache
            .page(&db, &query, offset, limit)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

impl LinkPickerCache {
    fn page(
        &self,
        db: &Database,
        query: &str,
        offset: usize,
        limit: usize,
    ) -> rusqlite::Result<LinkPage> {
        let limit = limit.clamp(1, 30);
        let query = query.trim();
        let generation = db.cache_gen.load(Ordering::SeqCst);
        if query.is_empty() {
            // Use the covering index for arbitrary scrollbar jumps. The two
            // reads share a snapshot and never materialize every preview.
            let mut conn = db.reader.lock().unwrap_or_else(|e| e.into_inner());
            let tx = conn.transaction()?;
            let total = tx
                .query_row("SELECT COUNT(*) FROM notes", [], |row| row.get::<_, i64>(0))?
                as usize;
            let mut stmt = tx.prepare_cached(
                "SELECT id, title, is_pinned FROM notes
                 ORDER BY is_pinned DESC, updated_at DESC, id ASC
                 LIMIT ?1 OFFSET ?2",
            )?;
            let items = stmt
                .query_map([limit as i64, offset.min(total) as i64], |row| {
                    Ok(LinkItem {
                        id: row.get(0)?,
                        title: row.get(1)?,
                        is_pinned: row.get(2)?,
                    })
                })?
                .collect::<rusqlite::Result<_>>()?;
            return Ok(LinkPage {
                items,
                total,
                generation,
            });
        }

        let notes = db.get_all_notes_arc()?;
        let cached = self
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .filter(|r| {
                r.generation == generation
                    && r.query == query
                    && generation == db.cache_gen.load(Ordering::SeqCst)
            })
            .map(|r| r.indices.clone());
        let indices = cached.unwrap_or_else(|| {
            let indices = Arc::new(rank(query, &notes));
            if generation == db.cache_gen.load(Ordering::SeqCst) {
                *self.0.lock().unwrap_or_else(|e| e.into_inner()) = Some(Ranking {
                    generation,
                    query: query.to_owned(),
                    indices: indices.clone(),
                });
            }
            indices
        });
        let items = indices
            .iter()
            .skip(offset)
            .take(limit)
            .map(|&i| {
                let note = &notes[i];
                LinkItem {
                    id: note.id.clone(),
                    title: note.title.clone(),
                    is_pinned: note.is_pinned,
                }
            })
            .collect();
        Ok(LinkPage {
            items,
            total: indices.len(),
            generation,
        })
    }
}

// Keep normalization and UTF-16 length penalties aligned with searchRanking.ts.
// The frontend already normalizes the query once, before sending it to Rust.
fn normalize(text: &str) -> String {
    if text.is_ascii() {
        let mut out = String::with_capacity(text.len());
        let mut space = false;
        for byte in text.bytes() {
            if byte.is_ascii_alphanumeric() {
                if space {
                    out.push(' ');
                }
                out.push(byte.to_ascii_lowercase() as char);
                space = false;
            } else {
                space = !out.is_empty();
            }
        }
        return out;
    }
    static SEPARATORS: OnceLock<Regex> = OnceLock::new();
    let text = text
        .replace('ß', "ss")
        .replace(['æ', 'Æ'], "ae")
        .replace(['œ', 'Œ'], "oe");
    let nfd = DecomposingNormalizer::new_nfd()
        .normalize_iter(text.chars())
        .filter(|c| !('\u{300}'..='\u{36f}').contains(c))
        .collect::<String>()
        .to_lowercase();
    SEPARATORS
        .get_or_init(|| Regex::new(r"[^\p{L}\p{N}]+").unwrap())
        .replace_all(&nfd, " ")
        .trim()
        .to_owned()
}

fn rank(query: &str, notes: &[NoteSummary]) -> Vec<usize> {
    let tokens: Vec<_> = query.split_whitespace().collect();
    let len = query.encode_utf16().count();
    let mut matched = Vec::new();
    for (index, note) in notes.iter().enumerate() {
        let title = normalize(if note.title.is_empty() {
            "Untitled Note"
        } else {
            &note.title
        });
        let title_len = title.encode_utf16().count();
        let score = if title == query {
            1000.0
        } else if title.starts_with(query) {
            800.0 - (title_len - len).min(50) as f64 * 0.5
        } else if title.contains(query) {
            650.0 - (title_len - len).min(50) as f64 * 0.3
        } else if tokens
            .iter()
            .all(|q| title.split_whitespace().any(|t| t.starts_with(q)))
        {
            let coverage =
                len.saturating_sub(tokens.len().saturating_sub(1)) as f64 / title_len.max(1) as f64;
            500.0 + coverage.min(1.0) * 50.0
        } else if let Some(sim) = fuzzy(&tokens, &title) {
            350.0 + sim * 100.0
        } else {
            let preview = normalize(&note.preview);
            if preview.is_empty() {
                continue;
            }
            if preview.contains(query) {
                250.0
            } else if tokens.iter().all(|q| preview.contains(q)) {
                200.0
            } else {
                let partial = tokens.iter().filter(|&&q| title.contains(q)).count();
                120.0 * (partial as f64 / tokens.len() as f64)
            }
        };
        if score >= 50.0 {
            matched.push((index, score + if note.is_pinned { 15.0 } else { 0.0 }));
        }
    }
    matched.sort_unstable_by(|a, b| b.1.total_cmp(&a.1).then(a.0.cmp(&b.0)));
    matched.into_iter().map(|(i, _)| i).collect()
}

fn fuzzy(tokens: &[&str], title: &str) -> Option<f64> {
    let mut sum = 0.0;
    for &q in tokens {
        let len = q.encode_utf16().count();
        let allowed = match len {
            0..=3 => 0,
            4..=6 => 1,
            _ => 2,
        };
        let mut best = 0.0_f64;
        let mut accepted = false;
        for t in title.split_whitespace() {
            if q == t {
                best = 1.0;
                accepted = true;
                break;
            }
            let max_len = len.max(t.encode_utf16().count());
            let diff = q.chars().count().abs_diff(t.chars().count());
            if diff > allowed && diff * 5 > max_len {
                continue;
            }
            let dist = if diff <= 2 && max_len <= 48 {
                crate::search::damerau_levenshtein(q, t)
            } else {
                long_distance(q, t)
            };
            best = best.max(1.0 - dist as f64 / max_len as f64);
            accepted |= dist <= allowed;
        }
        if !accepted && best < 0.8 {
            return None;
        }
        sum += best;
    }
    Some(sum / tokens.len() as f64)
}

// The fixed-size ⌘P scorer excludes long words and length differences >2.
// Links also accept similarity >=80%. Three rows preserve transpositions
// without allocating a quadratic edit-distance matrix.
fn long_distance(a: &str, b: &str) -> usize {
    let b: Vec<_> = b.chars().collect();
    let mut prev: Vec<usize> = (0..=b.len()).collect();
    let mut older = vec![0; prev.len()];
    let mut row = vec![0; prev.len()];
    let mut last = None;
    for (i, c) in a.chars().enumerate() {
        row[0] = i + 1;
        for (j, &d) in b.iter().enumerate() {
            let mut value = (prev[j + 1].min(row[j]) + 1).min(prev[j] + usize::from(c != d));
            if j > 0 && c == b[j - 1] && last == Some(d) {
                value = value.min(older[j - 1] + 1);
            }
            row[j + 1] = value;
        }
        last = Some(c);
        std::mem::swap(&mut prev, &mut older);
        std::mem::swap(&mut prev, &mut row);
    }
    prev[b.len()]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picker_pages_the_complete_library_and_refreshes_after_writes() {
        let dir = std::env::temp_dir().join(format!("raynote_links_{}", uuid::Uuid::new_v4()));
        let db = Database::new(dir.clone()).unwrap();
        db.writer.lock().unwrap().execute_batch(
            "WITH RECURSIVE numbers(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM numbers WHERE n<125)
             INSERT INTO notes (id, title, preview, created_at, updated_at, is_pinned)
             SELECT printf('%03d', n), printf('Note %03d', n),
                CASE WHEN n=125 THEN 'Meeting agenda' ELSE '' END, '2026', '2026', n=56
             FROM numbers;"
        ).unwrap();
        let cache = LinkPickerCache::default();
        for query in ["", "note"] {
            let mut seen = vec![];
            for offset in (0..125).step_by(30) {
                let page = cache.page(&db, query, offset, 10000).unwrap();
                assert_eq!(page.total, 125);
                assert!(page.items.len() <= 30);
                seen.extend(page.items.into_iter().map(|item| item.id));
            }
            assert_eq!(seen[0], "056");
            seen.sort();
            assert_eq!(
                seen,
                (1..=125).map(|id| format!("{id:03}")).collect::<Vec<_>>()
            );
        }
        let result = cache.page(&db, "agenda", 0, 30).unwrap();
        assert_eq!(result.items[0].id, "125");
        assert_eq!(result.total, 1);
        let body = serde_json::to_string(&result).unwrap();
        assert!(!body.contains("Meeting"));
        assert!(!body.contains("updated_at"));
        db.delete_note("125").unwrap();
        let changed = cache.page(&db, "agenda", 0, 30).unwrap();
        assert_ne!(result.generation, changed.generation);
        assert_eq!(changed.total, 0);
        assert_eq!(cache.page(&db, "", usize::MAX, 30).unwrap().items.len(), 0);
        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn preserves_link_ranking_and_normalization() {
        let notes: Vec<_> = [
            ("Plan", "Review design"),
            ("Design review", ""),
            ("review and design", ""),
            ("Design-review notes", ""),
            ("Planning design review", ""),
            ("Design reivew", ""),
            ("Désign / review!", ""),
            ("Design", "Brief"),
            ("Plan", "Design review"),
            ("Plan", ""),
        ]
        .iter()
        .enumerate()
        .map(|(i, &(title, preview))| NoteSummary {
            id: i.to_string(),
            title: title.to_owned(),
            title_lower: String::new(),
            preview: preview.to_owned(),
            created_at: String::new(),
            updated_at: String::new(),
            is_pinned: i == 6,
        })
        .collect();
        assert_eq!(rank("design review", &notes), [6, 1, 3, 4, 2, 5, 8, 0, 7]);
        assert_eq!(
            normalize(" Café / Œuvre-ß + Æther 你好"),
            "cafe oeuvre ss aether 你好"
        );
        assert_eq!(normalize("e\u{301}lan"), "elan");
        let long = "internationalization".repeat(3);
        assert_eq!(long_distance(&long, &long.replacen("ti", "it", 1)), 1);
        assert!(fuzzy(&[&long], &long[3..]).is_some());
        assert!(fuzzy(&["review"], "reivew").is_some());
        assert!(fuzzy(&["cat"], "cut").is_none());
    }
}
