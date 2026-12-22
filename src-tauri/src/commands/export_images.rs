//! Embedded image downloads and portable Markdown attachments.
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
        let (extension, bytes) = decode_image(data)?;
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

fn decode_image(data: &str) -> io::Result<(&'static str, std::borrow::Cow<'_, [u8]>)> {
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
    Ok((extension, bytes))
}

fn save_image(downloads: &Path, title: &str, src: &str) -> io::Result<PathBuf> {
    let (_, data) = src
        .trim()
        .split_once(':')
        .filter(|(scheme, _)| scheme.eq_ignore_ascii_case("data"))
        .ok_or_else(|| invalid("Only embedded images can be saved."))?;
    let (extension, bytes) = decode_image(data)?;
    // The editor passes a label, never a path or extension. Reuse the same
    // collision-safe writer as Markdown downloads.
    let title = title.trim();
    let title = if title.is_empty() {
        "RayNote Image"
    } else {
        title
    };
    super::write_download_file(downloads, title, extension, &bytes)
}

#[tauri::command]
pub(crate) async fn download_image(
    window: tauri::WebviewWindow,
    title: String,
    src: String,
) -> Result<(), String> {
    use tauri::Manager;
    if window.label() != "main" {
        return Err("Image downloads require the editor.".into());
    }
    let downloads = window.path().download_dir().map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        save_image(&downloads, &title, &src)
            .map(|_| ())
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn original_and_cropped_images_keep_their_bytes_and_never_overwrite() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&dir).unwrap();
        let source = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
        let original = save_image(&dir, "Photo", source).unwrap();
        assert_eq!(original, dir.join("Photo.gif"));
        assert_eq!(
            general_purpose::STANDARD.encode(fs::read(&original).unwrap()),
            source.split_once(',').unwrap().1
        );
        let existing = dir.join("Photo.png");
        fs::write(&existing, "keep").unwrap();
        let pixels =
            fs::read(Path::new(env!("CARGO_MANIFEST_DIR")).join("icons/32x32.png")).unwrap();
        let png = format!(
            "data:image/png;base64,{}",
            general_purpose::STANDARD.encode(&pixels)
        );
        let cropped = save_image(&dir, "Photo", &png).unwrap();
        assert_ne!(cropped, existing);
        assert_eq!(cropped.extension().unwrap(), "png");
        assert_eq!(fs::read(cropped).unwrap(), pixels);
        assert_eq!(fs::read(existing).unwrap(), b"keep");

        let path = save_image(&dir, "../../photo.command", &png).unwrap();
        assert_eq!(path.parent(), Some(dir.as_path()));
        assert_eq!(path.extension().unwrap(), "png");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn image_download_rejects_remote_or_invalid_sources_and_reports_write_failure() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&dir).unwrap();
        for src in [
            "https://example.com/photo.png",
            "file:///photo.png",
            "data:text/html;base64,QQ==",
            "data:image/command;base64,QQ==",
            "data:image/png;base64,!!",
            "data:image/png;base64,",
        ] {
            assert!(save_image(&dir, "Photo", src).is_err());
        }
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 0);
        let blocked = dir.join("not-a-folder");
        fs::write(&blocked, b"keep").unwrap();
        assert!(save_image(
            &blocked,
            "Photo",
            "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=="
        )
        .is_err());
        assert_eq!(fs::read(blocked).unwrap(), b"keep");
        fs::remove_dir_all(dir).unwrap();
    }
}
