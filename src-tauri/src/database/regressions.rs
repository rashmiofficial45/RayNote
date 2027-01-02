use super::*;

fn library(test: impl FnOnce(&Database)) {
    let dir = std::env::temp_dir().join(format!("raynote-regression-{}", uuid::Uuid::new_v4()));
    let db = Database::new(dir.clone()).unwrap();
    test(&db);
    drop(db);
    std::fs::remove_dir_all(dir).unwrap();
}

fn add(db: &Database, id: &str, title: &str, body: &str) -> String {
    db.create_note_with_preview(&Note {
        id: id.into(),
        title: title.into(),
        content: body.into(),
        preview: String::new(),
        created_at: "2026-01-01T00:00:00Z".into(),
        updated_at: "2026-01-01T00:00:00Z".into(),
        is_pinned: false,
    })
    .unwrap()
}

#[test]
fn partial_titles_do_not_displace_full_body_or_fuzzy_matches() {
    library(|db| {
        add(db, "receipt", "Personal", "Budget Zanzibar");
        for i in 0..30 {
            add(
                db,
                &i.to_string(),
                &format!("Budget meeting {i}"),
                "Weekly notes",
            );
        }
        for limit in [1, 30] {
            let hits = db.search_documents("Budget Zanzibar", limit).unwrap();
            assert_eq!(hits[0].id, "receipt");
            assert_eq!(hits[0].match_type, "content");
        }
        add(db, "split", "Budget trip", "Zanzibar");
        let hits = db.search_documents("Budget Zanzibar", 2).unwrap();
        assert!(hits
            .iter()
            .any(|h| h.id == "split" && h.match_type == "content"));
        assert_eq!(hits.len(), 2);
        add(db, "typo", "Budget Zanzibr", "");
        let hits = db.search_documents("Budget Zanzibar", 1).unwrap();
        assert_eq!(hits[0].id, "typo");
        assert_eq!(hits[0].match_type, "fuzzy_title");
    });
}

#[test]
fn decomposed_accents_match_nfc_and_nfd_body_text() {
    library(|db| {
        add(db, "a", "First", "résumé in Montréal");
        add(db, "b", "Second", "re\u{301}sume\u{301} in Montre\u{301}al");
        for query in [
            "résumé",
            "re\u{301}sume\u{301}",
            "Montre\u{301}al",
            "Montreal",
        ] {
            assert_eq!(db.search_documents(query, 10).unwrap().len(), 2, "{query}");
        }
    });
}

#[test]
fn unrelated_titles_are_not_reported_as_body_matches() {
    library(|db| {
        add(db, "a", "कला", "");
        add(db, "b", "कलि", "unrelated body");
        add(db, "c", "कल", "");
        let hits = db.search_documents("कला", 5).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, "a");
    });
}

#[test]
fn fuzzy_search_counts_characters_and_does_not_score_out_of_range_distances() {
    for (query, title) in [
        ("東京", "北京"),
        ("猫", "犬"),
        (&"x".repeat(600), &"z".repeat(600)),
    ] {
        assert_eq!(score_title_fuzzy(query, &tokenize(query), title).0, 0.0);
    }
}

#[test]
fn raw_comparisons_preserve_text_but_actual_tags_stay_out_of_search() {
    let text = r#"<div title="a > b">If load < 30 and b > 2</div> a<b then Zurich <incomplete"#;
    assert_eq!(
        extract_searchable_text(text),
        "If load < 30 and b > 2 a<b then Zurich <incomplete"
    );
}

