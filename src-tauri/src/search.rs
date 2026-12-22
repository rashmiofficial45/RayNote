//! RayNote Search Engine & Relevance Ranking Module (search.rs)
//!
//! Features:
//! - Multi-tiered Relevance Scoring:
//!   1. Exact Title Match (highest priority)
//!   2. Title Prefix Match
//!   3. Title Substring Match
//!   4. Order-Independent Multi-Word Title Match
//!   5. Typo-Tolerant / Fuzzy Title Match
//!   6. Contextual Content & FTS Matches
//!   7. Partial Token Matches
//! - Secondary Signals: Pinned status and Recency (strictly bounded so recency cannot outrank title relevance).
//! - Deterministic Output: Stable tie-breaking guarantees predictable results.
//! - Contextual Snippet Generator: Extracts search-term centered snippets without full document payloads.

use serde::{Deserialize, Serialize};

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq)]
pub struct SearchResult {
    pub id: String,
    pub title: String,
    pub snippet: String,
    pub score: f64,
    pub match_type: String,
    pub updated_at: String,
    pub is_pinned: bool,
}

/// Normalizes text for comparison:
/// - Case-insensitive (lowercase)
/// - Strips diacritics/accents (e.g. é -> e)
/// - Collapses multiple spaces and trims
/// - Strips punctuation characters
pub fn normalize_query(s: &str) -> String {
    let s = icu_normalizer::ComposingNormalizer::new_nfc().normalize(s);
    let mut out = String::with_capacity(s.len());
    let mut last_was_space = false;

    for c in s.chars().flat_map(char::to_lowercase) {
        match c {
            'ß' => {
                out.push_str("ss");
                last_was_space = false;
                continue;
            }
            'æ' | 'Æ' => {
                out.push_str("ae");
                last_was_space = false;
                continue;
            }
            'œ' | 'Œ' => {
                out.push_str("oe");
                last_was_space = false;
                continue;
            }
            _ => {}
        }

        let normalized_char = match c {
            'À'..='Å' | 'à'..='å' => 'a',
            'Ç' | 'ç' => 'c',
            'È'..='Ë' | 'è'..='ë' => 'e',
            'Ì'..='Ï' | 'ì'..='ï' => 'i',
            'Ñ' | 'ñ' => 'n',
            'Ò'..='Ö' | 'ò'..='ö' => 'o',
            'Ù'..='Ü' | 'ù'..='ü' => 'u',
            'Ý' | 'ý' | 'ÿ' => 'y',
            other => other.to_ascii_lowercase(),
        };

        if normalized_char.is_alphanumeric() || matches!(normalized_char, '\u{093c}' | '\u{09bc}' | '\u{0b3c}') {
            out.push(normalized_char);
            last_was_space = false;
        } else if (normalized_char.is_whitespace() || normalized_char == '-' || normalized_char == '_')
            && !last_was_space
            && !out.is_empty()
        {
            out.push(' ');
            last_was_space = true;
        }
    }

    out.trim().to_string()
}

/// Tokenizes a string into non-empty alphanumeric words.
pub fn tokenize(s: &str) -> Vec<String> {
    normalize_query(s)
        .split_whitespace()
        .map(|w| w.to_string())
        .collect()
}

/// Calculates Damerau-Levenshtein distance between two short strings for typo tolerance.
/// Uses fixed stack buffers to perform 0 heap allocations.
pub fn damerau_levenshtein(s1: &str, s2: &str) -> usize {
    let len1 = s1.chars().count();
    let len2 = s2.chars().count();

    if len1 == 0 {
        return len2;
    }
    if len2 == 0 {
        return len1;
    }

    if (len1 as isize - len2 as isize).abs() > 2 {
        return 99;
    }

    if len1 > 48 || len2 > 48 {
        return 99;
    }

    let mut chars1 = ['\0'; 48];
    let mut chars2 = ['\0'; 48];
    for (i, c) in s1.chars().enumerate() {
        chars1[i] = c;
    }
    for (j, c) in s2.chars().enumerate() {
        chars2[j] = c;
    }

    // Adjacent transposition depends on just two preceding rows. Maximum
    // distance is 48, so three byte rows replace the 19 KiB usize matrix.
    let mut older = &mut [0u8; 49];
    let mut prev = &mut [0u8; 49];
    let mut next = &mut [0u8; 49];
    for (j, cell) in prev.iter_mut().enumerate().take(len2 + 1) {
        *cell = j as u8;
    }
    for i in 1..=len1 {
        next[0] = i as u8;
        for j in 1..=len2 {
            let cost = u8::from(chars1[i - 1] != chars2[j - 1]);
            let mut best = (prev[j] + 1).min(next[j - 1] + 1).min(prev[j - 1] + cost);
            if i > 1 && j > 1 && chars1[i - 1] == chars2[j - 2] && chars1[i - 2] == chars2[j - 1] {
                best = best.min(older[j - 2] + 1);
            }
            next[j] = best;
        }
        (older, prev, next) = (prev, next, older);
    }
    usize::from(prev[len2])
}

