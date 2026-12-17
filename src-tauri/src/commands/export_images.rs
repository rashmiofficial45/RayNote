//! Portable Markdown image attachments for the database export.
use base64::{engine::general_purpose, Engine as _};
use percent_encoding::{percent_decode_str, utf8_percent_encode, AsciiSet, CONTROLS};
use serde_json::Value;
use std::fs;
use std::io::{self, ErrorKind, Write};
use std::path::{Path, PathBuf};

/// Track only files created for the current note. A failed write must never
/// leave a broken Markdown file, or delete files from an earlier export.
pub(super) struct Attachments<'a> {
    root: &'a Path,
    pending: Vec<PathBuf>,
}

impl<'a> Attachments<'a> {
    pub(super) fn new(root: &'a Path) -> Self {
        Self {
            root,
            pending: Vec::new(),
        }
    }

    pub(super) fn commit(mut self) {
        self.pending.clear();
    }

    // Rewrite only the parsed copy. The original note and its embedded bytes
    // stay untouched, and the renderer handles nested and top-level images alike.
    pub(super) fn extract(&mut self, node: &mut Value) -> io::Result<()> {
        if node["type"] == "image" {
            let src = node["attrs"]["src"].as_str().unwrap_or("").trim();
            if src.is_empty() {
                return Err(invalid("Image source is missing."));
            }
            if let Some((_, data)) = src
                .split_once(':')
                .filter(|(scheme, _)| scheme.eq_ignore_ascii_case("data"))
            {
                node["attrs"]["src"] = Value::String(self.write_image(data)?);
            } else if tauri::Url::parse(src)
                .is_ok_and(|url| !matches!(url.scheme(), "http" | "https"))
            {
                return Err(invalid("Unsupported image URL."));
            }
        } else if let Some(children) = node.get_mut("content").and_then(Value::as_array_mut) {
            for child in children {
                self.extract(child)?;
            }
        }
        Ok(())
    }

    fn write_image(&mut self, data: &str) -> io::Result<String> {
        let (metadata, payload) = data
            .split_once(',')
            .ok_or_else(|| invalid("Invalid image data URL."))?;
        let mut fields = metadata.split(';');
        let extension = match fields.next().unwrap_or("").to_ascii_lowercase().as_str() {
            "image/png" | "image/x-png" => "png",
            "image/jpeg" | "image/jpg" | "image/pjpeg" => "jpg",
            "image/gif" => "gif",
            "image/webp" => "webp",
            "image/svg+xml" => "svg",
            "image/avif" => "avif",
            "image/heic" => "heic",
            "image/heif" => "heif",
            "image/bmp" => "bmp",
            "image/tiff" => "tiff",
            "image/x-icon" | "image/vnd.microsoft.icon" => "ico",
            _ => return Err(invalid("Unsupported embedded image type.")),
        };
        let mut bytes: std::borrow::Cow<'_, [u8]> = percent_decode_str(payload).into();
        if fields.any(|field| field.trim().eq_ignore_ascii_case("base64")) {
            // Pasted HTML can contain wrapped or unpadded base64. Avoid a copy
            // for the canonical single-line data URLs produced by FileReader.
            if bytes.iter().any(u8::is_ascii_whitespace) {
                bytes.to_mut().retain(|b| !b.is_ascii_whitespace());
            }
            let decoder = if bytes.ends_with(b"=") {
                general_purpose::STANDARD
            } else {
                general_purpose::STANDARD_NO_PAD
            };
            bytes = decoder
                .decode(&bytes)
                .map_err(|_| invalid("Invalid base64 image data."))?
                .into();
        }
        if bytes.is_empty() {
            return Err(invalid("Empty embedded image."));
        }

        if self.pending.is_empty() {
            let dir = self.root.join("attachments");
            if let Err(error) = fs::create_dir(&dir) {
                if error.kind() != ErrorKind::AlreadyExists || !dir.symlink_metadata()?.is_dir() {
                    return Err(error);
                }
            }
        }

        // Never derive an output path from untrusted alt text, titles or URLs.
        let relative = format!("attachments/{}.{}", uuid::Uuid::new_v4(), extension);
        let path = self.root.join(&relative);
        let mut file = fs::File::create_new(&path)?;
        self.pending.push(path);
        file.write_all(&bytes)?;
        file.sync_all()?;
        Ok(relative)
    }
}

impl Drop for Attachments<'_> {
    fn drop(&mut self) {
        for path in &self.pending {
            let _ = fs::remove_file(path);
        }
    }
}

fn invalid(message: &'static str) -> io::Error {
    io::Error::new(ErrorKind::InvalidData, message)
}

pub(super) fn markdown(node: &Value) -> String {
    const URL_ESCAPES: &AsciiSet = &CONTROLS
        .add(b' ')
        .add(b'(')
        .add(b')')
        .add(b'<')
        .add(b'>')
        .add(b'\\')
        .add(b'|')
        .add(b'"');
    let attrs = &node["attrs"];
    let attr = |key: &str| attrs[key].as_str().unwrap_or("").replace(['\n', '\r'], " ");
    let alt = super::escape_markdown_text(&attr("alt"));
    let url = utf8_percent_encode(attrs["src"].as_str().unwrap_or("").trim(), URL_ESCAPES);
    let title = attr("title");
    if title.is_empty() {
        format!("![{alt}]({url})")
    } else {
        let title = title.replace('\\', "\\\\").replace('"', "\\\"");
        format!("![{alt}]({url} \"{title}\")")
    }
}
