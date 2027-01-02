use crate::database::{Database, Note, NoteSummary, TrashedNoteSummary};
use crate::search::SearchResult;
use std::sync::Arc;
use tauri::State;
use uuid::Uuid;

static FLUSH_CONDVAR: std::sync::Condvar = std::sync::Condvar::new();
static FLUSH_DONE: std::sync::Mutex<(u32, Option<bool>)> = std::sync::Mutex::new((0, None));

#[tauri::command]
pub fn flush_done(window: tauri::WebviewWindow, attempt: u32, ok: bool) {
    if window.label() == "main" {
        record_flush_done(attempt, ok);
    }
}

fn record_flush_done(attempt: u32, ok: bool) {
    let mut done = FLUSH_DONE.lock().unwrap_or_else(|e| e.into_inner());
    if done.0 == attempt && done.1.is_none() {
        done.1 = Some(ok);
        FLUSH_CONDVAR.notify_all();
    }
}

pub fn begin_exit_flush() -> u32 {
    let mut done = FLUSH_DONE.lock().unwrap_or_else(|e| e.into_inner());
    let attempt = done.0.wrapping_add(1);
    *done = (attempt, None);
    attempt
}

pub fn wait_for_flush_done(attempt: u32, timeout: std::time::Duration) -> bool {
    let done = FLUSH_DONE.lock().unwrap_or_else(|e| e.into_inner());
    let (done, _) = FLUSH_CONDVAR
        .wait_timeout_while(done, timeout, |done| done.0 == attempt && done.1.is_none())
        .unwrap_or_else(|e| e.into_inner());
    *done == (attempt, Some(true))
}

pub struct ToggleShortcuts(pub std::sync::Mutex<Vec<String>>);
/// The menu bar item that shows the toggle shortcut.
#[derive(Default)]
pub struct ToggleMenuItem(std::sync::Mutex<Option<tauri::menu::MenuItem<tauri::Wry>>>);
pub struct AlwaysOnTopState(pub std::sync::atomic::AtomicBool);

#[tauri::command]
pub fn get_app_architecture() -> &'static str {
    #[cfg(target_os = "macos")]
    {
        use objc2::rc::autoreleasepool;
        use tauri_nspanel::objc2_foundation::{
            NSBundle, NSBundleExecutableArchitectureARM64, NSBundleExecutableArchitectureX86_64,
        };

        let (apple_silicon, intel) = autoreleasepool(|_| {
            let mut apple_silicon = false;
            let mut intel = false;
            if let Some(architectures) = NSBundle::mainBundle().executableArchitectures() {
                for architecture in architectures.iter() {
                    let cpu_type = architecture.unsignedIntValue();
                    apple_silicon |= cpu_type == NSBundleExecutableArchitectureARM64;
                    intel |= cpu_type == NSBundleExecutableArchitectureX86_64;
                }
            }
            (apple_silicon, intel)
        });

        match (apple_silicon, intel) {
            (true, true) => return "Universal (Apple Silicon and Intel)",
            (true, false) => return "Apple Silicon",
            (false, true) => return "Intel",
            (false, false) => {} // An unbundled development build may lack bundle metadata.
        }
    }

    match std::env::consts::ARCH {
        "aarch64" => "Apple Silicon",
        "x86_64" => "Intel",
        arch => arch,
    }
}

#[tauri::command]
pub fn set_toggle_shortcut(app: tauri::AppHandle, shortcut: Option<String>) -> Result<(), String> {
    use tauri::Manager;
    use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut};
    let mut desired = shortcut.into_iter().collect::<Vec<_>>();
    // Keep the legacy alternate only with the unchanged default shortcut.
    if desired.first().is_some_and(|s| s == "Shift+CommandOrControl+Space") {
        desired.push("CommandOrControl+Shift+N".into());
    }
    for value in &desired { value.parse::<Shortcut>().map_err(|e| e.to_string())?; }
    let state = app.state::<ToggleShortcuts>();
    let mut current = state.0.lock().unwrap_or_else(|e| e.into_inner());
    if *current == desired { return Ok(()); }
    app.global_shortcut().unregister_all().map_err(|e| e.to_string())?;
    for value in &desired {
        if let Err(error) = app.global_shortcut().register(value.as_str()) {
            let _ = app.global_shortcut().unregister_all();
            for old in current.iter() { let _ = app.global_shortcut().register(old.as_str()); }
            return Err(error.to_string());
        }
    }
    if let Some(item) = app.state::<ToggleMenuItem>().0.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
        let _ = item.set_accelerator(desired.first());
    }
    *current = desired;
    Ok(())
}

static PENDING_NOTE_LINK: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

pub fn note_id_from_url(value: &str) -> Option<String> {
    let url = tauri::Url::parse(value).ok()?;
    if !matches!(url.scheme(), "notefast" | "raynote") || url.host_str() != Some("note") { return None; }
    let id = url.path().strip_prefix('/')?;
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') { return None; }
    Some(id.to_string())
}

pub fn route_note_link(app: &tauri::AppHandle, value: &str) {
    use tauri::Emitter;
    if let Some(id) = note_id_from_url(value) {
        *PENDING_NOTE_LINK.lock().unwrap_or_else(|e| e.into_inner()) = Some(id);
        let _ = app.emit("open-note", ());
    }
}

#[tauri::command]
pub fn take_pending_note_link() -> Option<String> {
    PENDING_NOTE_LINK.lock().unwrap_or_else(|e| e.into_inner()).take()
}