/// Computes normalized similarity between 0.0 and 1.0.
pub fn token_similarity(s1: &str, s2: &str) -> f64 {
    if s1 == s2 {
        return 1.0;
    }
    let dist = damerau_levenshtein(s1, s2);
    if dist == 99 {
        return 0.0;
    }
    let max_len = s1.chars().count().max(s2.chars().count());
    1.0 - (dist as f64 / max_len as f64)
}

/// Fast non-fuzzy title relevance scoring (exact, prefix, substring, all-words, partial tokens).
/// Performs zero heap allocations and returns borrowed static string for match_type.
pub fn score_title_match(
    norm_query: &str,
    query_tokens: &[String],
    norm_title: &str,
    allow_fuzzy: bool,
) -> (f64, &'static str) {
    if norm_title.is_empty() || norm_query.is_empty() {
        return (0.0, "unmatched");
    }

    // 1. Exact Title Match (Highest Score)
    if norm_title == norm_query {
        return (1000.0, "exact_title");
    }

    // 2. Title Starts With Query (Prefix)
    if norm_title.starts_with(norm_query) {
        let length_penalty = ((norm_title.len() - norm_query.len()) as f64).min(50.0) * 0.5;
        return (800.0 - length_penalty, "title_prefix");
    }

    // 3. Title Contains Complete Query Substring
    if norm_title.contains(norm_query) {
        let length_penalty = ((norm_title.len() - norm_query.len()) as f64).min(50.0) * 0.3;
        return (650.0 - length_penalty, "title_substring");
    }

    // 4. All Query Words Match Title (Order-Independent)
    if !query_tokens.is_empty()
        && query_tokens.iter().all(|q_tok| {
            norm_title
                .split_whitespace()
                .any(|t_tok| t_tok == q_tok.as_str() || t_tok.starts_with(q_tok.as_str()))
        })
    {
        let matched_chars: usize = query_tokens.iter().map(|w| w.len()).sum();
        let total_chars = norm_title.len().max(1);
        let coverage = (matched_chars as f64 / total_chars as f64).min(1.0);
        return (500.0 + coverage * 50.0, "title_words");
    }

    if allow_fuzzy {
        let (f_score, f_type) = score_title_fuzzy(norm_query, query_tokens, norm_title);
        if f_score >= 50.0 {
            return (f_score, f_type);
        }
    }

    // 5. Partial Query Tokens in Title
    if !query_tokens.is_empty() {
        let title_matches = query_tokens
            .iter()
            .filter(|q_tok| norm_title.contains(q_tok.as_str()))
            .count();
        if title_matches > 0 {
            let ratio = title_matches as f64 / query_tokens.len() as f64;
            let score = 120.0 * ratio;
            if score >= 50.0 {
                return (score, "partial_title");
            }
        }
    }

    (0.0, "unmatched")
}

