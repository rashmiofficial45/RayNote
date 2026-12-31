# RayNote architecture

Where notes are stored and which files own each feature. For setup and releases, see the [developer guide](DEVELOPMENT.md).

## Database and persistence

The schema, pragmas and migrations are in `src-tauri/src/database.rs`. Its submodules cover drafts, media, recovery and Trash.

### Files and connections

- Notes are stored in `raynote.db` in the app data directory. The bundle identifier is `com.raynote.desktop`.
- RayNote was formerly NoteFast. On first launch, `database/recovery.rs` can copy an older `notefast.db` into `raynote.db`. The legacy `notefast` database filename and the current `notefast` localStorage keys, URL scheme and event names must stay. Existing users' data and links depend on them.
- The database runs in WAL mode with two connections, each behind a `Mutex`:
  - **Writer:** `synchronous = FULL`, `cache_size = -1000`, `temp_store = MEMORY`, `mmap_size = 0` and `journal_size_limit = 8388608`. macOS also sets `fullfsync`.
  - **Reader:** opened with `SQLITE_OPEN_READ_ONLY`, `query_only = true` and `cache_size = -256`.
- `database/drafts.rs` keeps a crash journal outside SQLite for documents that cannot use the WebKit recovery snapshot. `Database::new` replays it at startup.

### Metadata cache

- `meta_cache` is an `RwLock<Option<Arc<Vec<NoteSummary>>>>`, paired with the `cache_gen` atomic counter.
- Entries sort by `is_pinned DESC, updated_at DESC, id ASC`. `title_lower` holds the normalized title for search.
- Creating, updating, pinning or deleting one note patches a warm cache in place. Restoring notes and moving the whole library to Trash clear it, and the next full read rebuilds it.
- Every change to the cache must also increment `cache_gen`. A reader uses it to avoid storing a list that became stale during its query.

### Schema

| Object | Purpose |
| --- | --- |
| `notes` | `id`, `title`, `content`, `preview`, `search_text`, `created_at`, `updated_at` and `is_pinned`. `content` holds TipTap JSON or Markdown. `preview` is plain text cut to 120 characters. `search_text` is the text extracted from `content`. |
| `trashed_notes` | The same columns plus `trashed_at`. Notes can be restored or permanently deleted. |
| `notes_fts` | FTS5 table: `fts5(id UNINDEXED, title, search_text, tokenize='unicode61')`. |
| `notes_fts_ai`, `notes_fts_ad`, `notes_fts_au` | Triggers that update `notes_fts` after an insert, a delete, or a change to `title` or `search_text`. |
| `idx_notes_covering` | `(is_pinned DESC, updated_at DESC, id, title, preview, created_at)` |
| `idx_notes_updated_at` | `(updated_at DESC)` |

If a trigger is missing at startup, RayNote reinstalls it and rebuilds the index. Before the first body search, it also compares the row counts of `notes` and `notes_fts`, and rebuilds the index if they differ.

### Migrations

`PRAGMA user_version` gates migrations. The current version is **7**, also set as `SCHEMA` in `database/recovery.rs`. RayNote refuses to open a database with a newer version.

| Version | Change |
| --- | --- |
| 1 to 3 | Add `preview` and `search_text` to older tables, rebuild the FTS table and triggers, and remove a redundant index. |
| 4 | Recalculate `search_text` and `preview` for every note. |
| 5 and 6 | Remove the old Trash search index. The notes in Trash stay. |
| 7 | Repair search text that was cut off after a `<` comparison, including in Trash. |

## Feature map

### Native app (`src-tauri/src/`)

| Feature | Files | Notes |
| --- | --- | --- |
| App setup | `lib.rs` | Registers commands, configures the note panel and sets up global shortcuts. |
| IPC commands | `commands.rs`, `commands/export_images.rs` | Notes, Trash, search, windows, export and clipboard. |
| Search | `search.rs`, `database.rs` | Scores title matches first, then typo-tolerant titles and FTS body matches. Pinned and recent notes get a small bonus. |
| Note link suggestions | `link_picker.rs` | Matches titles and previews for `[[` links. |
| Window frames | `window_geometry.rs`, `alignment.rs`, `feedback.rs` | Keeps frames on screen. Handles alignment guides and haptics. |
| Updates | `updates.rs` | In-app updates on macOS. |

### Storage and saving (`src/lib/`)