#[tauri::command]
pub async fn get_all_notes(
    db: State<'_, Arc<Database>>,
    limit: Option<usize>,
) -> Result<Vec<NoteSummary>, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        match limit {
            Some(lim) => db.get_recent_summaries(lim).map_err(|e| e.to_string()),
            None => {
                let all = db.get_all_notes_arc().map_err(|e| e.to_string())?;
                Ok((*all).clone())
            }
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn search_documents(
    db: State<'_, Arc<Database>>,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<SearchResult>, String> {
    let db = db.inner().clone();
    let limit = limit.unwrap_or(30);
    tauri::async_runtime::spawn_blocking(move || {
        db.search_documents(&query, limit).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn get_recent_notes(
    db: State<'_, Arc<Database>>,
    limit: Option<usize>,
) -> Result<Vec<SearchResult>, String> {
    let db = db.inner().clone();
    let limit = limit.unwrap_or(30);
    tauri::async_runtime::spawn_blocking(move || {
        db.get_recent_notes(limit).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn get_adjacent_note(
    db: State<'_, Arc<Database>>,
    id: String,
    direction: String,
) -> Result<Option<String>, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        db.get_adjacent_note(&id, &direction).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn get_note(
    db: State<'_, Arc<Database>>,
    id: String,
    known_updated_at: Option<String>,
) -> Result<Option<Note>, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        db.get_note_if_changed(&id, known_updated_at.as_deref()).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn create_note(db: State<'_, Arc<Database>>) -> Result<Note, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let now = crate::timestamp::now();
        let note = Note {
            id: Uuid::new_v4().to_string(),
            title: String::new(),
            content: "{\"type\":\"doc\",\"content\":[{\"type\":\"heading\",\"attrs\":{\"level\":1},\"content\":[]}]}".to_string(),
            preview: String::new(),
            created_at: now.clone(),
            updated_at: now,
            is_pinned: false,
        };
        db.create_note(&note).map_err(|e| e.to_string())?;
        Ok(note)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Create a complete document in one SQLite insert. Returning just metadata
/// avoids sending large image data back to the process that already owns it.
#[tauri::command]
pub async fn create_note_with_content(
    db: State<'_, Arc<Database>>,
    title: String,
    content: String,
) -> Result<NoteSummary, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || insert_document(&db, title, content))
        .await
        .map_err(|e| e.to_string())?
}

fn insert_document(db: &Database, title: String, content: String) -> Result<NoteSummary, String> {
    let now = crate::timestamp::now();
    let note = Note {
        id: Uuid::new_v4().to_string(),
        title,
        content,
        preview: String::new(),
        created_at: now.clone(),
        updated_at: now,
        is_pinned: false,
    };
    let preview = db.create_note_with_preview(&note).map_err(|e| e.to_string())?;
    Ok(NoteSummary {
        id: note.id,
        title_lower: note.title.to_lowercase(),
        title: note.title,
        preview,
        created_at: note.created_at,
        updated_at: note.updated_at,
        is_pinned: false,
    })
}

pub fn map_update_note_error(e: rusqlite::Error) -> String {
    if matches!(e, rusqlite::Error::QueryReturnedNoRows) {
        "NOTE_NOT_FOUND".to_string()
    } else {
        e.to_string()
    }
}

#[tauri::command]
pub async fn update_note(
    db: State<'_, Arc<Database>>,
    id: String,
    title: String,
    content: String,
    expected_updated_at: Option<String>,
    journal: Option<bool>,
    media: Option<crate::database::MediaTransfer>,
) -> Result<String, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        db.save_editor_note(&id, &title, &content, expected_updated_at.as_deref(), journal.unwrap_or_default(), media)?
            .ok_or_else(|| "NOTE_REVISION_CONFLICT".to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn discard_recovery_draft(db: State<'_, Arc<Database>>, id: String) -> Result<(), String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.discard_draft(&id).map_err(|e| e.to_string()))
        .await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn move_library_to_trash(db: State<'_, Arc<Database>>) -> Result<crate::database::TrashOutcome, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.move_library_to_trash().map_err(|e| e.to_string()))
        .await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn delete_note(db: State<'_, Arc<Database>>, id: String) -> Result<(), String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        db.delete_note(&id).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn list_trashed_notes(
    db: State<'_, Arc<Database>>,
) -> Result<Vec<TrashedNoteSummary>, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.list_trashed_notes().map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn restore_trashed_note(db: State<'_, Arc<Database>>, id: String) -> Result<(), String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.restore_trashed_note(&id).map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn purge_trashed_note(db: State<'_, Arc<Database>>, id: String) -> Result<(), String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.purge_trashed_note(&id).map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn restore_all_trashed_notes(db: State<'_, Arc<Database>>) -> Result<usize, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        db.restore_all_trashed_notes().map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn purge_trashed_notes(db: State<'_, Arc<Database>>, ids: Vec<String>) -> Result<usize, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.purge_trashed_notes(&ids).map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn toggle_pin(db: State<'_, Arc<Database>>, id: String) -> Result<bool, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        db.toggle_pin(&id).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FeedbackKind {
    Alignment,
    LevelChange,
}

#[tauri::command]
pub fn perform_haptic(window: tauri::WebviewWindow, kind: FeedbackKind) {
    #[cfg(target_os = "macos")]
    {
        let _ = window.run_on_main_thread(move || crate::feedback::pulse(kind));
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (window, kind);
}

#[tauri::command]
pub fn start_native_drag(window: tauri::WebviewWindow) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        use objc2::msg_send;
        use objc2::runtime::AnyObject;
        use tauri_nspanel::objc2_foundation::NSPoint;
        #[cfg(debug_assertions)]
        use tauri_nspanel::objc2_foundation::NSRect;

        let ns_window_ptr = window.ns_window().map_err(|e| e.to_string())? as *mut AnyObject;
        unsafe {
            if let Some(ns_win) = ns_window_ptr.as_ref() {
                let screen_loc: NSPoint = msg_send![objc2::class!(NSEvent), mouseLocation];
                let window_loc: NSPoint = msg_send![ns_win, convertPointFromScreen: screen_loc];
                #[cfg(debug_assertions)]
                {
                    let frame: NSRect = msg_send![ns_win, frame];
                    let scale: f64 = msg_send![ns_win, backingScaleFactor];
                    eprintln!(
                        "=== DRAG DIAGNOSTICS: Screen=({:.1}, {:.1}), WindowLoc=({:.1}, {:.1}), Frame=({:.1}, {:.1}, {:.1}x{:.1}), Scale={:.1} ===",
                        screen_loc.x, screen_loc.y, window_loc.x, window_loc.y, frame.origin.x, frame.origin.y, frame.size.width, frame.size.height, scale
                    );
                }

                let app_class = objc2::class!(NSApplication);
                let shared_app: *mut AnyObject = msg_send![app_class, sharedApplication];
                let current_event: *mut AnyObject = msg_send![shared_app, currentEvent];

                let window_number: isize = msg_send![ns_win, windowNumber];
                let timestamp: f64 = if let Some(ev) = current_event.as_ref() {
                    msg_send![ev, timestamp]
                } else {
                    0.0
                };
                let modifier_flags: usize = if let Some(ev) = current_event.as_ref() {
                    msg_send![ev, modifierFlags]
                } else {
                    0
                };

                let event_class = objc2::class!(NSEvent);
                let drag_event: *mut AnyObject = msg_send![
                    event_class,
                    mouseEventWithType: 1usize, // LeftMouseDown
                    location: window_loc,       // Correct window-relative point!
                    modifierFlags: modifier_flags,
                    timestamp: timestamp,
                    windowNumber: window_number,
                    context: std::ptr::null_mut::<AnyObject>(),
                    eventNumber: 0isize,
                    clickCount: 1isize,
                    pressure: 1.0f32
                ];

                use tauri::Manager;
                let main = window.label() == "main";
                if !main || !is_panel_fullscreen() {
                    let file = if main {
                        window.app_handle().path().app_data_dir().ok()
                            .map(|dir| dir.join("window_state.json"))
                    } else {
                        None
                    };
                    // Tauri supplies a live NSWindow for this synchronous AppKit command.
                    let native = &*ns_window_ptr.cast::<objc2_app_kit::NSWindow>();
                    crate::feedback::begin_move(native, file);
                }
                let _: () = msg_send![ns_win, performWindowDragWithEvent: drag_event];
            }
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = window.start_dragging();
    }
    Ok(())
}

#[derive(serde::Serialize, serde::Deserialize, Clone, Copy, Debug)]
pub struct NativeWindowFrame {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[tauri::command]
pub fn get_native_window_frame(window: tauri::WebviewWindow) -> Result<NativeWindowFrame, String> {
    #[cfg(target_os = "macos")]
    {
        use objc2::msg_send;
        use objc2::runtime::AnyObject;
        use tauri_nspanel::objc2_foundation::NSRect;

        let ns_window_ptr = window.ns_window().map_err(|e| e.to_string())? as *mut AnyObject;
        unsafe {
            if let Some(ns_win) = ns_window_ptr.as_ref() {
                let frame: NSRect = msg_send![ns_win, frame];
                return Ok(NativeWindowFrame {
                    x: frame.origin.x,
                    y: frame.origin.y,
                    width: frame.size.width,
                    height: frame.size.height,
                });
            }
        }
        Err("Failed to get NSWindow frame".to_string())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let pos = window.outer_position().map_err(|e| e.to_string())?;
        let size = window.inner_size().map_err(|e| e.to_string())?;
        Ok(NativeWindowFrame {
            x: pos.x as f64,
            y: pos.y as f64,
            width: size.width as f64,
            height: size.height as f64,
        })
    }
}

#[cfg(target_os = "macos")]
static PANEL_FULLSCREEN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

#[cfg(target_os = "macos")]
thread_local! {
    static FULLSCREEN_FRAMES: std::cell::Cell<Option<(
        tauri_nspanel::objc2_foundation::NSRect,
        tauri_nspanel::objc2_foundation::NSSize,
    )>> =
        const { std::cell::Cell::new(None) };
}

#[cfg(target_os = "macos")]
pub(crate) fn is_panel_fullscreen() -> bool {
    PANEL_FULLSCREEN.load(std::sync::atomic::Ordering::SeqCst)
}

#[cfg(target_os = "macos")]
pub(crate) fn exit_panel_fullscreen_after_resize(window: &tauri::WebviewWindow) -> bool {
    use objc2::{msg_send, runtime::AnyObject};
    use tauri_nspanel::objc2_foundation::NSRect;

    FULLSCREEN_FRAMES.with(|frames| {
        let Some((_, expanded_size)) = frames.get() else { return false };
        let Ok(ptr) = window.ns_window() else { return false };
        let Some(panel) = (unsafe { (ptr as *mut AnyObject).as_ref() }) else { return false };
        let frame: NSRect = unsafe { msg_send![panel, frame] };
        // Ignore resize notifications for the frame applied when entering fullscreen.
        if frame.size == expanded_size {
            return false;
        }
        frames.set(None);
        PANEL_FULLSCREEN.store(false, std::sync::atomic::Ordering::SeqCst);
        true
    })
}

#[tauri::command]
pub async fn toggle_note_fullscreen(window: tauri::WebviewWindow) -> Result<bool, String> {
    if window.label() != "main" {
        return Err("Fullscreen is available only for the note window".into());
    }

    #[cfg(target_os = "macos")]
    {
        use objc2::msg_send;
        use objc2::runtime::AnyObject;
        use tauri_nspanel::objc2_foundation::NSRect;

        let (reply, mut result) = tauri::async_runtime::channel(1);
        let panel_window = window.clone();
        window.run_on_main_thread(move || {
            let outcome = (|| {
                let ptr = panel_window.ns_window().map_err(|e| e.to_string())? as *mut AnyObject;
                let panel = unsafe { ptr.as_ref() }.ok_or("Note window is unavailable")?;

                let (enabled, target_frame) = FULLSCREEN_FRAMES.with(|frames| unsafe {
                    if let Some((frame, _)) = frames.take() {
                        PANEL_FULLSCREEN.store(false, std::sync::atomic::Ordering::SeqCst);
                        // The display it came from may be gone.
                        return Ok::<_, String>((false, crate::recovered_frame(frame).unwrap_or(frame)));
                    }

                    let screen: *mut AnyObject = msg_send![panel, screen];
                    let screen = screen.as_ref().ok_or("Note window has no active display")?;
                    let frame: NSRect = msg_send![panel, frame];
                    // Persist the last windowed frame before expanding. The expanded
                    // frame itself must never replace the windowed restore point.
                    use tauri::Manager;
                    if let Ok(app_dir) = panel_window.app_handle().path().app_data_dir() {
                        let state = serde_json::json!({ "x": frame.origin.x, "y": frame.origin.y,
                            "width": frame.size.width, "height": frame.size.height });
                        let _ = std::fs::create_dir_all(&app_dir);
                        let _ = std::fs::write(app_dir.join("window_state.json"), state.to_string());
                        let size = serde_json::json!({ "width": frame.size.width, "height": frame.size.height });
                        let _ = std::fs::write(app_dir.join("window_size.json"), size.to_string());
                    }
                    let mut expanded_frame: NSRect = msg_send![screen, visibleFrame];
                    const DISPLAY_MARGIN: f64 = 12.0;
                    expanded_frame.origin.x += DISPLAY_MARGIN;
                    expanded_frame.origin.y += DISPLAY_MARGIN;
                    expanded_frame.size.width -= 2.0 * DISPLAY_MARGIN;
                    expanded_frame.size.height -= 2.0 * DISPLAY_MARGIN;

                    frames.set(Some((frame, expanded_frame.size)));
                    PANEL_FULLSCREEN.store(true, std::sync::atomic::Ordering::SeqCst);
                    Ok((true, expanded_frame))
                })?;

                let _: () = unsafe { msg_send![panel, setFrame: target_frame, display: true] };
                Ok(enabled)
            })();
            let _ = reply.try_send(outcome);
        }).map_err(|e| e.to_string())?;

        result.recv().await.ok_or_else(|| "Fullscreen update was interrupted".to_string())?
    }

    #[cfg(not(target_os = "macos"))]
    {
        let enabled = !window.is_fullscreen().map_err(|e| e.to_string())?;
        window.set_fullscreen(enabled).map_err(|e| e.to_string())?;
        Ok(enabled)
    }
}

#[tauri::command]
pub fn set_native_window_frame(
    window: tauri::WebviewWindow,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    save: bool,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        if is_panel_fullscreen() {
            return Ok(());
        }
        use objc2::msg_send;
        use objc2::runtime::AnyObject;
        use tauri_nspanel::objc2_foundation::{NSPoint, NSSize, NSRect};

        let ns_window_ptr = window.ns_window().map_err(|e| e.to_string())? as *mut AnyObject;
        unsafe {
            if let Some(ns_win) = ns_window_ptr.as_ref() {
                // Use the window's current display, so dragging an edge across
                // a display boundary cannot grow the window onto that display.
                let screen: *mut AnyObject = msg_send![ns_win, screen];
                let screen = screen.as_ref().ok_or("Window has no active display")?;
                let bounds: NSRect = msg_send![screen, visibleFrame];
                let visible = (bounds.origin.x, bounds.origin.y, bounds.size.width, bounds.size.height);
                let constrained = crate::window_geometry::resize_frame((x, y, width, height), visible);
                let native = &*ns_window_ptr.cast::<objc2_app_kit::NSWindow>();
                let (x, y, width, height) = crate::feedback::resize(native, constrained, visible, save);
                let frame = NSRect {
                    origin: NSPoint { x, y },
                    size: NSSize { width, height },
                };
                let current: NSRect = msg_send![ns_win, frame];
                if current != frame {
                    // Custom edge drags bypass AppKit's live-resize loop.
                    // Each pointer sample is already an interpolated frame.
                    let _: () = msg_send![ns_win, setFrame: frame, display: true, animate: false];
                }

                if save && window.label() == "main" {
                    // AppKit may round a half-point center to the backing pixel grid.
                    let frame = native.frame();
                    use tauri::Manager;
                    if let Ok(app_dir) = window.app_handle().path().app_data_dir() {
                        let state_file = app_dir.join("window_state.json");
                        let size_file = app_dir.join("window_size.json");
                        let json = serde_json::json!({
                            "x": frame.origin.x,
                            "y": frame.origin.y,
                            "width": frame.size.width,
                            "height": frame.size.height
                        });
                        let _ = std::fs::write(state_file, json.to_string());
                        let size_json = serde_json::json!({
                            "width": frame.size.width,
                            "height": frame.size.height
                        });
                        let _ = std::fs::write(size_file, size_json.to_string());
                    }
                }
            }
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        use tauri::{Position, Size, PhysicalPosition, PhysicalSize};
        let _ = window.set_position(Position::Physical(PhysicalPosition { x: x as i32, y: y as i32 }));
        let _ = window.set_size(Size::Physical(PhysicalSize { width: width as u32, height: height as u32 }));
    }
    Ok(())
}


#[tauri::command]
pub fn hide_window(window: tauri::WebviewWindow) -> Result<(), String> {
    use tauri::Emitter;
    let _ = window.emit("panel-will-hide", ());

    #[cfg(target_os = "macos")]
    {
        use tauri::Manager;
        use tauri_nspanel::ManagerExt;
        let app = window.app_handle().clone();
        app.run_on_main_thread(move || {
            if window.label() == "main" {
                if let Ok(panel) = window.app_handle().get_webview_panel("main") {
                    crate::hide_main_panel(&panel);
                    return;
                }
            }
            let _ = window.hide();
        }).map_err(|e| e.to_string())?;
    }
    #[cfg(not(target_os = "macos"))]
    {
        window.hide().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn quit_app(app: tauri::AppHandle) {
    app.exit(0);
}

#[tauri::command]
pub fn save_window_size(app: tauri::AppHandle, width: f64, height: f64) -> Result<(), String> {
    use tauri::Manager;
    #[cfg(target_os = "macos")]
    if is_panel_fullscreen() { return Ok(()); }
    #[cfg(not(target_os = "macos"))]
    if app.get_webview_window("main").and_then(|window| window.is_fullscreen().ok()).unwrap_or(false) { return Ok(()); }
    if width >= 320.0 && height >= 400.0 {
        let app_dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
        std::fs::create_dir_all(&app_dir).map_err(|e| e.to_string())?;

        #[cfg(target_os = "macos")]
        {
            use objc2::msg_send;
            use objc2::runtime::AnyObject;
            use tauri_nspanel::objc2_foundation::NSRect;

            if let Some(win) = app.get_webview_window("main") {
                if let Ok(ptr) = win.ns_window() {
                    unsafe {
                        if let Some(ns_win) = (ptr as *mut AnyObject).as_ref() {
                            let frame: NSRect = msg_send![ns_win, frame];
                            let state_file = app_dir.join("window_state.json");
                            let json = serde_json::json!({
                                "x": frame.origin.x,
                                "y": frame.origin.y,
                                "width": frame.size.width,
                                "height": frame.size.height
                            });
                            let _ = std::fs::write(state_file, json.to_string());
                        }
                    }
                }
            }
        }

        let size_file = app_dir.join("window_size.json");
        let json = serde_json::json!({
            "width": width,
            "height": height
        });
        std::fs::write(size_file, json.to_string()).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn get_drag_diagnostics(window: tauri::WebviewWindow) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "macos")]
    {
        use objc2::msg_send;
        use objc2::runtime::AnyObject;
        use tauri_nspanel::objc2_foundation::{NSPoint, NSRect};

        let ns_window_ptr = window.ns_window().map_err(|e| e.to_string())? as *mut AnyObject;
        let (screen_loc, window_loc, frame, scale) = unsafe {
            let ns_win = ns_window_ptr.as_ref().ok_or("null window")?;
            let screen_loc: NSPoint = msg_send![objc2::class!(NSEvent), mouseLocation];
            let window_loc: NSPoint = msg_send![ns_win, convertPointFromScreen: screen_loc];
            let frame: NSRect = msg_send![ns_win, frame];
            let scale: f64 = msg_send![ns_win, backingScaleFactor];
            (screen_loc, window_loc, frame, scale)
        };

        let outer_pos = window.outer_position().map_err(|e| e.to_string())?;
        let logical_pos = outer_pos.to_logical::<f64>(scale);

        Ok(serde_json::json!({
            "backing_scale_factor": scale,
            "native_frame": {
                "x": frame.origin.x,
                "y": frame.origin.y,
                "width": frame.size.width,
                "height": frame.size.height,
            },
            "screen_mouse_location": {
                "x": screen_loc.x,
                "y": screen_loc.y,
            },
            "window_relative_location": {
                "x": window_loc.x,
                "y": window_loc.y,
            },
            "tauri_physical_position": {
                "x": outer_pos.x,
                "y": outer_pos.y,
            },
            "tauri_logical_position": {
                "x": logical_pos.x,
                "y": logical_pos.y,
            }
        }))
    }
    #[cfg(not(target_os = "macos"))]
    {
        Ok(serde_json::json!({}))
    }
}

#[tauri::command]
pub fn open_settings_window(app: tauri::AppHandle, section: Option<String>) -> Result<(), String> {
    use tauri::Manager;
    use std::sync::atomic::Ordering;

    let ready = app.state::<crate::SettingsWindowReady>();
    let updates_requested = section.as_deref() == Some("updates");
    if let Some(win) = app.get_webview_window("settings") {
        #[cfg(target_os = "macos")]
        if ready.closed.swap(false, Ordering::AcqRel) {
            // WebKit may suspend a hidden view. Stage without showing the
            // previous session, then wait for the fresh pane to commit.
            crate::stage_window_for_render(&win);
            if let Err(error) = settings_session(&win, true, updates_requested) {
                ready.closed.store(true, Ordering::Release);
                let _ = win.hide();
                return Err(error);
            }
            return Ok(());
        }
        if updates_requested {
            ready.updates_requested.store(true, Ordering::Release);
        }
        // A second request during startup must not expose the empty webview.
        if ready.ready.load(Ordering::Acquire) {
            show_requested_software_updates(&win);
            show_settings_window(&win);
        }
        return Ok(());
    }

    ready.ready.store(false, Ordering::Release);
    ready.updates_requested.store(false, Ordering::Release);
    #[cfg(target_os = "macos")]
    ready.closed.store(false, Ordering::Release);
    let route = if updates_requested {
        "index.html?window=settings&section=updates"
    } else {
        "index.html?window=settings"
    };
    let builder = tauri::WebviewWindowBuilder::new(
        &app,
        "settings",
        tauri::WebviewUrl::App(route.into()),
    )
    .title("RayNote Settings")
    .visible(false)
    .inner_size(760.0, 680.0)
    .min_inner_size(560.0, 460.0)
    .resizable(true)
    .decorations(cfg!(target_os = "macos"))
    .transparent(true)
    .shadow(true)
    .accept_first_mouse(true);

    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true);
    let settings_window = builder.build().map_err(|e| e.to_string())?;

    #[cfg(target_os = "macos")]
    {
        // Accessory apps need an explicit primary window to enter a fullscreen Space.
        let window = settings_window.clone();
        settings_window.run_on_main_thread(move || {
            use objc2_app_kit::{NSWindow, NSWindowButton, NSWindowCollectionBehavior};
            let Ok(ptr) = window.ns_window() else { return };
            if let Some(native) = unsafe { ptr.cast::<NSWindow>().as_ref() } {
                native.setCollectionBehavior(NSWindowCollectionBehavior::FullScreenPrimary);
                // Keep the titled window for native fullscreen, but use the sidebar
                // controls so the lights keep their colors when Settings loses focus.
                for kind in [NSWindowButton::CloseButton, NSWindowButton::MiniaturizeButton, NSWindowButton::ZoomButton] {
                    if let Some(button) = native.standardWindowButton(kind) {
                        button.setHidden(true);
                    }
                }
            }
        }).map_err(|err| err.to_string())?;
        // The listener belongs to this window and is dropped on destruction.
        // Resolve the live window on focus changes without retaining its webview.
        settings_window.on_window_event(move |event| {
            match event {
                tauri::WindowEvent::Focused(_) => {
                    if let Some(window) = app.get_webview_window("settings") {
                        order_settings_window(&window, false);
                    }
                }
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    if close_settings_window(app.clone()).is_ok() {
                        api.prevent_close();
                    }
                }
                _ => {}
            }
        });
        crate::install_window_glass(&settings_window, crate::WindowGlass::Settings);
        crate::stage_window_for_render(&settings_window);
    }

    Ok(())
}

pub(crate) fn show_requested_software_updates(window: &tauri::WebviewWindow) {
    use std::sync::atomic::Ordering;
    use tauri::{Emitter, Manager};

    if window.state::<crate::SettingsWindowReady>().updates_requested.swap(false, Ordering::AcqRel) {
        let _ = window.emit("show-software-updates", ());
    }
}

#[cfg(target_os = "macos")]
fn settings_level(
    focused: bool,
    panel_visible: bool,
    floating: bool,
) -> objc2_app_kit::NSWindowLevel {
    if focused && panel_visible && floating {
        objc2_app_kit::NSFloatingWindowLevel
    } else {
        objc2_app_kit::NSNormalWindowLevel
    }
}

#[cfg(target_os = "macos")]
fn order_settings_window(window: &tauri::WebviewWindow, reveal: bool) {
    use objc2_app_kit::{NSFloatingWindowLevel, NSWindow};
    use tauri::Manager;

    let Ok(ptr) = window.ns_window() else { return };
    // SAFETY: Tauri owns the live window. Both reveal and AppKit focus events
    // run on the main thread. Read current key status to ignore stale events.
    let Some(native) = (unsafe { ptr.cast::<NSWindow>().as_ref() }) else {
        return;
    };
    let focused = reveal || native.isKeyWindow();
    let floating = window
        .state::<AlwaysOnTopState>()
        .0
        .load(std::sync::atomic::Ordering::Acquire);
    let panel_visible = window
        .get_webview_window("main")
        .is_some_and(|panel| panel.is_visible().unwrap_or(false));
    // AppKit orders windows within each level. Match the floating note while
    // using Settings and return to ordinary window ordering on blur.
    let level = settings_level(focused, panel_visible, floating);
    if native.level() != level {
        native.setLevel(level);
    }
    if reveal {
        native.setAlphaValue(1.0);
        native.makeKeyAndOrderFront(None);
    } else if level == NSFloatingWindowLevel && native.isVisible() {
        native.orderFront(None);
    }
}

pub(crate) fn show_settings_window(settings_window: &tauri::WebviewWindow) {
    let _ = settings_window.unminimize();
    let _ = settings_window.show();
    let _ = settings_window.set_focus();

    #[cfg(target_os = "macos")]
    unsafe {
        use objc2::msg_send;
        use objc2::runtime::AnyObject;
        let app_class = objc2::class!(NSApplication);
        let shared_app: *mut AnyObject = msg_send![app_class, sharedApplication];
        let _: () = msg_send![shared_app, activateIgnoringOtherApps: true];
        order_settings_window(settings_window, true);
    }
}

#[cfg(target_os = "macos")]
fn should_restore_note_focus(
    settings_was_key: bool,
    app_active: bool,
    panel_visible: bool,
    panel_minimized: bool,
) -> bool {
    settings_was_key && app_active && panel_visible && !panel_minimized
}

#[cfg(target_os = "macos")]
fn restore_note_focus_after_settings(settings: &tauri::WebviewWindow, was_key: bool) {
    use objc2_app_kit::NSApplication;
    use tauri::Manager;
    use tauri_nspanel::objc2_foundation::MainThreadMarker;

    let Some(main) = MainThreadMarker::new() else {
        return;
    };
    let Some(panel) = settings.get_webview_window("main") else {
        return;
    };
    if should_restore_note_focus(
        was_key,
        NSApplication::sharedApplication(main).isActive(),
        panel.is_visible().unwrap_or(false),
        panel.is_minimized().unwrap_or(true),
    ) {
        // A focused DOM editor can still lack the AppKit key window. Restore
        // both synchronously while the panel is known to be visible.
        crate::show_and_focus_main_panel_inner(settings.app_handle());
    }
}

#[tauri::command]
pub fn set_always_on_top(app: tauri::AppHandle, always_on_top: bool) -> Result<(), String> {
    use tauri::Manager;
    if let Some(state) = app.try_state::<AlwaysOnTopState>() {
        state.0.store(always_on_top, std::sync::atomic::Ordering::SeqCst);
    }
    #[cfg(target_os = "macos")]
    {
        use tauri_nspanel::ManagerExt;
        use objc2::msg_send;
        use objc2::runtime::AnyObject;

        let level_i64: i64 = if always_on_top { 1000 } else { 0 };
        let level_isize: isize = if always_on_top { 1000 } else { 0 };

        // 1. Update tauri_nspanel WebviewPanel level & floating property
        if let Ok(panel) = app.get_webview_panel("main") {
            panel.set_level(level_i64);
            panel.set_floating_panel(always_on_top);
        }

        // 2. Update NSWindow / NSPanel pointer and window manager flags
        if let Some(win) = app.get_webview_window("main") {
            if let Ok(ptr) = win.ns_window() {
                unsafe {
                    if let Some(ns_win) = (ptr as *mut AnyObject).as_ref() {
                        let behavior: usize = (1 << 0) | (1 << 6) | (1 << 8);
                        let _: () = msg_send![ns_win, setCollectionBehavior: behavior];
                        let _: () = msg_send![ns_win, setLevel: level_isize];
                        let _: () = msg_send![ns_win, setFloatingPanel: always_on_top];
                        if app.state::<crate::MainWindowReady>().0.load(std::sync::atomic::Ordering::Acquire)
                            && win.is_visible().unwrap_or(false) {
                            if always_on_top {
                                let _: () = msg_send![ns_win, orderFrontRegardless];
                            } else {
                                let _: () = msg_send![ns_win, orderBack: std::ptr::null_mut::<AnyObject>()];
                            }
                        }
                    }
                }
            }
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        if let Some(win) = app.get_webview_window("main") {
            let _ = win.set_always_on_top(always_on_top);
        }
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn settings_session(win: &tauri::WebviewWindow, open: bool, updates: bool) -> Result<(), String> {
    use tauri::Emitter;
    win.emit_to("settings", "settings-session", serde_json::json!({ "open": open, "updates": updates }))
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub fn close_settings_window(app: tauri::AppHandle) -> Result<(), String> {
    use tauri::Manager;
    if let Some(win) = app.get_webview_window("settings") {
        #[cfg(target_os = "macos")]
        {
            use std::sync::atomic::Ordering;
            let state = app.state::<crate::SettingsWindowReady>();
            if state.closed.load(Ordering::Acquire) {
                return Ok(());
            }
            let was_key = win.is_focused().unwrap_or(false);
            if win.is_fullscreen().unwrap_or(false) {
                win.set_fullscreen(false).map_err(|err| err.to_string())?;
            }
            // Keep one native window. Creating a fresh WKWebView per visit
            // retains a new pair of Wry scheme handlers and a Tao window.
            win.hide().map_err(|err| err.to_string())?;
            state.closed.store(true, Ordering::Release);
            state.ready.store(false, Ordering::Release);
            state.updates_requested.store(false, Ordering::Release);
            restore_note_focus_after_settings(&win, was_key);
            settings_session(&win, false, false)?;
        }
        #[cfg(not(target_os = "macos"))]
        win.destroy().map_err(|err| err.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn open_app_data_folder(app: tauri::AppHandle) -> Result<(), String> {
    use tauri::Manager;
    let app_dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let _ = std::fs::create_dir_all(&app_dir);
    let path_str = app_dir.to_string_lossy().to_string();
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&path_str)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[derive(serde::Deserialize)]
pub struct ExportNoteItem {
    pub title: String,
    pub content: String,
}

pub(crate) mod export_images;

fn write_db_export_note(
    export_dir: &std::path::Path,
    title: &str,
    content: &str,
    index: usize,
) -> std::io::Result<std::path::PathBuf> {
    let mut images = export_images::Attachments::new(export_dir);
    let markdown = note_content_to_markdown_clean(content, title, &mut images)?;
    let path = write_export_note(export_dir, title, &markdown, index)?;
    images.commit();
    Ok(path)
}

fn write_export_note(export_dir: &std::path::Path, title: &str, content: &str, index: usize) -> std::io::Result<std::path::PathBuf> {
    let raw_title = if title.trim().is_empty() {
        format!("Untitled_{}", index + 1)
    } else {
        title.trim().to_string()
    };
    write_download_file(export_dir, &raw_title, "md", content.as_bytes())
}

// The directory and extension are chosen by the native command. Only the
// filename stem may come from note content or an image label.
fn write_download_file(
    export_dir: &std::path::Path,
    title: &str,
    extension: &str,
    content: &[u8],
) -> std::io::Result<std::path::PathBuf> {
    // Leave room for a collision suffix and extension within common 255-byte limits.
    let mut safe_name = String::new();
    let title = title.trim();
    if title.is_empty() || title.starts_with('.') {
        safe_name.push('_');
    }
    for c in title.chars() {
        let c = match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '-',
            c if c.is_control() => '-',
            _ => c,
        };
        if safe_name.len() + c.len_utf8() > 200 {
            break;
        }
        safe_name.push(c);
    }
    use std::io::Write;
    for suffix in 0.. {
        let filename = if suffix == 0 {
            format!("{safe_name}.{extension}")
        } else {
            format!("{safe_name} ({suffix}).{extension}")
        };
        let file_path = export_dir.join(filename);
        match std::fs::OpenOptions::new().write(true).create_new(true).open(&file_path) {
            Ok(mut file) => {
                if let Err(error) = file.write_all(content).and_then(|_| file.sync_all()) {
                    drop(file);
                    let _ = std::fs::remove_file(&file_path);
                    return Err(error);
                }
                return Ok(file_path);
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        }
    }
    unreachable!()
}

#[tauri::command]
pub async fn download_markdown(
    window: tauri::WebviewWindow,
    filename: String,
    content: String,
) -> Result<String, String> {
    use tauri::Manager;
    if window.label() != "main" {
        return Err("Only the note editor can download Markdown.".into());
    }
    let dir = window.path().download_dir().map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let title = filename.strip_suffix(".md").unwrap_or(&filename);
        let file = write_export_note(&dir, title, &content, 0).map_err(|e| e.to_string())?;
        Ok(file.file_name().unwrap().to_string_lossy().into_owned())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn export_notes_to_folder(
    app: tauri::AppHandle,
    notes: Vec<ExportNoteItem>,
) -> Result<String, String> {
    use tauri::Manager;
    let download_dir = app
        .path()
        .download_dir()
        .or_else(|_| app.path().app_data_dir())
        .map_err(|e| e.to_string())?;

    let export_dir = download_dir.join("rayNote_Exports");
    std::fs::create_dir_all(&export_dir).map_err(|e| e.to_string())?;

    for (idx, note) in notes.into_iter().enumerate() {
        write_export_note(&export_dir, &note.title, &note.content, idx).map_err(|e| e.to_string())?;
    }

    #[cfg(target_os = "macos")]
    {
        let path_str = export_dir.to_string_lossy().to_string();
        let _ = std::process::Command::new("open").arg(&path_str).spawn();
    }

    Ok(export_dir.to_string_lossy().to_string())
}

fn export_database_notes(db: &Database, export_dir: &std::path::Path) -> Result<(), String> {
    std::fs::create_dir_all(export_dir).map_err(|e| e.to_string())?;
    let mut first_error = None;
    let mut exported = 0;
    let total = db.for_each_export_note(|idx, title, content| {
        match write_db_export_note(export_dir, title, content, idx) {
            Ok(_) => exported += 1,
            Err(error) => {
                first_error.get_or_insert_with(|| format!("Could not export note {}: {error}", idx + 1));
                // A malformed image in one note must not block other backups.
                // Stop if the destination itself cannot be written.
                if error.kind() != std::io::ErrorKind::InvalidData {
                    return false;
                }
            }
        }
        true
    }).map_err(|e| e.to_string())?;
    if let Some(error) = first_error {
        return Err(format!("{error} Exported {exported} of {total} notes."));
    }
    Ok(())
}

#[tauri::command]
pub async fn export_all_notes_from_db(
    app: tauri::AppHandle,
    db: State<'_, Arc<Database>>,
) -> Result<String, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let download_dir = app
            .path()
            .download_dir()
            .or_else(|_| app.path().app_data_dir())
            .map_err(|e| e.to_string())?;

        let export_dir = download_dir.join("rayNote_Exports");
        export_database_notes(&db, &export_dir)?;

        #[cfg(target_os = "macos")]
        {
            let path_str = export_dir.to_string_lossy().to_string();
            let _ = std::process::Command::new("open").arg(&path_str).spawn();
        }

        Ok(export_dir.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

fn collect_text_only(node: &serde_json::Value, out: &mut String) {
    if let Some(text) = node.get("text").and_then(|t| t.as_str()) {
        out.push_str(text);
    }
    if let Some(content) = node.get("content").and_then(|c| c.as_array()) {
        for child in content {
            collect_text_only(child, out);
        }
    }
}

fn note_content_to_markdown_clean(
    content: &str,
    title: &str,
    images: &mut export_images::Attachments<'_>,
) -> std::io::Result<String> {
    let trimmed = content.trim();
    if trimmed.starts_with('{') {
        if let Some(mut value) = serde_json::from_str::<serde_json::Value>(trimmed)
            .ok()
            .filter(|doc| doc["type"] == "doc" && doc["content"].is_array())
        {
            images.extract(&mut value)?;
            let mut out = String::new();

            // Check if document already begins with a heading that matches the title
            let mut skip_title = title.trim().is_empty();
            if let Some(content_arr) = value.get("content").and_then(|c| c.as_array()) {
                if let Some(first) = content_arr.first() {
                    if first.get("type").and_then(|t| t.as_str()) == Some("heading") {
                        let mut first_heading_text = String::new();
                        collect_text_only(first, &mut first_heading_text);
                        if first_heading_text.trim().eq_ignore_ascii_case(title.trim()) {
                            skip_title = true;
                        }
                    } else if first["type"] == "paragraph" {
                        // A note can take its title from an opening paragraph, cut to 120 characters.
                        let mut line = String::new();
                        for node in first["content"].as_array().into_iter().flatten() {
                            if node["type"] == "hardBreak" { break; }
                            collect_text_only(node, &mut line);
                        }
                        let (line, title) = (line.trim(), title.trim());
                        skip_title |= line == title || (title.chars().count() > 100 && line.starts_with(title));
                    }
                }
            }

            if !skip_title {
                out.push_str(&format!("# {}\n\n", escape_markdown_text(title.trim())));
            }

            json_doc_to_markdown_recursive(&value, &mut out, "");
            let res = out.trim();
            if !res.is_empty() {
                return Ok(res.to_string());
            }
        }
    }

    Ok(if trimmed.starts_with("---") || trimmed.starts_with('#') {
        trimmed.to_string()
    } else if !title.trim().is_empty() {
        format!("# {}\n\n{}", title.trim(), trimmed)
    } else {
        trimmed.to_string()
    })
}

// Only escape what would change the meaning. Keep these rules in step with
// escapeMarkdownText in src/lib/utils.ts.
fn escape_markdown_text(value: &str) -> String {
    escape_markdown(value, false)
}

fn escape_markdown(value: &str, in_link: bool) -> String {
    let chars: Vec<char> = value.chars().collect();
    let blank = |c: Option<&char>| c.is_none_or(|c| c.is_whitespace());
    let mut out = String::with_capacity(value.len());
    // Whether only indentation, or only an ordered list number, precedes this character.
    let (mut line_start, mut number) = (true, false);
    for (i, &c) in chars.iter().enumerate() {
        let next = chars.get(i + 1);
        let previous = i.checked_sub(1).and_then(|p| chars.get(p));
        let rest = &chars[i + 1..];
        let escape = match c {
            '`' | '*' | '~' | '[' | ']' => true,
            '\\' => next.is_none_or(|n| n.is_ascii_punctuation() || *n == '\n'),
            // Underscores inside a word never start emphasis.
            '_' => {
                let before = chars[..i].iter().rev().find(|c| **c != '_');
                let after = rest.iter().find(|c| **c != '_');
                !(before.is_some_and(|c| c.is_alphanumeric()) && after.is_some_and(|c| c.is_alphanumeric()))
            }
            // An address the user left as plain text would become a link.
            ':' => !in_link && rest.starts_with(&['/', '/']),
            '#' => blank(previous) && blank(rest.iter().find(|c| **c != '#')),
            '.' | ')' => number && blank(next),
            '-' | '+' | '=' if line_start => {
                (c != '=' && blank(next))
                    || (c != '+' && rest.iter().take_while(|c| **c != '\n').all(|c| matches!(c, '-' | '=' | ' ' | '\t')))
            }
            _ => false,
        };
        match c {
            '&' if {
                let name = rest.strip_prefix(&['#']).unwrap_or(rest);
                let length = name.iter().take_while(|c| c.is_ascii_alphanumeric()).count();
                length > 0 && name.get(length) == Some(&';')
            } => out.push_str("&amp;"),
            '<' if next.is_some_and(|n| n.is_ascii_alphabetic() || matches!(n, '/' | '!' | '?')) => out.push_str("&lt;"),
            '>' if line_start => out.push_str("&gt;"),
            _ => {
                if escape { out.push('\\'); }
                out.push(c);
            }
        }
        number = c.is_ascii_digit() && (number || line_start);
        line_start = c == '\n' || (line_start && matches!(c, ' ' | '\t'));
    }
    out
}

/// The characters on either side of an inline node. None is the edge of the text.
#[derive(Clone, Copy, Default)]
struct Around { before: Option<char>, after: Option<char> }

// Markdown ignores ** next to punctuation inside a word, as in foo**(bar)**baz,
// and runs of the same delimiter merge. Use the HTML tag in those places.
fn wrap_markdown_mark(text: &str, delimiter: &str, tag: &str, around: Around) -> String {
    let core = text.trim();
    if core.is_empty() { return text.to_string(); }
    let (leading, rest) = text.split_at(text.len() - text.trim_start().len());
    let trailing = &rest[core.len()..];
    let inner = core.trim_matches(['*', '~']);
    // Markdown engines disagree about emoji, so treat them like letters.
    let touches = |c: Option<char>| c.is_some_and(|c| c.is_alphanumeric() || (!c.is_ascii() && !c.is_whitespace()));
    let opens = !leading.is_empty() || !touches(around.before) || inner.starts_with(char::is_alphanumeric);
    let closes = !trailing.is_empty() || !touches(around.after) || inner.ends_with(char::is_alphanumeric);
    if !opens || !closes || (leading.is_empty() && around.before == delimiter.chars().next()) {
        format!("{leading}<{tag}>{core}</{tag}>{trailing}")
    } else {
        format!("{leading}{delimiter}{core}{delimiter}{trailing}")
    }
}

/// Neighboring text decides whether a mark can use its Markdown delimiter.
fn serialize_inline_nodes(parent: &serde_json::Value, hard_break: &str) -> String {
    let nodes = parent["content"].as_array().map(Vec::as_slice).unwrap_or_default();
    let mut out = String::new();
    for (i, node) in nodes.iter().enumerate() {
        if node["type"] == "hardBreak" {
            out.push_str(hard_break);
            continue;
        }
        // An exclamation mark before a link would turn it into an image.
        if out.ends_with('!') && node["marks"].as_array().is_some_and(|m| m.iter().any(|mark| mark["type"] == "link")) {
            out.insert(out.len() - 1, '\\');
        }
        // Engines disagree about two delimiters side by side, so count a marked
        // neighbor as a letter.
        let after = nodes.get(i + 1).filter(|next| next["type"] == "text").and_then(|next| {
            if next["marks"].as_array().is_none_or(Vec::is_empty) { next["text"].as_str()?.chars().next() } else { Some('x') }
        });
        let text = serialize_inline_json(node, Around { before: out.chars().next_back(), after });
        out.push_str(&text);
    }
    out
}

/// Content after an empty line would leave the list item. Mark the line, and
/// separate it from the next block. A checkbox already marks its own line.
fn push_list_paragraph(lines: &mut Vec<String>, children: &[serde_json::Value], index: usize, task: bool, first: &str, rest: &str) {
    let mut text = serialize_inline_nodes(&children[index], "  \n");
    let empty = text.is_empty();
    if empty && (index > 0 || (!task && children.len() > 1)) { text = "<p></p>".into(); }
    if index > 0 { lines.push(String::new()); }
    lines.push(format!("{}{text}", if index == 0 { first } else { rest }));
    if empty && children.get(index + 1).is_some_and(|next| next["type"] != "paragraph") { lines.push(String::new()); }
}

fn serialize_inline_json(node: &serde_json::Value, around: Around) -> String {
    if node["type"] == "image" { return export_images::markdown(node); }
    if node.get("type").and_then(|t| t.as_str()) == Some("hardBreak") { return "  \n".into(); }
    let raw = node.get("text").and_then(|t| t.as_str()).unwrap_or("");
    let marks = node.get("marks").and_then(|m| m.as_array());
    let code = marks.is_some_and(|m| m.iter().any(|mark| mark["type"] == "code"));
    let mut text = if code {
        let length = raw.split(|c| c != '`').map(str::len).max().unwrap_or(0) + 1;
        let fence = "`".repeat(length);
        let pad = if raw.starts_with('`') || raw.ends_with('`') || (raw.starts_with(' ') && raw.ends_with(' ') && !raw.trim().is_empty()) { " " } else { "" };
        format!("{fence}{pad}{raw}{pad}{fence}")
    } else {
        escape_markdown(raw, marks.is_some_and(|m| m.iter().any(|mark| mark["type"] == "link")))
    };
    if let Some(marks) = marks {
        for mark in marks {
            match mark.get("type").and_then(|t| t.as_str()).unwrap_or("") {
                "bold" => text = wrap_markdown_mark(&text, "**", "strong", around),
                "italic" => text = wrap_markdown_mark(&text, "*", "em", around),
                "strike" => text = wrap_markdown_mark(&text, "~~", "s", around),
                "underline" => text = format!("<u>{text}</u>"),
                "highlight" => text = format!("<mark>{text}</mark>"),
                "link" => {
                    let href = mark["attrs"]["href"].as_str().unwrap_or("");
                    let href = href.replace(' ', "%20").replace('(', "%28").replace(')', "%29").replace('<', "%3C").replace('>', "%3E").replace('\\', "%5C");
                    text = format!("[{text}]({href})");
                },
                _ => {},
            }
        }
    }
    text
}

fn escape_html_attribute(value: &str) -> String {
    value.replace('&', "&amp;").replace('"', "&quot;").replace('<', "&lt;").replace('>', "&gt;")
}

// Match the editor exporter: keep block code on a single physical table row.
fn table_code_block(node: &serde_json::Value) -> String {
    use std::fmt::Write;
    let lang: String = node["attrs"]["language"].as_str().unwrap_or_default().chars()
        .filter(|c| c.is_ascii_alphanumeric() || "_+#.-".contains(*c)).collect();
    let mut result = if lang.is_empty() { "<pre><code>".to_owned() }
        else { format!(r#"<pre><code class="language-{lang}">"#) };
    let mut code = String::new();
    collect_text_only(node, &mut code);
    for ch in code.chars() {
        if "&<>|:.@\\`*_~[]\r\n".contains(ch) {
            let _ = write!(result, "&#{};", ch as u32);
        } else {
            result.push(ch);
        }
    }
    result.push_str("</code></pre>");
    result
}

fn json_doc_to_markdown_recursive(node: &serde_json::Value, out: &mut String, indent: &str) {
    if let Some(node_type) = node.get("type").and_then(|t| t.as_str()) {
        match node_type {
            "doc" => {
                if let Some(content) = node.get("content").and_then(|c| c.as_array()) {
                    for child in content {
                        if child["type"] == "paragraph" && child["content"].as_array().is_none_or(Vec::is_empty) {
                            out.push_str("<p></p>\n\n");
                        } else {
                            json_doc_to_markdown_recursive(child, out, indent);
                        }
                    }
                }
            }
            "paragraph" => {
                let p_text = serialize_inline_nodes(node, "  \n");
                out.push_str(indent);
                out.push_str(&p_text);
                out.push_str("\n\n");
            }
            "heading" => {
                let level = node.get("attrs").and_then(|a| a.get("level")).and_then(|l| l.as_u64()).unwrap_or(1);
                let hashes = "#".repeat(level.clamp(1, 6) as usize);
                let h_text = serialize_inline_nodes(node, "<br>");
                out.push_str(&format!("{}{} {}\n\n", indent, hashes, h_text.trim()));
            }
            "bulletList" => {
                if let Some(content) = node.get("content").and_then(|c| c.as_array()) {
                    for item in content {
                        let mut item_lines = Vec::new();
                        if let Some(item_children) = item.get("content").and_then(|c| c.as_array()) {
                            for (idx, child) in item_children.iter().enumerate() {
                                if idx == 0 && child["type"] == "heading" {
                                    let mut heading = String::new();
                                    json_doc_to_markdown_recursive(child, &mut heading, "");
                                    item_lines.push(format!("{}- {}", indent, heading.trim_end()));
                                } else if child["type"] == "paragraph" {
                                    push_list_paragraph(&mut item_lines, item_children, idx, false, &format!("{indent}- "), &format!("{indent}  "));
                                } else {
                                    let mut sub_out = String::new();
                                    let next_indent = format!("{}  ", indent);
                                    json_doc_to_markdown_recursive(child, &mut sub_out, &next_indent);
                                    item_lines.push(sub_out.trim_end().to_string());
                                }
                            }
                        }
                        out.push_str(&item_lines.join("\n"));
                        out.push('\n');
                    }
                }
                out.push('\n');
            }
            "orderedList" => {
                let start = node.get("attrs").and_then(|a| a.get("start")).and_then(|s| s.as_u64()).unwrap_or(1);
                if let Some(content) = node.get("content").and_then(|c| c.as_array()) {
                    for (i, item) in content.iter().enumerate() {
                        let num = start + (i as u64);
                        let prefix = format!("{}. ", num);
                        let indent_prefix = " ".repeat(prefix.len());
                        let mut item_lines = Vec::new();
                        if let Some(item_children) = item.get("content").and_then(|c| c.as_array()) {
                            for (idx, child) in item_children.iter().enumerate() {
                                if idx == 0 && child["type"] == "heading" {
                                    let mut heading = String::new();
                                    json_doc_to_markdown_recursive(child, &mut heading, "");
                                    item_lines.push(format!("{}{}{}", indent, prefix, heading.trim_end()));
                                } else if child["type"] == "paragraph" {
                                    push_list_paragraph(&mut item_lines, item_children, idx, false, &format!("{indent}{prefix}"), &format!("{indent}{indent_prefix}"));
                                } else {
                                    let mut sub_out = String::new();
                                    let next_indent = format!("{}{}", indent, indent_prefix);
                                    json_doc_to_markdown_recursive(child, &mut sub_out, &next_indent);
                                    item_lines.push(sub_out.trim_end().to_string());
                                }
                            }
                        }
                        out.push_str(&item_lines.join("\n"));
                        out.push('\n');
                    }
                }
                out.push('\n');
            }
            "taskList" => {
                if let Some(content) = node.get("content").and_then(|c| c.as_array()) {
                    for item in content {
                        let checked = item.get("attrs").and_then(|a| a.get("checked")).and_then(|b| b.as_bool()).unwrap_or(false);
                        let box_str = if checked { "[x]" } else { "[ ]" };
                        let mut item_lines = Vec::new();
                        if let Some(item_children) = item.get("content").and_then(|c| c.as_array()) {
                            for (idx, child) in item_children.iter().enumerate() {
                                if idx == 0 && child["type"] == "heading" {
                                    let mut heading = String::new();
                                    json_doc_to_markdown_recursive(child, &mut heading, "");
                                    item_lines.push(format!("{}- {} {}", indent, box_str, heading.trim_end()));
                                } else if child["type"] == "paragraph" {
                                    push_list_paragraph(&mut item_lines, item_children, idx, true, &format!("{indent}- {box_str} "), &format!("{indent}  "));
                                } else {
                                    let mut sub_out = String::new();
                                    let next_indent = format!("{}  ", indent);
                                    json_doc_to_markdown_recursive(child, &mut sub_out, &next_indent);
                                    item_lines.push(sub_out.trim_end().to_string());
                                }
                            }
                        }
                        out.push_str(&item_lines.join("\n"));
                        out.push('\n');
                    }
                }
                out.push('\n');
            }
            "codeBlock" => {
                let lang = node.get("attrs").and_then(|a| a.get("language")).and_then(|l| l.as_str()).unwrap_or("");
                let mut code = String::new();
                collect_text_only(node, &mut code);
                let longest_run = code.split(|c| c != '`').map(str::len).max().unwrap_or(0);
                let fence = "`".repeat(longest_run.max(2) + 1);
                out.push_str(&format!("{indent}{fence}{lang}\n"));
                // Inside a list, unindented code would end the list item.
                for line in code.split('\n') {
                    if !line.is_empty() { out.push_str(indent); }
                    out.push_str(line);
                    out.push('\n');
                }
                out.push_str(&format!("{indent}{fence}\n\n"));
            }
            "blockquote" => {
                let mut bq_text = String::new();
                if let Some(content) = node.get("content").and_then(|c| c.as_array()) {
                    for child in content {
                        json_doc_to_markdown_recursive(child, &mut bq_text, "");
                    }
                }
                for line in bq_text.trim().lines() {
                    out.push_str(&format!("{}> {}\n", indent, line));
                }
                out.push('\n');
            }
            "image" => {
                out.push_str(indent);
                out.push_str(&export_images::markdown(node));
                out.push_str("\n\n");
            }
            "iframe" | "youtube" => {
                if let Some(attrs) = node.get("attrs") {
                    if let Some(src) = attrs.get("src").and_then(|value| value.as_str()) {
                        if let Ok(url) = tauri::Url::parse(src) {
                            if matches!(url.scheme(), "http" | "https") {
                                if node_type == "youtube" {
                                    out.push_str(&format!("{}<{}>\n\n", indent, url.as_str().replace('<', "%3C").replace('>', "%3E")));
                                    return;
                                }
                                let width = attrs.get("width").map(|value| value.as_str().map(str::to_owned).unwrap_or_else(|| value.to_string())).unwrap_or_else(|| "100%".into());
                                let height = attrs.get("height").map(|value| value.as_str().map(str::to_owned).unwrap_or_else(|| value.to_string())).unwrap_or_else(|| "315".into());
                                out.push_str(&format!("{}<iframe src=\"{}\" width=\"{}\" height=\"{}\" sandbox=\"allow-scripts allow-presentation\" allowfullscreen></iframe>\n\n",
                                    indent, escape_html_attribute(src), escape_html_attribute(&width), escape_html_attribute(&height)));
                            }
                        }
                    }
                }
            }
            "tableRow" | "tableCell" | "tableHeader" => {
                if let Some(content) = node.get("content").and_then(|content| content.as_array()) {
                    for child in content {
                        json_doc_to_markdown_recursive(child, out, indent);
                    }
                }
            }
            "hardBreak" => out.push_str("  \n"),
            "horizontalRule" => {
                out.push_str(&format!("{}---\n\n", indent));
            }
            "table" => {
                if let Some(rows) = node.get("content").and_then(|c| c.as_array()) {
                    if rows.first().and_then(|row| row["content"].as_array())
                        .is_some_and(|cells| cells.iter().all(|cell| cell["type"] == "tableCell")) {
                        out.push_str(&format!("{indent}<!-- raynote:headerless -->\n\n"));
                    }
                    for (r_idx, row) in rows.iter().enumerate() {
                        let mut cells = Vec::new();
                        if let Some(cell_nodes) = row.get("content").and_then(|c| c.as_array()) {
                            for cell in cell_nodes {
                                let mut cell_text = String::new();
                                for block in cell["content"].as_array().into_iter().flatten() {
                                    if block["type"] == "codeBlock" {
                                        cell_text.push_str(&table_code_block(block));
                                        cell_text.push_str("\n\n");
                                    } else {
                                        json_doc_to_markdown_recursive(block, &mut cell_text, "");
                                    }
                                }
                                cells.push(cell_text.trim().replace('|', "\\|").replace('\n', "<br>"));
                            }
                        }
                        out.push_str(&format!("{}| {} |\n", indent, cells.join(" | ")));
                        if r_idx == 0 {
                            let sep: Vec<String> = cells.iter().map(|_| "---".to_string()).collect();
                            out.push_str(&format!("{}| {} |\n", indent, sep.join(" | ")));
                        }
                    }
                    out.push('\n');
                }
            }
            "text" => {
                out.push_str(&serialize_inline_json(node, Around::default()));
            }
            _ => {
                if let Some(content) = node.get("content").and_then(|c| c.as_array()) {
                    for child in content {
                        json_doc_to_markdown_recursive(child, out, indent);
                    }
                }
            }
        }
    }
}

#[tauri::command]
pub fn set_menu_bar_visible(app: tauri::AppHandle, visible: bool) -> Result<(), String> {
    use tauri::tray::TrayIconBuilder;
    use tauri::menu::{MenuBuilder, MenuItemBuilder};
    use tauri::Manager;

    // Persist preference to app_data_dir/menubar_preference.json
    if let Ok(app_dir) = app.path().app_data_dir() {
        let pref_file = app_dir.join("menubar_preference.json");
        let _ = std::fs::write(pref_file, if visible { "true" } else { "false" });
    }

    if let Some(tray) = app.tray_by_id("main-tray") {
        let _ = tray.set_visible(visible);
        return Ok(());
    }

    if visible {
        let toggle_i = MenuItemBuilder::with_id("toggle", "Toggle Notes")
            .build(&app)
            .map_err(|e| e.to_string())?;
        // Show the shortcut in use. set_toggle_shortcut updates it after a change.
        let shortcut = app.state::<ToggleShortcuts>().0.lock().unwrap_or_else(|e| e.into_inner()).first().cloned();
        let _ = toggle_i.set_accelerator(shortcut);
        *app.state::<ToggleMenuItem>().0.lock().unwrap_or_else(|e| e.into_inner()) = Some(toggle_i.clone());
        // ⇧⌘N toggles the panel. New Note uses the editor's configurable shortcut.
        let new_i = MenuItemBuilder::with_id("new", "New Note")
            .build(&app)
            .map_err(|e| e.to_string())?;
        let settings_i = MenuItemBuilder::with_id("settings", "Settings...")
            .accelerator("CmdOrCtrl+,")
            .build(&app)
            .map_err(|e| e.to_string())?;
        let quit_i = MenuItemBuilder::with_id("quit", "Quit RayNote")
            .accelerator("CmdOrCtrl+Q")
            .build(&app)
            .map_err(|e| e.to_string())?;

        let menu = MenuBuilder::new(&app)
            .item(&toggle_i)
            .item(&new_i)
            .separator()
            .item(&settings_i)
            .separator()
            .item(&quit_i)
            .build()
            .map_err(|e| e.to_string())?;

        let mut builder = TrayIconBuilder::with_id("main-tray")
            .tooltip("RayNote")
            .menu(&menu)
            .show_menu_on_left_click(true);

        if let Ok(icon) = tauri::image::Image::from_bytes(include_bytes!("../icons/tray-template.png")) {
            builder = builder.icon_templated(icon);
        } else if let Some(icon) = app.default_window_icon().cloned() {
            builder = builder.icon_templated(icon);
        }

        let _ = builder
            .on_menu_event(|app, event| {
                let app_handle = app.clone();
                let event_id = event.id().as_ref().to_string();
                let _ = app.run_on_main_thread(move || {
                    match event_id.as_str() {
                        "toggle" => {
                            #[cfg(target_os = "macos")]
                            {
                                use tauri_nspanel::ManagerExt;
                                if let Ok(panel) = app_handle.get_webview_panel("main") {
                                    if panel.is_visible() {
                                        use tauri::Emitter;
                                        let _ = app_handle.emit("panel-will-hide", ());
                                        crate::hide_main_panel(&panel);
                                    } else {
                                        crate::show_and_focus_main_panel(&app_handle);
                                    }
                                }
                            }
                            #[cfg(not(target_os = "macos"))]
                            {
                                crate::show_and_focus_main_panel(&app_handle);
                            }
                        }
                        "new" => {
                            crate::show_and_focus_main_panel(&app_handle);
                            use tauri::Emitter;
                            if let Some(win) = app_handle.get_webview_window("main") {
                                let _ = win.emit("new-note", ());
                            }
                        }
                        "settings" => {
                            let _ = crate::commands::open_settings_window(app_handle.clone(), None);
                        }
                        "quit" => {
                            app_handle.exit(0);
                        }
                        _ => {}
                    }
                });
            })
            .build(&app)
            .map_err(|e| e.to_string())?;
    }

    Ok(())
}

#[tauri::command]
pub async fn get_storage_stats(
    app: tauri::AppHandle,
    db: State<'_, Arc<Database>>,
) -> Result<serde_json::Value, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let count = db.get_note_count().map_err(|e| e.to_string())?;
        let app_dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
        let db_path = if app_dir.join("raynote.db").exists() {
            app_dir.join("raynote.db")
        } else {
            app_dir.join("notefast.db")
        };
        let size_bytes: u64 = [db_path.clone(), std::path::PathBuf::from(format!("{}-wal", db_path.display())), std::path::PathBuf::from(format!("{}-shm", db_path.display()))]
            .iter().filter_map(|path| std::fs::metadata(path).ok()).map(|meta| meta.len()).sum();
        Ok(serde_json::json!({
            "notes_count": count,
            "db_path": db_path.to_string_lossy(),
            "size_bytes": size_bytes,
        }))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn checkpoint_passive(db: tauri::State<'_, std::sync::Arc<Database>>) -> Result<(), String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let guard = match db.writer.try_lock() {
            Ok(g) => g,
            Err(std::sync::TryLockError::Poisoned(p)) => p.into_inner(),
            Err(std::sync::TryLockError::WouldBlock) => return Ok(()),
        };
        let _ = guard.query_row("PRAGMA wal_checkpoint(PASSIVE)", [], |_| Ok(()));
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn write_to_clipboard(text: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        use std::io::Write;
        use std::process::{Command, Stdio};
        let mut child = Command::new("pbcopy")
            .env_remove("LANG")
            .env_remove("LC_ALL")
            .env("LC_CTYPE", "UTF-8")
            .stdin(Stdio::piped())
            .spawn()
            .map_err(|e| format!("Failed to spawn pbcopy: {}", e))?;
        if let Some(mut stdin) = child.stdin.take() {
            stdin
                .write_all(text.as_bytes())
                .map_err(|e| format!("Failed to write to pbcopy stdin: {}", e))?;
            drop(stdin);
        }
        let status = child
            .wait()
            .map_err(|e| format!("Failed to wait for pbcopy: {}", e))?;
        if !status.success() {
            return Err("pbcopy exited with non-zero status".to_string());
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests;