/// Computes typo-tolerant title match using stack-allocated Damerau-Levenshtein.
pub fn score_title_fuzzy(
    _norm_query: &str,
    query_tokens: &[String],
    norm_title: &str,
) -> (f64, &'static str) {
    if query_tokens.is_empty() || norm_title.is_empty() {
        return (0.0, "unmatched");
    }

    let mut total_sim = 0.0;
    let mut matched_count = 0;

    for q_tok in query_tokens {
        let query_len = q_tok.chars().count();
        let max_allowed_dist = if query_len <= 3 {
            0
        } else if query_len <= 6 {
            1
        } else {
            2
        };

        let mut best_word_sim = 0.0;
        let mut min_dist = 99;

        for t_tok in norm_title.split_whitespace() {
            if q_tok == t_tok {
                min_dist = 0;
                best_word_sim = 1.0;
                break;
            }
            let title_len = t_tok.chars().count();
            let diff = query_len.abs_diff(title_len);
            let longest = query_len.max(title_len);
            // Distance is at least the length difference. Skip only if neither
            // acceptance rule can succeed. Keep the exact similarity of matches.
            if diff > 2 || longest > 48 || (diff > max_allowed_dist && diff * 5 > longest) {
                continue;
            }
            let dist = damerau_levenshtein(q_tok, t_tok);
            if dist < min_dist {
                min_dist = dist;
            }
            let max_len = query_len.max(title_len);
            let sim = if max_len > 0 {
                1.0 - (dist as f64 / max_len as f64)
            } else {
                1.0
            };
            if sim > best_word_sim {
                best_word_sim = sim;
            }
        }

        if min_dist > max_allowed_dist && best_word_sim < 0.80 {
            return (0.0, "unmatched");
        }
        matched_count += 1;
        total_sim += best_word_sim;
    }

    if matched_count == query_tokens.len() {
        let avg_sim = total_sim / query_tokens.len() as f64;
        (350.0 + avg_sim * 100.0, "fuzzy_title")
    } else {
        (0.0, "unmatched")
    }
}

/// Internal document candidate representation for scoring.
#[allow(dead_code)]
pub struct DocumentCandidate<'a> {
    pub id: &'a str,
    pub title: &'a str,
    pub search_text: &'a str,
    pub preview: &'a str,
    pub updated_at: &'a str,
    pub is_pinned: bool,
    pub fts_snippet: Option<&'a str>,
}