| Feature | Files | Notes |
| --- | --- | --- |
| IPC client | `db.ts` | Typed wrappers around the Tauri commands. |
| Note cache | `noteCache.ts` | LRU cache limited to 25 notes and about 8 MB. It also compares recovery snapshots with SQLite. |
| localStorage | `storage.ts` | Safe reads and writes, active note snapshots and coalesced writes. |
| Autosave | `src/editor/Editor.tsx` | Waits 300, 800 or 1,500 ms depending on document size, and at most 5 seconds. |
| Save status | `saveStatusStore.ts` | Saving, saved and blocked states. |
| Flush requests | `editorFlush.ts` | Lets Settings wait for the editor to save. |
| Clear all notes | `noteDeletion.ts` | Settings asks the main window to clear notes, so pending saves finish first. |
| Search text | `searchRanking.ts` | Normalizes and highlights search text in the interface. Also ranks cached notes when native link suggestions are unavailable. `⌘P` ranking runs in Rust. |

### Editor (`src/editor/`)

| Feature | Files | Notes |
| --- | --- | --- |
| Editor | `Editor.tsx`, `extensions.ts` | One TipTap instance stays mounted across note switches. |
| Images | `ImageExtension.ts`, `ImageComponent.tsx`, `ImageCropModal.tsx` | Resize, align, crop, download and delete. |
| Code blocks | `CodeBlockComponent.tsx`, `FloatingCodeBlockToolbar.tsx`, `useCodeLanguageMenuLayout.ts` | Language menu and syntax grammars loaded on demand. |
| Block controls | `FullscreenBlockControls.tsx`, `fullscreenBlockActions.ts` | Insert or move blocks from the gutter in fullscreen. |
| Context menu | `EditorContextMenu.tsx`, `contextMenuUtils.ts` | Right-click actions. |
| Slash commands | `SlashCommand.tsx` | The `/` menu for inserting and formatting blocks. |
| Block selection | `src/extensions/BlockSelection.ts`, `src/extensions/useBlockDrag.ts`, `src/extensions/useAutoScroll.ts` | Select blocks by dragging, with automatic scrolling. |
| Markdown | `markdownUtils.ts`, `src/lib/utils.ts` | Import, copy and export. |
| Keyboard and clicks | `shortcutsExtension.ts`, `clickSelectionExtension.ts`, `horizontalRuleExtension.ts` | Editing shortcuts, triple-click selection and dividers. |
| Find and replace | `searchExtension.ts`, `src/components/FindBar.tsx` | Opens with `⌘F`. |

### Interface (`src/components/`)

| Feature | Files | Notes |
| --- | --- | --- |
| Entry point | `src/main.tsx`, `src/App.tsx` | Loads the notes window or Settings. `App.tsx` coordinates the notes window. |
| Title bar and resizing | `TitleBar.tsx`, `WindowResizeHandles.tsx` | Note actions, save warnings and window edges. |
| Formatting toolbar | `BottomToolbar.tsx` | Text formatting, blocks, theme and fonts. |
| Smart Search | `SmartSearch.tsx` | Opens with `⌘P`. |
| Command Palette | `CommandPalette.tsx`, `PaletteSubViews.tsx` | Opens with `⌘K`. |
| Scroll slider | `DocumentTickSlider.tsx` | Scrolls long notes. |
| Caret | `SmoothCaret.tsx` | Optional animated caret. |
| Trash | `TrashDialog.tsx`, `MoveToTrashDialog.tsx` | Restore or permanently delete notes. |
| Save conflicts | `SwitchConflictModal.tsx` | Offers choices when edits could not be saved. |
| Markdown preview | `MarkdownViewerModal.tsx` | Shows a Markdown file without importing it. |
| Shortcut list | `ShortcutsModal.tsx` | Lists the configured shortcuts. |
| Settings | `src/SettingsApp.tsx`, `SettingsNavigation.tsx` | General, Commands, Storage and About. |

### Preferences and design

| Feature | Files | Notes |
| --- | --- | --- |
| Theme | `src/lib/theme.ts`, `src/index.css` | Color modes, accents, fonts and glass clarity. |
| Settings sync | `src/lib/settingsSync.ts` | Sends changes between windows and matches shortcuts, including the Hyper key. |
| Shortcut settings | `src/lib/commandsConfig.ts` | Defaults, saved changes and conflicts. |
| Zoom | `src/lib/zoom.ts` | Separate levels for windowed and fullscreen modes. |
| Design language | `.agents/skills/liquid-glass-design/SKILL.md` | Liquid Glass guidelines. |
