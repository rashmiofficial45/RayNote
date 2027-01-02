use super::*;

#[cfg(target_os = "macos")]
#[test]
fn settings_matches_the_visible_floating_note_only_while_focused() {
    use objc2_app_kit::{NSFloatingWindowLevel, NSNormalWindowLevel};

    assert_eq!(settings_level(true, true, true), NSFloatingWindowLevel);
    assert_eq!(settings_level(false, true, true), NSNormalWindowLevel);
    assert_eq!(settings_level(true, false, true), NSNormalWindowLevel);
    assert_eq!(settings_level(true, true, false), NSNormalWindowLevel);
}

#[cfg(target_os = "macos")]
#[test]
fn settings_close_only_returns_focus_to_a_visible_note_in_the_active_app() {
    assert!(should_restore_note_focus(true, true, true, false));
    assert!(!should_restore_note_focus(false, true, true, false));
    assert!(!should_restore_note_focus(true, false, true, false));
    assert!(!should_restore_note_focus(true, true, false, false));
    assert!(!should_restore_note_focus(true, true, true, true));
}

fn exported_markdown(content: &str) -> String {
    let dir = std::env::temp_dir().join(format!("raynote_export_{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&dir).unwrap();
    let path = write_db_export_note(&dir, "", content, 0).unwrap();
    let markdown = std::fs::read_to_string(path).unwrap();
    std::fs::remove_dir_all(&dir).unwrap();
    markdown
}

#[test]
fn markdown_export_keeps_plain_json_and_finder_visible_filenames() {
    let dir = std::env::temp_dir().join(format!("raynote_json_{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&dir).unwrap();
    let content = r#"{"content":[{"type":"text","text":"only a part"}],"other":"keep me"}"#;
    let path = write_db_export_note(&dir, ".config", content, 0).unwrap();
    let result = std::fs::read_to_string(&path).unwrap();
    std::fs::remove_dir_all(&dir).unwrap();
    assert!(result.contains(content), "{result}");
    assert!(!path.file_name().unwrap().to_string_lossy().starts_with('.'));
}

#[test]
fn test_exports_support_long_unicode_titles_and_control_characters() {
    let dir = std::env::temp_dir().join(format!("raynote_long_exports_{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    for title in ["नमस्ते".repeat(50), "Short\0line\nend".into()] {
        let path = write_export_note(&dir, &title, "Preserved note", 0).expect("valid note titles must export even when they exceed filesystem filename limits");
        assert!(path.file_name().unwrap().as_encoded_bytes().len() <= 255);
        assert_eq!(std::fs::read_to_string(path).unwrap(), "Preserved note");
    }
    std::fs::remove_dir_all(dir).unwrap();
}


#[test]
fn test_markdown_export_preserves_embeds_with_escaped_attributes() {
    let doc = serde_json::json!({"type":"doc", "content":[
        {"type":"iframe","attrs":{"src":"https://example.com/embed?a=1&title=\"quote\"","width":"100%","height":400}},
        {"type":"youtube","attrs":{"src":"https://www.youtube.com/watch?v=abcdefghijk"}},
        {"type":"iframe","attrs":{"src":"javascript:alert(1)"}}
    ]});
    let md = exported_markdown(&doc.to_string());
    assert!(md.contains("src=\"https://example.com/embed?a=1&amp;title=&quot;quote&quot;\""), "iframe source and attribute escaping must survive: {md:?}");
    assert!(md.contains("height=\"400\""));
    assert!(md.contains("https://www.youtube.com/watch?v=abcdefghijk"));
    assert!(!md.contains("javascript:"));
}

#[test]
fn test_markdown_export_preserves_table_cell_formatting_and_paragraphs() {
    let doc = serde_json::json!({"type":"doc", "content":[
        {"type":"table","content":[{"type":"tableRow","content":[{"type":"tableCell","content":[
            {"type":"paragraph","content":[{"type":"text","text":"Bold | text","marks":[{"type":"bold"}]}]},
            {"type":"paragraph","content":[{"type":"text","text":"Second line"}]}
        ]}]}]}
    ]});
    let md = exported_markdown(&doc.to_string());
    assert!(md.contains("**Bold \\| text**<br><br>Second line"), "table cells must keep marks, delimiters, and paragraphs: {md:?}");
}


#[test]
fn test_markdown_export_preserves_hard_breaks_and_nested_code_fences() {
    let doc = serde_json::json!({"type":"doc", "content":[
        {"type":"paragraph","content":[{"type":"text","text":"First"},{"type":"hardBreak"},{"type":"text","text":"Second"}]},
        {"type":"codeBlock","attrs":{"language":"markdown"},"content":[{"type":"text","text":"```js\nconst x = 1;\n```"}]}
    ]});
    let md = exported_markdown(&doc.to_string());
    assert!(md.contains("First  \nSecond"), "hard breaks must survive: {md:?}");
    assert!(md.contains("````markdown\n```js\nconst x = 1;\n```\n````"), "code fences must exceed embedded backtick runs: {md:?}");
}


#[test]
fn test_exports_preserve_colliding_titles_and_existing_files() {
    let dir = std::env::temp_dir().join(format!("raynote_exports_{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("Same.md"), "Existing export").unwrap();
    let first = write_export_note(&dir, "Same", "First note", 0).unwrap();
    let second = write_export_note(&dir, "Same", "Second note", 1).unwrap();
    let sanitized_a = write_export_note(&dir, "A/B", "Slash", 2).unwrap();
    let sanitized_b = write_export_note(&dir, "A:B", "Colon", 3).unwrap();
    assert_eq!(std::fs::read_to_string(dir.join("Same.md")).unwrap(), "Existing export");
    assert_ne!(first, second);
    assert_ne!(sanitized_a, sanitized_b);
    assert_eq!(std::fs::read_to_string(first).unwrap(), "First note");
    assert_eq!(std::fs::read_to_string(second).unwrap(), "Second note");
    assert_eq!(std::fs::read_to_string(sanitized_a).unwrap(), "Slash");
    assert_eq!(std::fs::read_to_string(sanitized_b).unwrap(), "Colon");
    std::fs::remove_dir_all(dir).unwrap();
}


#[test]
fn test_map_update_note_error_maps_query_returned_no_rows_to_note_not_found() {
    let err = rusqlite::Error::QueryReturnedNoRows;
    assert_eq!(map_update_note_error(err), "NOTE_NOT_FOUND");
}

#[test]
fn test_map_update_note_error_preserves_other_errors() {
    let err = rusqlite::Error::ExecuteReturnedResults;
    assert_ne!(map_update_note_error(err), "NOTE_NOT_FOUND");
}

#[test]
fn test_database_update_missing_row_mapped_returns_note_not_found() {
    let temp_dir: std::path::PathBuf = std::env::temp_dir().join(format!("raynote_map_test_{}", uuid::Uuid::new_v4()));
    let db: Database = Database::new(temp_dir.clone()).expect("Failed to initialize test db");
    let result: Result<String, String> = db.update_note("missing-id-999", "Title", "Content").map_err(map_update_note_error);
    assert_eq!(result, Err::<String, String>("NOTE_NOT_FOUND".to_string()));
    let _ = std::fs::remove_dir_all(temp_dir);
}

#[test]
fn test_pbcopy_utf8_roundtrip_with_unset_lang_and_lc_all() {
    use std::io::Write;
    use std::process::{Command, Stdio};

    let sample = "नमस्ते 😀 你好";

    // Write via pbcopy with LANG and LC_ALL removed, and LC_CTYPE=UTF-8
    let mut child = Command::new("pbcopy")
        .env_remove("LANG")
        .env_remove("LC_ALL")
        .env("LC_CTYPE", "UTF-8")
        .stdin(Stdio::piped())
        .spawn()
        .expect("Failed to spawn pbcopy in test");

    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(sample.as_bytes())
            .expect("Failed to write to pbcopy stdin");
        drop(stdin);
    }
    let status = child.wait().expect("Failed to wait on pbcopy");
    assert!(status.success(), "pbcopy failed");

    // Read back via pbpaste with LANG and LC_ALL removed, and LC_CTYPE=UTF-8
    let output = Command::new("pbpaste")
        .env_remove("LANG")
        .env_remove("LC_ALL")
        .env("LC_CTYPE", "UTF-8")
        .output()
        .expect("Failed to run pbpaste");

    assert!(output.status.success(), "pbpaste failed");
    let result = String::from_utf8(output.stdout).expect("pbpaste output was not valid UTF-8");
    assert_eq!(result, sample);
}
#[test]
fn audit_native_markdown_keeps_literal_text_and_marks() {
    let doc = serde_json::json!({"type":"doc","content":[{"type":"paragraph","content":[
        {"type":"text","text":"**literal** "},
        {"type":"text","text":"under","marks":[{"type":"underline"}]},
        {"type":"text","text":"lit","marks":[{"type":"highlight"}]},
        {"type":"text","text":"a`b","marks":[{"type":"code"}]}
    ]}]}).to_string();
    let md = exported_markdown(&doc);
    assert!(md.contains(r"\*\*literal\*\*"), "{md}");
    assert!(md.contains("<u>under</u>"), "{md}");
    assert!(md.contains("<mark>lit</mark>"), "{md}");
    assert!(md.contains("``a`b``"), "{md}");
}

#[test]
fn audit_deeplink_identity_validation() {
    assert_eq!(note_id_from_url("notefast://note/abc-123"), Some("abc-123".into()));
    assert_eq!(note_id_from_url("raynote://note/abc-123"), Some("abc-123".into()));
    for value in ["https://note/abc", "notefast://other/abc", "notefast://note/", "notefast://note/a/b", "javascript:alert(1)"] {
        assert_eq!(note_id_from_url(value), None);
    }
}
#[test]
fn audit_exit_requires_positive_flush_confirmation() {
    let first = begin_exit_flush();
    assert!(!wait_for_flush_done(first, std::time::Duration::from_millis(1)));
    record_flush_done(first, false);
    assert!(!wait_for_flush_done(first, std::time::Duration::ZERO));

    let second = begin_exit_flush();
    record_flush_done(first, true);
    assert!(!wait_for_flush_done(second, std::time::Duration::ZERO));
    record_flush_done(second, true);
    assert!(wait_for_flush_done(second, std::time::Duration::ZERO));
}

#[test]
fn audit_fix_native_list_paragraphs_remain_separate() {
    for (list_type, item_type, prefix, indent) in [
        ("bulletList", "listItem", "- ", "  "),
        ("orderedList", "listItem", "1. ", "   "),
        ("taskList", "taskItem", "- [ ] ", "  "),
    ] {
        let doc = serde_json::json!({"type":"doc","content":[{
            "type":list_type,"content":[{"type":item_type,"attrs":{"checked":false},"content":[
                {"type":"paragraph","content":[{"type":"text","text":"First paragraph"}]},
                {"type":"paragraph","content":[{"type":"text","text":"Second paragraph"}]}
            ]}]
        }]}).to_string();
        let md = exported_markdown(&doc);
        assert_eq!(md, format!("{prefix}First paragraph\n\n{indent}Second paragraph"),
            "{list_type} must retain both paragraphs in the same list item");
    }
}

#[test]
fn audit_fix_native_literal_list_prefixes_are_escaped() {
    for (literal, escaped) in [
        ("- not a list", r"\- not a list"),
        ("+ not a list", r"\+ not a list"),
        ("1. not a list", r"1\. not a list"),
        ("1) not a list", r"1\) not a list"),
    ] {
        let doc = serde_json::json!({"type":"doc","content":[{
            "type":"paragraph","content":[{"type":"text","text":literal}]
        }]}).to_string();
        assert_eq!(exported_markdown(&doc), escaped,
            "literal paragraph must not become a Markdown list");
    }
}

#[test]
fn database_export_preserves_images_after_moving_folder_and_reports_partial_failure() {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    use std::fs;

    let root = std::env::temp_dir().join(format!("raynote_images_{}", uuid::Uuid::new_v4()));
    let db = Database::new(root.join("db")).unwrap();
    let dir = root.join("Export");
    let png = include_bytes!("../../icons/tray-template.png");
    let image = serde_json::json!({"type":"image", "attrs":{
        "alt":"Header [1]", "title":"A \"title\"",
        "src":format!("data:image/png;base64,{}", STANDARD.encode(png))
    }});
    let document = serde_json::json!({"type":"doc", "content":[
        {"type":"paragraph","content":[{"type":"text","text":"Caption"}]},
        image,
        {"type":"paragraph","content":[{"type":"text","text":"Ending"}]},
        {"type":"blockquote","content":[{"type":"image", "attrs":{
            "alt":"Vector","src":"data:image/svg+xml;charset=utf-8,%3Csvg%2F%3E"
        }}]}
    ]}).to_string();

    let insert = |title: &str, content: &str, pinned| {
        db.create_note(&Note {
            id: title.into(), title: title.into(), content: content.into(),
            preview: String::new(), created_at: crate::timestamp::now(),
            updated_at: crate::timestamp::now(), is_pinned: pinned,
        }).unwrap();
    };
    insert("Pictures", &document, false);
    export_database_notes(&db, &dir).unwrap();
    assert_eq!(db.get_note("Pictures").unwrap().unwrap().content, document);
    let moved = root.join("Offline copy");
    fs::rename(&dir, &moved).unwrap();
    let markdown = fs::read_to_string(moved.join("Pictures.md")).unwrap();
    assert!(markdown.starts_with("# Pictures\n\nCaption\n\n![Header \\[1\\]](attachments/"));
    assert!(markdown.contains(r#".png "A \"title\"")"#));
    assert!(markdown.contains("\n\nEnding\n\n> ![Vector](attachments/"));
    assert!(!markdown.contains("data:"));
    let paths: Vec<_> = markdown.split("](").skip(1)
        .map(|tail| tail.split([' ', ')']).next().unwrap()).collect();
    assert_eq!(paths.len(), 2);
    assert_eq!(fs::read(moved.join(paths[0])).unwrap(), png);
    assert!(paths[1].ends_with(".svg"));
    assert_eq!(fs::read(moved.join(paths[1])).unwrap(), b"<svg/>");

    // The malformed note sorts first. Roll back its first image, keep the
    // earlier export and still export the healthy note with noncolliding paths.
    insert("Incomplete", &serde_json::json!({"type":"doc", "content":[
        image, {"type":"image","attrs":{"src":"data:image/png;base64,!!!"}}
    ]}).to_string(), true);
    let error = export_database_notes(&db, &moved).unwrap_err();
    assert!(error.starts_with("Could not export note 1: Invalid base64"), "{error}");
    assert!(error.ends_with("Exported 1 of 2 notes."), "{error}");
    assert!(!moved.join("Incomplete.md").exists());
    assert!(moved.join("Pictures (1).md").exists());
    assert_eq!(fs::read_dir(moved.join("attachments")).unwrap().count(), 4);
    assert_eq!(fs::read(moved.join(paths[0])).unwrap(), png);

    // Some pasted HTML uses line-wrapped, unpadded data URLs.
    let encoded = STANDARD.encode(png);
    let (head, tail) = encoded.trim_end_matches('=').split_at(72);
    let pasted = serde_json::json!({"type":"doc","content":[
        {"type":"image","attrs":{"src":format!("data:image/png;base64,{head}%0A{tail}")}}
    ]});
    let note = write_db_export_note(&moved, "Pasted", &pasted.to_string(), 0).unwrap();
    let link = fs::read_to_string(note).unwrap();
    let path = link.strip_prefix("# Pasted\n\n![](").unwrap().strip_suffix(')').unwrap();
    assert_eq!(fs::read(moved.join(path)).unwrap(), png);
    drop(db);
    fs::remove_dir_all(&root).unwrap();
}

#[test]
fn markdown_export_keeps_linked_images_without_fetching_them() {
    let doc = serde_json::json!({"type":"doc", "content":[
        {"type":"bulletList","content":[{"type":"listItem","content":[
            {"type":"paragraph","content":[{"type":"image","attrs":{
                "src":"https://example.org/diagram (final).png", "alt":"Team\nphoto"
            }}]}
        ]}]},
        {"type":"image","attrs":{"src":"images/diagram.svg"}}
    ]});
    assert_eq!(exported_markdown(&doc.to_string()),
        "- ![Team photo](https://example.org/diagram%20%28final%29.png)\n\n![](images/diagram.svg)");
}

#[test]
fn markdown_export_rejects_invalid_images_before_creating_a_note() {
    let dir = std::env::temp_dir().join(format!("raynote_bad_image_{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&dir).unwrap();
    for src in ["", "javascript:alert(1)", "file:///etc/hosts", "data:text/html;base64,YQ==", "data:image/png;base64,"] {
        let doc = serde_json::json!({"type":"doc", "content":[{"type":"image","attrs":{"src":src}}]});
        let error = write_db_export_note(&dir, "Bad", &doc.to_string(), 0).unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::InvalidData);
    }
    assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
    std::fs::remove_dir_all(dir).unwrap();
}

#[cfg(unix)]
#[test]
fn markdown_export_refuses_a_symlinked_attachments_directory() {
    use std::fs;
    let dir = std::env::temp_dir().join(format!("raynote_symlink_{}", uuid::Uuid::new_v4()));
    fs::create_dir(&dir).unwrap();
    std::os::unix::fs::symlink(&dir, dir.join("attachments")).unwrap();
    let doc = serde_json::json!({"type":"doc","content":[
        {"type":"image", "attrs":{"src":"data:image/svg+xml,%3Csvg%2F%3E"}}
    ]});
    assert!(write_db_export_note(&dir, "Test", &doc.to_string(), 0).is_err());
    assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn complete_insert_returns_durable_metadata_and_never_leaves_a_placeholder() {
    let root = std::env::temp_dir().join(format!("raynote_insert_{}", Uuid::new_v4()));
    let db = Database::new(root.clone()).unwrap();
    let doc = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"original text"}]}]}"#;
    let summary = insert_document(&db, "Copy".into(), doc.into()).unwrap();
    let saved = db.get_note(&summary.id).unwrap().unwrap();
    assert_eq!(saved.content, doc);
    assert_eq!(saved.preview, summary.preview);
    assert_eq!(saved.updated_at, summary.updated_at);
    assert!(summary.preview.contains("original text"));
    let conn = rusqlite::Connection::open(root.join("raynote.db")).unwrap();
    conn.execute_batch("CREATE TRIGGER reject_copy BEFORE INSERT ON notes
        WHEN NEW.title = 'Failed' BEGIN SELECT RAISE(ABORT, 'test failure'); END;").unwrap();
    assert!(insert_document(&db, "Failed".into(), doc.into()).is_err());
    assert_eq!(db.get_recent_summaries(30).unwrap().len(), 1);
    drop(conn);
    drop(db);
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn markdown_export_keeps_list_markers_on_headings() {
    for (list, item, marker) in [
        ("bulletList", "listItem", "-"),
        ("orderedList", "listItem", "1."),
        ("taskList", "taskItem", "- [x]"),
    ] {
        let doc = serde_json::json!({"type":"doc","content":[{"type":list,"content":[
            {"type":item,"attrs":{"checked":true},"content":[
                {"type":"heading","attrs":{"level":2},"content":[{"type":"text","text":"Plan"}]}
            ]}
        ]}]});
        assert_eq!(exported_markdown(&doc.to_string()).trim(), format!("{marker} ## Plan"));
    }
}

#[test]
fn bulk_markdown_keeps_code_inside_one_table_row() {
    let doc = serde_json::json!({"type":"doc","content":[
        {"type":"heading","attrs":{"level":2},"content":[
            {"type":"text","text":"Start"},{"type":"hardBreak"},{"type":"text","text":"End"}
        ]},
        {"type":"table","content":[{"type":"tableRow","content":[
            {"type":"tableCell","content":[{"type":"codeBlock","attrs":{"language":"js"},
                "content":[{"type":"text","text":"x | y\na < b ![x](image.png)"}]}]},
            {"type":"tableCell","content":[{"type":"paragraph","content":[{"type":"text","text":"Keep"}]}]}
        ]}]}
    ]});
    let md = exported_markdown(&doc.to_string());
    assert!(md.contains("## Start<br>End"), "{md}");
    assert!(md.contains("x &#124; y&#10;a &#60; b !&#91;x&#93;(image&#46;png)</code></pre> | Keep |"), "{md}");
}

fn exported(title: &str, blocks: serde_json::Value) -> String {
    let dir = std::env::temp_dir();
    let mut images = export_images::Attachments::new(&dir);
    let doc = serde_json::json!({ "type": "doc", "content": blocks }).to_string();
    note_content_to_markdown_clean(&doc, title, &mut images).unwrap()
}

#[test]
fn export_escapes_only_text_that_would_change_meaning() {
    for (text, expected) in [
        ("Ship v1.2.3 - done (really). Time: 10:30.", "Ship v1.2.3 - done (really). Time: 10:30."),
        ("snake_case and a < b && c > d, AT&T", "snake_case and a < b && c > d, AT&T"),
        ("C:\\dir", "C:\\dir"),
        ("__init__ and _x_", "\\_\\_init\\_\\_ and \\_x\\_"),
        ("**bold** [a](b) ~~c~~ `d`", "\\*\\*bold\\*\\* \\[a\\](b) \\~\\~c\\~\\~ \\`d\\`"),
        ("Array<string> &amp; &lt;", "Array&lt;string> &amp;amp; &amp;lt;"),
        ("1. one", "1\\. one"), ("- item", "\\- item"), ("> quote", "&gt; quote"), ("# tag #x", "\\# tag #x"),
        ("---", "\\---"), ("see https://example.com", "see https\\://example.com"),
    ] {
        assert_eq!(escape_markdown_text(text), expected, "{text:?}");
    }
    let link = serde_json::json!({ "type": "text", "text": "https://e.com/a_b", "marks": [
        { "type": "link", "attrs": { "href": "https://e.com/a_b" } }] });
    assert_eq!(serialize_inline_json(&link, Around::default()), "[https://e.com/a_b](https://e.com/a_b)");
}

#[test]
fn export_keeps_code_inside_its_list_item() {
    let text = |t: &str| serde_json::json!({ "type": "text", "text": t });
    let md = exported("", serde_json::json!([{ "type": "bulletList", "content": [{ "type": "listItem", "content": [
        { "type": "paragraph", "content": [text("step")] },
        { "type": "codeBlock", "attrs": { "language": "sh" }, "content": [text("one\n\n  two")] },
    ] }] }]));
    assert_eq!(md, "- step\n  ```sh\n  one\n\n    two\n  ```");
}

#[test]
fn export_does_not_repeat_a_title_taken_from_the_first_paragraph() {
    let paragraph = serde_json::json!([{ "type": "paragraph", "content": [
        { "type": "text", "text": "First line" }, { "type": "hardBreak" }, { "type": "text", "text": "Body" }] }]);
    assert_eq!(exported("First line", paragraph.clone()), "First line  \nBody");
    assert!(exported("Other", paragraph).starts_with("# Other\n\nFirst line"));
}

#[test]
fn export_keeps_marks_next_to_punctuation_and_text_after_empty_lines() {
    let text = |t: &str, marks: &[&str]| serde_json::json!({ "type": "text", "text": t,
        "marks": marks.iter().map(|m| serde_json::json!({ "type": m })).collect::<Vec<_>>() });
    let paragraph = |nodes: Vec<serde_json::Value>| serde_json::json!({ "type": "paragraph", "content": nodes });
    for (nodes, expected) in [
        (vec![text("foo", &[]), text("(bar)", &["bold"]), text("baz", &[])], "foo<strong>(bar)</strong>baz"),
        (vec![text("see ", &[]), text("(bar)", &["bold"]), text(", ok", &[])], "see **(bar)**, ok"),
        (vec![text("a", &["bold"]), text("b", &["italic"])], "**a**<em>b</em>"),
        (vec![text("in", &[]), text("side", &["bold"])], "in**side**"),
        (vec![text("a!", &["bold"]), text("b", &["italic"])], "<strong>a!</strong>*b*"),
        (vec![text("Wow!", &[]), serde_json::json!({ "type": "text", "text": "link", "marks": [
            { "type": "link", "attrs": { "href": "https://e.com" } }] })], "Wow\\![link](https://e.com)"),
    ] {
        assert_eq!(exported("", serde_json::json!([paragraph(nodes)])), expected);
    }
    let list = |children: Vec<serde_json::Value>| serde_json::json!([{ "type": "orderedList",
        "content": [{ "type": "listItem", "content": children }] }]);
    let empty = serde_json::json!({ "type": "paragraph" });
    assert_eq!(exported("", list(vec![empty.clone(), paragraph(vec![text("kept", &[])])])), "1. <p></p>\n\n   kept");
    let code = serde_json::json!({ "type": "codeBlock", "content": [text("x", &[])] });
    assert_eq!(exported("", list(vec![empty.clone(), code])), "1. <p></p>\n\n   ```\n   x\n   ```");
    assert_eq!(exported("", list(vec![empty])), "1.");
}