/// Calculates the relevance score of a document against a search query.
/// Returns (score, match_type).
#[allow(dead_code)]
pub fn score_document(
    query_raw: &str,
    candidate: &DocumentCandidate,
) -> (f64, String) {
    let norm_query = normalize_query(query_raw);
    if norm_query.is_empty() {
        // Empty query: sorted by pinned & recency
        let base = if candidate.is_pinned { 100.0 } else { 50.0 };
        return (base, "recent".to_string());
    }

    let query_tokens = tokenize(&norm_query);
    let norm_title = normalize_query(candidate.title);
    let title_tokens = tokenize(&norm_title);
    let norm_content = normalize_query(candidate.search_text);

    let mut base_score = 0.0;
    let mut match_type = "unmatched".to_string();

    // ── 1. Exact Title Match (Highest Score) ──
    if norm_title == norm_query {
        base_score = 1000.0;
        match_type = "exact_title".to_string();
    }
    // ── 2. Title Starts With Query (Prefix) ──
    else if norm_title.starts_with(&norm_query) {
        let length_penalty = ((norm_title.len() - norm_query.len()) as f64).min(50.0) * 0.5;
        base_score = 800.0 - length_penalty;
        match_type = "title_prefix".to_string();
    }
    // ── 3. Title Contains Complete Query Substring ──
    else if norm_title.contains(&norm_query) {
        let length_penalty = ((norm_title.len() - norm_query.len()) as f64).min(50.0) * 0.3;
        base_score = 650.0 - length_penalty;
        match_type = "title_substring".to_string();
    }
    // ── 4. All Query Words Match Title (Order-Independent) ──
    else if !query_tokens.is_empty()
        && query_tokens.iter().all(|q_tok| {
            title_tokens.iter().any(|t_tok| t_tok == q_tok || t_tok.starts_with(q_tok))
        })
    {
        let matched_chars: usize = query_tokens.iter().map(|w| w.len()).sum();
        let total_chars = norm_title.len().max(1);
        let coverage = (matched_chars as f64 / total_chars as f64).min(1.0);
        base_score = 500.0 + coverage * 50.0;
        match_type = "title_words".to_string();
    }
    // ── 5. Typo-Tolerant Title Match ──
    else if !query_tokens.is_empty() {
        let mut total_sim = 0.0;
        let mut matched_count = 0;

        for q_tok in &query_tokens {
            let mut best_word_sim = 0.0;
            for t_tok in &title_tokens {
                let sim = token_similarity(q_tok, t_tok);
                if sim > best_word_sim {
                    best_word_sim = sim;
                }
            }
            // Allow 1 typo for words of len 4-6, 2 typos for longer
            let max_allowed_dist = if q_tok.chars().count() <= 3 {
                0
            } else if q_tok.chars().count() <= 6 {
                1
            } else {
                2
            };

            let dist = title_tokens
                .iter()
                .map(|t| damerau_levenshtein(q_tok, t))
                .min()
                .unwrap_or(99);

            if dist <= max_allowed_dist || best_word_sim >= 0.80 {
                matched_count += 1;
                total_sim += best_word_sim;
            }
        }

        if matched_count == query_tokens.len() {
            let avg_sim = total_sim / query_tokens.len() as f64;
            base_score = 350.0 + avg_sim * 100.0;
            match_type = "fuzzy_title".to_string();
        }
    }

    // ── 6. Full Content Matches ──
    if base_score == 0.0 {
        if candidate.fts_snippet.is_some() {
            base_score = 200.0;
            match_type = "content".to_string();
        } else if !norm_content.is_empty() {
            // Exact phrase in content
            if norm_content.contains(&norm_query) {
                base_score = 250.0;
                match_type = "content".to_string();
            }
            // All query tokens in content
            else if !query_tokens.is_empty()
                && query_tokens.iter().all(|q_tok| norm_content.contains(q_tok))
            {
                base_score = 200.0;
                match_type = "content".to_string();
            }
            // Partial query tokens in title
            else {
                let title_matches = query_tokens
                    .iter()
                    .filter(|q_tok| norm_title.contains(q_tok.as_str()))
                    .count();
                if title_matches > 0 {
                    let ratio = title_matches as f64 / query_tokens.len() as f64;
                    base_score = 120.0 * ratio;
                    match_type = "partial_title".to_string();
                }
            }
        }
    }

    // Return unmatched if below threshold
    if base_score < 50.0 {
        return (0.0, "unmatched".to_string());
    }

    // ── Secondary Ranking Signals (Strictly bounded) ──
    // Pinned bonus: small boost (+15.0)
    let pinned_bonus = if candidate.is_pinned { 15.0 } else { 0.0 };

    // Recency bonus: max 10.0 so it NEVER overrides a title match
    let recency_bonus = calculate_recency_bonus(candidate.updated_at);

    let final_score = base_score + pinned_bonus + recency_bonus;
    (final_score, match_type)
}

pub fn calculate_recency_bonus(updated_at_str: &str) -> f64 {
    recency_at(updated_at_str, time::OffsetDateTime::now_utc())
}

fn recency_at(updated_at_str: &str, now: time::OffsetDateTime) -> f64 {
    use time::format_description::well_known::Rfc3339;
    if let Ok(updated) = time::OffsetDateTime::parse(updated_at_str, &Rfc3339) {
        let age_hours = (now - updated).whole_hours();
        if age_hours <= 24 {
            10.0
        } else if age_hours <= 168 {
            5.0 // within 7 days
        } else if age_hours <= 720 {
            2.0 // within 30 days
        } else {
            0.5
        }
    } else {
        0.0
    }
}

