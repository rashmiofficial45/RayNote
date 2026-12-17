//! Keep the durable SQLite body in the original, self-contained TipTap format.
//! IPC and temporary recovery files can instead share exact inline image bytes.
use super::Database;
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(untagged)]
enum Image {
    Existing(usize),
    Inline(String),
}

#[derive(Deserialize)]
pub struct MediaTransfer {
    images: Vec<Image>,
    order: Vec<usize>,
}

pub(super) struct PackedImages {
    pub images: Vec<String>,
    pub order: Vec<usize>,
}

const MAX_EXPANDED: usize = 512 * 1024 * 1024;
const STALE: &str = "MEDIA_BASE_UNAVAILABLE";

fn sources(mut body: &str) -> impl Iterator<Item = &str> {
    std::iter::from_fn(move || {
        let marker = body.find("\"src\":\"data:image/")?;
        body = &body[marker + 7..];
        let (src, rest) = body.split_once('"')?;
        body = rest;
        Some(src)
    })
}

pub(super) fn expand(
    template: &str,
    images: &[impl AsRef<str>],
    order: &[usize],
) -> Option<String> {
    let size = order.iter().try_fold(template.len(), |total, &slot| {
        total.checked_add(images.get(slot)?.as_ref().len())
    })?;
    if size > MAX_EXPANDED {
        return None;
    }
    // Validate a shared URL once even if it occurs hundreds of times.
    for src in images {
        let src = src.as_ref();
        if !src.starts_with("data:image/") || src.bytes().any(|c| matches!(c, b'"' | b'\\' | 0)) {
            return None;
        }
    }
    let mut out = String::with_capacity(size);
    let mut parts = template.split('\0');
    out.push_str(parts.next()?);
    for &slot in order {
        let image = images[slot].as_ref();
        let next = parts.next()?;
        if !out.ends_with("\"src\":\"") || !next.starts_with('"') {
            return None;
        }
        out.push_str(image);
        out.push_str(next);
    }
    if parts.next().is_some() {
        return None;
    }
    Some(out)
}

impl MediaTransfer {
    pub(super) fn resolve(
        self,
        db: &Database,
        id: &str,
        base: Option<&str>,
    ) -> Result<PackedImages, String> {
        if self.order.len() > 4096 || self.images.len() > self.order.len() {
            return Err(STALE.into());
        }
        if !self.images.iter().any(|v| matches!(v, Image::Existing(_))) {
            return self.resolve_against("");
        }
        // Only borrow the matching SQLite row while copying referenced images.
        // A miss asks the client to resend inline with its original revision.
        let conn = db.reader.lock().unwrap_or_else(|e| e.into_inner());
        let mut stmt = conn
            .prepare_cached("SELECT content FROM notes WHERE id=?1 AND updated_at=?2")
            .map_err(|_| STALE)?;
        let mut rows = stmt
            .query(rusqlite::params![id, base.ok_or(STALE)?])
            .map_err(|_| STALE)?;
        let row = rows.next().map_err(|_| STALE)?.ok_or(STALE)?;
        self.resolve_against(super::row_text(row, 0).map_err(|_| STALE)?)
    }

    fn resolve_against(self, prior: &str) -> Result<PackedImages, String> {
        let previous = sources(prior).collect::<Vec<_>>();
        let mut images = Vec::with_capacity(self.images.len());
        let mut size = 0usize;
        for part in self.images {
            let src = match part {
                Image::Inline(s) => s,
                Image::Existing(i) => previous.get(i).ok_or(STALE)?.to_string(),
            };
            size = size.saturating_add(src.len());
            if size > MAX_EXPANDED {
                return Err(STALE.into());
            }
            images.push(src);
        }
        Ok(PackedImages {
            images,
            order: self.order,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn guarded_references_preserve_exact_order_and_bytes() {
        let doc = r#"{"type":"doc","content":[{"attrs":{"src":"data:image/png;base64,A"}},{"attrs":{"src":"data:image/png;base64,B"}}]}"#;
        let urls = sources(doc).collect::<Vec<_>>();
        let template = doc.replace(urls[0], "\0").replace(urls[1], "\0");
        assert_eq!(expand(&template, &urls, &[0, 1]).unwrap(), doc);
        assert_eq!(
            expand(&template, &urls, &[1, 1]).unwrap(),
            doc.replace("64,A", "64,B")
        );
        assert!(expand(&template, &urls, &[3, 1]).is_none());
        assert!(expand(&template, &urls, &[1]).is_none());
        assert!(expand(&template, &["invalid"], &[0, 0]).is_none());
    }
}