#[test]
fn migration_repairs_active_and_trashed_previews_and_fts_without_changing_bodies_or_revisions() {
    let dir = std::env::temp_dir().join(format!("raynote-upgrade-{}", uuid::Uuid::new_v4()));
    let db = Database::new(dir.clone()).unwrap();
    let body = "# Forecast\n\nIf load < 30, notify Zanzibar.\n\nDetails for procurement.";
    add(&db, "a", "First", body);
    add(&db, "b", "Second", body);
    db.writer
        .lock()
        .unwrap()
        .execute_batch(
            "UPDATE notes SET preview='Forecast If load', search_text='Forecast If load';
         PRAGMA user_version=6;",
        )
        .unwrap();
    db.delete_note("b").unwrap();
    drop(db);

    let db = Database::new(dir.clone()).unwrap();
    assert_eq!(db.search_documents("procurement", 5).unwrap().len(), 1);
    db.restore_trashed_note("b").unwrap();
    assert_eq!(db.search_documents("procurement", 5).unwrap().len(), 2);
    for id in ["a", "b"] {
        let note = db.get_note(id).unwrap().unwrap();
        assert_eq!(note.updated_at, "2026-01-01T00:00:00Z");
        assert_eq!(note.content, body);
        assert_eq!(
            note.preview,
            "Forecast If load < 30, notify Zanzibar. Details for procurement."
        );
    }
    drop(db);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn export_preserves_snapshot_across_edits_and_reports_total_on_early_stop() {
    library(|db| {
        add(db, "a", "First", "old");
        add(db, "b", "Second", "second");
        add(db, "c", "Deleted", "hidden");
        db.toggle_pin("b").unwrap();
        db.delete_note("c").unwrap();
        let mut visited = Vec::new();
        let total = db
            .for_each_export_note(|i, title, content| {
                if i == 0 {
                    assert_eq!(db.get_note_count().unwrap(), 2);
                    db.update_note("a", "First", "new").unwrap();
                }
                visited.push(format!("{title} {content}"));
                true
            })
            .unwrap();
        assert_eq!(total, 2);
        assert_eq!(visited, ["Second second", "First old"]);
        assert_eq!(
            db.for_each_export_note(|idx, _, _| {
                assert_eq!(idx, 0);
                false
            })
            .unwrap(),
            2
        );
    });
}

#[test]
fn stale_revision_does_not_overwrite_or_recreate_another_edit() {
    library(|db| {
        let body = r#"{"type":"doc","content":[{"type":"image","attrs":{"src":"ignore-me"}},{"type":"text","text":"hi\nthere"}]}"#;
        assert_eq!(add(db, "a", "Original", body), "hi there");
        let expected = db.get_all_notes().unwrap()[0].updated_at.clone();
        db.toggle_pin("a").unwrap();
        let revision = db
            .update_note_if_current("a", "Edited", "winning", Some(&expected))
            .unwrap()
            .unwrap();
        assert_ne!(revision, expected);
        let generation = db.cache_gen.load(Ordering::SeqCst);
        assert_eq!(
            db.update_note_if_current("a", "Stale", "losing", Some(&expected))
                .unwrap(),
            None
        );
        assert_eq!(db.cache_gen.load(Ordering::SeqCst), generation);
        assert_eq!(db.get_all_notes().unwrap()[0].title, "Edited");
        assert_eq!(db.get_note("a").unwrap().unwrap().content, "winning");
        assert!(db.search_documents("losing", 5).unwrap().is_empty());
        db.delete_note("a").unwrap();
        assert!(matches!(
            db.update_note_if_current("a", "Edited", "recreated", Some(&revision)),
            Err(rusqlite::Error::QueryReturnedNoRows)
        ));
        assert!(db.get_note("a").unwrap().is_none());
    });
}

#[test]
fn known_revision_skips_large_body_and_refreshes_pins_only_until_edited() {
    library(|db| {
        let content = format!(
            r#"{{"type":"doc","content":[{{"type":"image","attrs":{{"src":"{}"}}}}]}}"#,
            "A".repeat(1024 * 1024)
        );
        add(db, "image", "Photo", &content);
        let original = db.get_note_if_changed("image", None).unwrap().unwrap();
        assert_eq!(original.content, content);
        let known = Some(original.updated_at.as_str());
        db.toggle_pin("image").unwrap();
        let pinned = db.get_note_if_changed("image", known).unwrap().unwrap();
        assert!(pinned.content.is_empty());
        assert!(pinned.is_pinned);
        assert_eq!(pinned.updated_at, original.updated_at);
        db.update_note("image", "Updated", "edited").unwrap();
        let changed = db.get_note_if_changed("image", known).unwrap().unwrap();
        assert_eq!(changed.content, "edited");
        assert_eq!(changed.title, "Updated");
        assert_ne!(changed.updated_at, original.updated_at);
        db.delete_note("image").unwrap();
        assert!(db.get_note_if_changed("image", known).unwrap().is_none());
    });
}

#[test]
fn concurrent_updates_from_one_revision_save_exactly_once() {
    library(|db| {
        add(db, "id", "Original", "first");
        let rev = db.get_note("id").unwrap().unwrap().updated_at;
        std::thread::scope(|scope| {
            let save = |body| {
                db.update_note_if_current("id", "Edited", body, Some(&rev))
                    .unwrap()
            };
            let first = scope.spawn(move || save("alpha"));
            let second = scope.spawn(move || save("beta"));
            let first = first.join().unwrap();
            let second = second.join().unwrap();
            assert_ne!(first.is_some(), second.is_some());
            let saved = db.get_note("id").unwrap().unwrap();
            assert_eq!(
                saved.content,
                if first.is_some() { "alpha" } else { "beta" }
            );
            assert_eq!(Some(saved.updated_at), first.or(second));
        });
    });
}

#[test]
fn missing_update_trigger_repairs_stale_fts_even_with_identical_row_counts() {
    let dir = std::env::temp_dir().join(format!("raynote-trigger-{}", uuid::Uuid::new_v4()));
    let db = Database::new(dir.clone()).unwrap();
    add(&db, "a", "First", "oldbody");
    db.writer
        .lock()
        .unwrap()
        .execute_batch(
            "DROP TRIGGER notes_fts_au;
         UPDATE notes SET content='newbody', search_text='newbody';",
        )
        .unwrap();
    drop(db);
    let db = Database::new(dir.clone()).unwrap();
    assert_eq!(db.search_documents("newbody", 5).unwrap()[0].id, "a");
    assert!(db.search_documents("oldbody", 5).unwrap().is_empty());
    db.update_note("a", "First", "nextbody").unwrap();
    assert_eq!(db.search_documents("nextbody", 5).unwrap()[0].id, "a");
    drop(db);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn ignored_trash_insert_does_not_delete_the_original() {
    library(|db| {
        add(db, "a", "Photo", "saved");
        db.writer.lock().unwrap().execute_batch(
            "CREATE TEMP TRIGGER skip_copy BEFORE INSERT ON trashed_notes
             BEGIN SELECT RAISE(IGNORE); END;",
        ).unwrap();
        let moved = db.delete_note("a");
        assert_eq!(db.get_note("a").unwrap().map(|n| n.content), Some("saved".into()));
        assert!(moved.is_err());
        assert!(db.list_trashed_notes().unwrap().is_empty());
    });
}

#[test]
fn ignored_source_deletes_roll_back_both_trash_and_restore() {
    library(|db| {
        add(db, "a", "Photo", "saved");
        db.writer.lock().unwrap().execute_batch(
            "CREATE TEMP TRIGGER skip_delete BEFORE DELETE ON notes
             BEGIN SELECT RAISE(IGNORE); END;",
        ).unwrap();
        assert!(db.delete_note("a").is_err());
        assert!(db.list_trashed_notes().unwrap().is_empty());
        db.writer.lock().unwrap().execute_batch(
            "DROP TRIGGER skip_delete;
             CREATE TEMP TRIGGER skip_restore BEFORE DELETE ON trashed_notes
             BEGIN SELECT RAISE(IGNORE); END;",
        ).unwrap();
        db.delete_note("a").unwrap();
        assert!(db.restore_trashed_note("a").is_err());
        assert!(db.restore_all_trashed_notes().is_err());
        assert!(db.get_note("a").unwrap().is_none());
        assert_eq!(db.list_trashed_notes().unwrap().len(), 1);
    });
}

#[test]
fn ignored_restore_insert_rolls_back_the_entire_batch() {
    library(|db| {
        for id in ["a", "b"] {
            add(db, id, "Photo", id);
            db.delete_note(id).unwrap();
        }
        db.writer.lock().unwrap().execute_batch(
            "CREATE TEMP TRIGGER skip_one BEFORE INSERT ON notes WHEN new.id='b'
             BEGIN SELECT RAISE(IGNORE); END;",
        ).unwrap();
        let restored = db.restore_all_trashed_notes();
        assert_eq!(db.list_trashed_notes().unwrap().len(), 2);
        assert!(restored.is_err());
        assert_eq!(db.get_note_count().unwrap(), 0);
        db.writer.lock().unwrap().execute_batch("DROP TRIGGER skip_one").unwrap();
        assert_eq!(db.restore_all_trashed_notes().unwrap(), 2);
        assert_eq!(db.get_note("b").unwrap().unwrap().content, "b");
    });
}

#[test]
fn bulk_trash_freezes_targets_rolls_back_partial_rows_and_refreshes_fts() {
    library(|db| {
        for i in 0..205 { add(db, &format!("id{i}"), "Project", "meeting agenda"); }
        let snapshot = db.get_all_notes_arc().unwrap();
        let ids = snapshot.iter().map(|n| (n.id.clone(), n.updated_at.clone())).collect::<Vec<_>>();
        db.update_note("id1", "Changed", "updated").unwrap();
        add(db, "later", "Fresh", "preserve");
        db.writer.lock().unwrap().execute_batch(
            "CREATE TEMP TRIGGER fail_one BEFORE DELETE ON notes WHEN old.id='id4'
             BEGIN SELECT RAISE(ABORT,'fixture'); END;").unwrap();
        let result = db.move_confirmed_to_trash(&ids);
        assert_eq!((result.moved.len(),result.failed),(203,2));
        assert_eq!(db.get_all_notes().unwrap().len(),3);
        assert_eq!(db.get_note("id1").unwrap().unwrap().content,"updated");
        assert!(db.get_note("later").unwrap().is_some());
        assert!(db.get_note("id4").unwrap().is_some());
        assert_eq!(db.search_documents("agenda",30).unwrap().len(),1);
        assert_eq!(db.restore_all_trashed_notes().unwrap(),203);
        assert_eq!(db.get_note_count().unwrap(),206);
        assert_eq!(db.move_library_to_trash().unwrap().failed,1);
        assert_eq!(db.get_note_count().unwrap(),1);
    });
}

#[test]
fn indic_body_matches_respect_vowels_and_canonical_spellings() {
    library(|db| {
        for (id, body) in [
            ("a", "क़लम"), ("b", "क़लम"), ("c", "ନାମ"), ("d", "ନିମ"),
            ("e", "বেলা"), ("f", "বাংলা"), ("g", "कलम"),
        ] {
            add(db, id, "Journal", body);
        }
        for (query, expected) in [
            ("क़लम", "ab"), ("क़लम", "ab"), ("ନାମ", "c"), ("ନିମ", "d"),
            ("বেলা", "e"), ("বাংলা", "f"), ("Journal क़लम", "ab"),
        ] {
            let mut ids: Vec<_> = db.search_documents(query, 30).unwrap().into_iter()
                .filter(|hit| hit.match_type == "content").map(|hit| hit.id).collect();
            ids.sort();
            assert_eq!(ids.join(""), expected, "{query}");
        }
    });
}

#[test]
fn unspaced_scripts_match_inside_the_body() {
    library(|db| {
        add(db, "ja", "会議メモ", "明日の会議は東京で行います");
        add(db, "zh", "日记", "今天在上海 meeting 见面");
        add(db, "ko", "Seoul", "내일서울에서만나요");
        add(db, "en", "Plain", "Nothing related");
        let ids = |query: &str| {
            let mut ids: Vec<_> = db.search_documents(query, 30).unwrap().into_iter().map(|r| r.id).collect();
            ids.sort();
            ids
        };
        assert_eq!(ids("東京"), ["ja"]);
        assert_eq!(ids("上海 MEETING"), ["zh"]);
        assert_eq!(ids("서울"), ["ko"]);
        assert_eq!(ids("メモ 東京"), ["ja"]);
        assert!(ids("大阪").is_empty());
        assert!(ids("東京 上海").is_empty());
        assert!(db.search_documents("東京", 30).unwrap()[0].snippet.contains("東京"));
        assert_eq!(ids("nothing"), ["en"]);
    });
}