/// Generates a human-readable contextual snippet centered around the matching query terms.
#[allow(dead_code)]
pub fn generate_contextual_snippet(
    search_text: &str,
    query_raw: &str,
    fts_snippet: Option<&str>,
    preview: &str,
    max_len: usize,
) -> String {
    // 1. If FTS snippet is present, format it
    if let Some(fts_snip) = fts_snippet {
        if !fts_snip.trim().is_empty() {
            return fts_snip.trim().to_string();
        }
    }

    let norm_query = normalize_query(query_raw);
    let tokens = tokenize(&norm_query);
    if tokens.is_empty() || search_text.is_empty() {
        return truncate_text(preview, max_len);
    }

    // Find the earliest match of any query token in the original text
    let lower_text = search_text.to_lowercase();
    let mut best_match: Option<(usize, usize)> = None; // (char_start, char_len)

    // Check full query phrase first
    if let Some(byte_pos) = lower_text.find(&norm_query) {
        let char_pos = lower_text[..byte_pos].chars().count();
        let char_len = norm_query.chars().count();
        best_match = Some((char_pos, char_len));
    } else {
        for tok in &tokens {
            if let Some(byte_pos) = lower_text.find(tok) {
                let char_pos = lower_text[..byte_pos].chars().count();
                let char_len = tok.chars().count();
                if best_match.is_none() || char_pos < best_match.unwrap().0 {
                    best_match = Some((char_pos, char_len));
                }
            }
        }
    }

    if let Some((match_char_idx, match_char_len)) = best_match {
        let chars: Vec<char> = search_text.chars().collect();
        let total_chars = chars.len();

        if total_chars == 0 {
            return truncate_text(preview, max_len);
        }

        let chars_before = max_len / 3;
        let mut start_idx = match_char_idx.saturating_sub(chars_before);

        // Snap start_idx to the next space so we don't awkwardly split words in half
        if start_idx > 0 && start_idx < match_char_idx {
            if let Some(space_offset) = chars[start_idx..match_char_idx].iter().position(|&c| c == ' ') {
                start_idx = start_idx + space_offset + 1;
            }
        }

        let chars_after = max_len.saturating_sub(match_char_idx.saturating_sub(start_idx) + match_char_len);
        let end_idx = (match_char_idx + match_char_len + chars_after).min(total_chars);

        if start_idx >= end_idx {
            return truncate_text(preview, max_len);
        }

        let snippet_str: String = chars[start_idx..end_idx].iter().collect();
        let trimmed = snippet_str.trim();

        let mut result = String::new();
        if start_idx > 0 {
            result.push('…');
        }
        result.push_str(trimmed);
        if end_idx < total_chars {
            result.push('…');
        }
        return result;
    }

    truncate_text(preview, max_len)
}

#[allow(dead_code)]
fn truncate_text(s: &str, max_len: usize) -> String {
    let trimmed = s.trim();
    if trimmed.chars().count() <= max_len {
        return trimmed.to_string();
    }
    let truncated: String = trimmed.chars().take(max_len).collect();
    format!("{}…", truncated.trim_end())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_normalization() {
        assert_eq!(normalize_query("  RayNote: Feature  Audit! "), "raynote feature audit");
        assert_eq!(normalize_query("café résumé"), "cafe resume");
        assert_eq!(normalize_query("⌘K Find & Replace"), "k find replace");
    }

    #[test]
    fn test_damerau_levenshtein() {
        assert_eq!(damerau_levenshtein("performace", "performance"), 1);
        assert_eq!(damerau_levenshtein("audit", "audit"), 0);
        assert_eq!(damerau_levenshtein("teh", "the"), 1); // transposition
    }

    #[test]
    fn test_ranking_exact_title_ranks_first() {
        let doc1 = DocumentCandidate {
            id: "1",
            title: "Performance Audit",
            search_text: "Some content here",
            preview: "preview",
            updated_at: "2026-10-10T00:00:00Z",
            is_pinned: false,
            fts_snippet: None,
        };
        let doc2 = DocumentCandidate {
            id: "2",
            title: "Performance Audit & Roadmap",
            search_text: "Some content here",
            preview: "preview",
            updated_at: "2026-10-10T12:00:00Z", // more recent!
            is_pinned: true,
            fts_snippet: None,
        };

        let (score1, type1) = score_document("Performance Audit", &doc1);
        let (score2, _) = score_document("Performance Audit", &doc2);

        assert_eq!(type1, "exact_title");
        assert!(score1 > score2, "Exact title match (score1={}) must beat prefix match with pinned/recency (score2={})", score1, score2);
    }

    #[test]
    fn test_ranking_title_prefix_outranks_content_match() {
        let title_doc = DocumentCandidate {
            id: "1",
            title: "RayNote Performance Guide",
            search_text: "overview",
            preview: "preview",
            updated_at: "2026-09-01T00:00:00Z", // old note
            is_pinned: false,
            fts_snippet: None,
        };
        let content_doc = DocumentCandidate {
            id: "2",
            title: "Daily Standup Notes",
            search_text: "Discussed raynote performance improvements today.",
            preview: "Discussed raynote performance...",
            updated_at: "2026-10-10T12:00:00Z", // brand new note
            is_pinned: true,
            fts_snippet: Some("Discussed raynote performance"),
        };

        let (score_title, _) = score_document("raynote", &title_doc);
        let (score_content, _) = score_document("raynote", &content_doc);

        assert!(score_title > score_content, "Title prefix match ({}) must outrank content match ({}) despite recency", score_title, score_content);
    }

    #[test]
    fn test_order_independent_words_in_title() {
        let doc = DocumentCandidate {
            id: "1",
            title: "RayNote: Feature Audit & Performance Roadmap",
            search_text: "body text",
            preview: "preview",
            updated_at: "2026-10-10T00:00:00Z",
            is_pinned: false,
            fts_snippet: None,
        };

        let (score, match_type) = score_document("performance audit feature", &doc);
        assert_eq!(match_type, "title_words");
        assert!(score >= 500.0);
    }

    #[test]
    fn test_typo_tolerant_match() {
        let doc = DocumentCandidate {
            id: "1",
            title: "Performance Audit",
            search_text: "Detailed benchmark report",
            preview: "preview",
            updated_at: "2026-10-10T00:00:00Z",
            is_pinned: false,
            fts_snippet: None,
        };

        let (score, match_type) = score_document("performace audit", &doc);
        assert_eq!(match_type, "fuzzy_title");
        assert!(score >= 350.0);
    }

    #[test]
    fn test_unrelated_query_is_unmatched() {
        let doc = DocumentCandidate {
            id: "1",
            title: "Shopping List",
            search_text: "Apples, bananas, milk",
            preview: "Apples, bananas...",
            updated_at: "2026-10-10T00:00:00Z",
            is_pinned: false,
            fts_snippet: None,
        };

        let (score, match_type) = score_document("quantum computing", &doc);
        assert_eq!(match_type, "unmatched");
        assert_eq!(score, 0.0);
    }

    #[test]
    fn test_deterministic_ranking() {
        let doc = DocumentCandidate {
            id: "1",
            title: "Performance Guide",
            search_text: "Eviction algorithms",
            preview: "Eviction algorithms",
            updated_at: "2026-10-10T00:00:00Z",
            is_pinned: false,
            fts_snippet: None,
        };

        let (s1, _) = score_document("performance", &doc);
        let (s2, _) = score_document("performance", &doc);
        assert_eq!(s1, s2);
    }

    #[test]
    fn test_snippet_multibyte_utf8_boundary() {
        // "📘" is 4 bytes (indices 0..4).
        // Let's position "en" so approx = pos - 36 lands at index 1, 2, or 3!
        // "📘" = 4 bytes. Add 34 'a's: 4 + 34 = 38 bytes.
        // Add "en" at index 38.
        // chars_before = 110 / 3 = 36.
        // approx = 38 - 36 = 2!
        // Index 2 is in the middle of '📘'!
        let mut text = String::from("📘");
        text.push_str(&"a".repeat(34));
        text.push_str("en");
        let snippet = generate_contextual_snippet(&text, "en", None, &text, 110);
        assert!(!snippet.is_empty());
    }

    #[test]
    fn test_diacritics_matching_bidirectional() {
        let doc = DocumentCandidate {
            id: "cafe-1",
            title: "Café au Lait Recipe",
            search_text: "Making traditional café au lait with chicory",
            preview: "Making traditional café au lait...",
            updated_at: "2026-10-10T00:00:00Z",
            is_pinned: false,
            fts_snippet: None,
        };

        // Query without accent matches title with accent
        let (score1, match_type1) = score_document("cafe", &doc);
        assert_eq!(match_type1, "title_prefix");
        assert!(score1 >= 750.0);

        // Query with accent matches title with accent
        let (score2, match_type2) = score_document("café", &doc);
        assert_eq!(match_type2, "title_prefix");
        assert_eq!(score1, score2);

        // German eszett and ligature normalization
        assert_eq!(normalize_query("Straße"), "strasse");
        assert_eq!(normalize_query("Encyclopædia"), "encyclopaedia");
        assert_eq!(normalize_query("Cœur"), "coeur");
    }

    #[test]
    fn test_empty_and_whitespace_query_fallbacks() {
        let doc = DocumentCandidate {
            id: "1",
            title: "Quick Ideas",
            search_text: "Some random notes",
            preview: "Some random notes",
            updated_at: "2026-10-10T00:00:00Z",
            is_pinned: false,
            fts_snippet: None,
        };

        let (score_empty, type_empty) = score_document("", &doc);
        assert_eq!(type_empty, "recent");
        assert_eq!(score_empty, 50.0);

        let (score_spaces, type_spaces) = score_document("    \t\n  ", &doc);
        assert_eq!(type_spaces, "recent");
        assert_eq!(score_spaces, 50.0);

        let (score_punct, type_punct) = score_document("!@#$%^&*()", &doc);
        assert_eq!(type_punct, "recent");
        assert_eq!(score_punct, 50.0);
    }

    #[test]
    fn test_snippet_generation_boundary_conditions() {
        let text = "Short note";
        let snippet = generate_contextual_snippet(text, "short", None, text, 100);
        assert_eq!(snippet, "Short note");

        // Query not present in text should fallback to beginning preview
        let snippet_missing = generate_contextual_snippet("Alpha beta gamma delta", "omega", None, "Alpha preview", 50);
        assert!(!snippet_missing.is_empty());

        // Empty document text
        let snippet_empty = generate_contextual_snippet("", "query", None, "", 100);
        assert_eq!(snippet_empty, "");
    }
    #[test]
    fn audit_fix_non_latin_titles_are_case_insensitive() {
        for (title, query) in [("МОСКВА", "москва"), ("ΑΘΗΝΑ", "αθηνα")] {
            let doc = DocumentCandidate {
                id: "exact", title, search_text: "body", preview: "body",
                updated_at: "2026-11-03T00:00:00Z", is_pinned: false, fts_snippet: None,
            };
            assert_eq!(score_document(query, &doc).1, "exact_title");
        }
    }

}

#[test]
fn rolling_distance_matches_full_matrix_including_transpositions() {
    fn reference(a: &str, b: &str) -> usize {
        let a: Vec<_> = a.chars().collect();
        let b: Vec<_> = b.chars().collect();
        if a.is_empty() || b.is_empty() {
            return a.len().max(b.len());
        }
        if a.len().abs_diff(b.len()) > 2 || a.len().max(b.len()) > 48 {
            return 99;
        }
        let mut d = vec![vec![0; b.len() + 1]; a.len() + 1];
        for (i, row) in d.iter_mut().enumerate() {
            row[0] = i;
        }
        for j in 1..=b.len() {
            d[0][j] = j;
        }
        for i in 1..=a.len() {
            for j in 1..=b.len() {
                d[i][j] = (d[i - 1][j] + 1)
                    .min(d[i][j - 1] + 1)
                    .min(d[i - 1][j - 1] + usize::from(a[i - 1] != b[j - 1]));
                if i > 1 && j > 1 && a[i - 1] == b[j - 2] && a[i - 2] == b[j - 1] {
                    d[i][j] = d[i][j].min(1 + d[i - 2][j - 2]);
                }
            }
        }
        d[a.len()][b.len()]
    }
    let values = [
        "",
        "a",
        "ba",
        "ab",
        "abcd",
        "å日b",
        "åb日",
        "design",
        "desgin",
        "🖊筆",
        "筆🖊",
        &"字".repeat(48),
        &"字".repeat(49),
    ];
    for a in values {
        for b in values {
            assert_eq!(damerau_levenshtein(a, b), reference(a, b));
        }
    }
}

#[test]
fn recency_handles_legacy_offsets_and_whole_hour_boundaries() {
    use time::{OffsetDateTime, SignedDuration};
    let base = OffsetDateTime::UNIX_EPOCH;
    for (hours, expected) in [(24, 10.0), (25, 5.0), (168, 5.0), (169, 2.0), (720, 2.0), (721, 0.5)] {
        let now = base + SignedDuration::hours(hours) + SignedDuration::minutes(59);
        for stamp in ["1970-01-01T00:00:00Z", "1970-01-01T05:30:00.000000+05:30"] {
            assert_eq!(recency_at(stamp, now), expected);
        }
    }
    assert_eq!(recency_at("invalid", base), 0.0);
}
