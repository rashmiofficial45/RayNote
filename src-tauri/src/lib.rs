pub mod database;
pub mod search;
pub mod commands;
mod window_geometry;
#[cfg(any(target_os = "macos", test))]
mod alignment;
#[cfg(target_os = "macos")]
mod feedback;
mod web_browsers;
mod link_picker;
mod timestamp;
#[cfg(target_os = "macos")]
mod panel_hover;
mod clipboard_menu;
#[cfg(target_os = "macos")]
mod updates;

use database::Database;
use commands::*;
use tauri::Manager;
use std::sync::atomic::{AtomicBool, Ordering};

#[derive(Default)]
struct MainWindowReady(AtomicBool);

#[derive(Default)]
struct SettingsWindowReady {
    ready: AtomicBool,
    updates_requested: AtomicBool,
    #[cfg(target_os = "macos")]
    closed: AtomicBool,
}

#[cfg(target_os = "macos")]
use tauri::Emitter;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

#[cfg(target_os = "macos")]
use tauri_nspanel::{tauri_panel, WebviewWindowExt};

#[cfg(target_os = "macos")]
pub(crate) enum WindowGlass {
    Note,
    Settings,
}

#[cfg(target_os = "macos")]
pub(crate) fn install_window_glass(window: &tauri::WebviewWindow, style: WindowGlass) {
    use objc2::{msg_send, runtime::AnyObject};
    use objc2_app_kit::{
        NSAutoresizingMaskOptions, NSGlassEffectView, NSView, NSVisualEffectBlendingMode, NSVisualEffectMaterial,
        NSVisualEffectState, NSVisualEffectView, NSWindow, NSWindowOrderingMode,
    };
    use tauri_nspanel::objc2_foundation::MainThreadMarker;

    let window = window.clone();
    let _ = window.clone().run_on_main_thread(move || {
        let Some(mtm) = MainThreadMarker::new() else { return };
        let Ok(ptr) = window.ns_window() else { return };
        let Some(window) = (unsafe { ptr.cast::<NSWindow>().as_ref() }) else { return };
        let Some(content) = window.contentView() else { return };

        if matches!(style, WindowGlass::Note) {
            // Apply after NSPanel conversion. A separate WindowServer shadow
            // can retain the previous frame as the transparent panel shrinks.
            window.setHasShadow(false);
            // Clip WebKit and the native material together, including between
            // AppKit resizing the host and WebKit painting the next frame.
            content.setWantsLayer(true);
            unsafe {
                let layer: *mut AnyObject = msg_send![&*content, layer];
                if let Some(layer) = layer.as_ref() {
                    let _: () = msg_send![layer, setCornerRadius: 28.0_f64];
                    let _: () = msg_send![layer, setMasksToBounds: true];
                }
            }
        }

        let resize = NSAutoresizingMaskOptions::ViewWidthSizable
            | NSAutoresizingMaskOptions::ViewHeightSizable;
        // Only the desktop sits behind this lens. Keep WebKit and its controls
        // above the material so the lens never samples the note itself.
        if matches!(style, WindowGlass::Note) && objc2::available!(macos = 26.0) {
            let lens = NSGlassEffectView::initWithFrame(mtm.alloc(), content.bounds());
            // Keep the tint in the same resize transaction as the lens.
            // WebKit can present a previous-sized frame during a fast drag.
            let tint = NSView::initWithFrame(mtm.alloc(), content.bounds());
            tint.setWantsLayer(true);
            tint.setAutoresizingMask(resize);
            lens.setContentView(Some(&tint));
            lens.setCornerRadius(28.0);
            lens.setAutoresizingMask(resize);
            content.addSubview_positioned_relativeTo(&lens, NSWindowOrderingMode::Below, None::<&NSView>);
            return;
        }

        let (material, radius, strength): (_, f64, f64) = match style {
            WindowGlass::Note => (NSVisualEffectMaterial::Sidebar, 28.0, 1.0),
            WindowGlass::Settings => (NSVisualEffectMaterial::WindowBackground, 22.0, 0.70),
        };
        let backdrop = NSVisualEffectView::initWithFrame(mtm.alloc(), content.bounds());
        backdrop.setMaterial(material);
        backdrop.setBlendingMode(NSVisualEffectBlendingMode::BehindWindow);
        backdrop.setState(NSVisualEffectState::Active);
        backdrop.setAlphaValue(strength);
        backdrop.setAutoresizingMask(resize);
        backdrop.setWantsLayer(true);
        unsafe {
            let layer: *mut AnyObject = msg_send![&*backdrop, layer];
            if let Some(layer) = layer.as_ref() {
                let _: () = msg_send![layer, setCornerRadius: radius];
                let _: () = msg_send![layer, setMasksToBounds: true];
            }
        }
        content.addSubview_positioned_relativeTo(&backdrop, NSWindowOrderingMode::Below, None::<&NSView>);
    });
}

#[cfg(target_os = "macos")]
#[tauri::command]
fn set_note_glass_appearance(window: tauri::WebviewWindow, dark: bool, clarity: u8) -> Result<bool, String> {
    use objc2_app_kit::{
        NSAppearance, NSAppearanceCustomization, NSAppearanceNameAqua, NSAppearanceNameDarkAqua,
        NSGlassEffectView, NSVisualEffectView, NSWindow,
    };
    use tauri_nspanel::objc2_foundation::MainThreadMarker;

    if window.label() != "main" {
        return Ok(false);
    }
    let _mtm = MainThreadMarker::new().ok_or("Glass appearance requires the main thread")?;
    let native = window.ns_window().map_err(|e| e.to_string())?;
    // Only override the backdrop so WebKit can still track system theme changes.
    let native = unsafe { native.cast::<NSWindow>().as_ref() }.ok_or("Missing note window")?;
    let content = native.contentView().ok_or("Missing note content view")?;
    let name = unsafe {
        if dark { NSAppearanceNameDarkAqua } else { NSAppearanceNameAqua }
    };
    let appearance = NSAppearance::appearanceNamed(name).ok_or("Missing system appearance")?;
    for view in content.subviews().iter() {
        let glass = objc2::available!(macos = 26.0)
            && view.downcast_ref::<NSGlassEffectView>().is_some();
        if glass || view.downcast_ref::<NSVisualEffectView>().is_some() {
            view.setAppearance(Some(&appearance));
            if glass {
                use objc2_app_kit::NSColor;
                let lens = view.downcast_ref::<NSGlassEffectView>().ok_or("Missing lens")?;
                let tint = lens.contentView().ok_or("Missing tint view")?;
                let (r, g, b, transmission) = if dark {
                    (22.0_f64, 22.0_f64, 26.0_f64, 0.48)
                } else {
                    (251.0, 250.0, 247.0, 0.70)
                };
                let alpha = 1.0 - transmission * f64::from(clarity.min(100)) / 100.0;
                let color = NSColor::colorWithSRGBRed_green_blue_alpha(
                    r / 255.0, g / 255.0, b / 255.0, alpha,
                );
                let layer = tint.layer().ok_or("Missing tint layer")?;
                unsafe {
                    let _: () = objc2::msg_send![&*layer, setBackgroundColor: &*color.CGColor()];
                }
            }
            return Ok(glass);
        }
    }
    Ok(false)
}

#[cfg(target_os = "macos")]
pub(crate) fn stage_window_for_render(window: &tauri::WebviewWindow) {
    use objc2::{msg_send, runtime::AnyObject};

    let window = window.clone();
    let _ = window.clone().run_on_main_thread(move || {
        let Ok(ptr) = window.ns_window() else { return };
        let Some(window) = (unsafe { ptr.cast::<AnyObject>().as_ref() }) else { return };
        // Keep WebKit rendering while the native window is visually hidden.
        // Ordering it in at zero alpha avoids suspending a cold webview.
        unsafe {
            let _: () = msg_send![window, setAlphaValue: 0.0_f64];
            let _: () = msg_send![window, orderFrontRegardless];
        }
    });
}

#[cfg(target_os = "macos")]
unsafe fn focus_panel_content(panel: &objc2::runtime::AnyObject) {
    use objc2::{msg_send, runtime::AnyObject};

    let content: *mut AnyObject = msg_send![panel, contentView];
    if !content.is_null() {
        let subviews: *mut AnyObject = msg_send![content, subviews];
        // The backdrop sits below the webview, so focus the frontmost subview.
        let front: *mut AnyObject = msg_send![subviews, lastObject];
        let target = if front.is_null() { content } else { front };
        let _: bool = msg_send![panel, makeFirstResponder: target];
    }
}

#[cfg(target_os = "macos")]
tauri_panel! {
    panel!(RayNotePanel {
        config: {
            can_become_key_window: true,
            can_become_main_window: true,
            is_floating_panel: true
        }
    })
}

#[cfg(target_os = "macos")]
thread_local! {
    static LAST_GRAB: std::cell::Cell<Option<std::time::Instant>> = const { std::cell::Cell::new(None) };
}

/// Preserve panel focus guards when AppKit reports a genuine pointer entry.
#[cfg(target_os = "macos")]
fn focus_on_panel_entry(app: &tauri::AppHandle) {
    use objc2::msg_send;
    use objc2::runtime::AnyObject;
    use std::time::{Duration, Instant};
    use tauri::Emitter;

    if !app.state::<MainWindowReady>().0.load(Ordering::Acquire) { return; }
    let Some(win) = app.get_webview_window("main") else { return };
    let Ok(ptr) = win.ns_window() else { return };

    unsafe {
        let Some(ns_win) = (ptr as *mut AnyObject).as_ref() else { return };

        let visible: bool = msg_send![ns_win, isVisible];
        let level: isize = msg_send![ns_win, level];

        // "Always on top" is on when the panel sits at a floating level or higher.
        // NOTE: set_always_on_top ends with setFloatingPanel:, which resets the level to 3
        // (NSFloatingWindowLevel), so checking for 1000 here would never pass. Off = level 0.
        if !visible || level < 3 {
            return;
        }

        let is_key: bool = msg_send![ns_win, isKeyWindow];

        // --- Core fix: only grab focus if the mouse cursor is inside the panel's frame ---
        // This means clicking on another app's input field won't be interrupted.
        let mouse_loc: tauri_nspanel::objc2_foundation::NSPoint =
            msg_send![objc2::class!(NSEvent), mouseLocation];
        let frame: tauri_nspanel::objc2_foundation::NSRect = msg_send![ns_win, frame];
        let mouse_inside = mouse_loc.x >= frame.origin.x
            && mouse_loc.x <= frame.origin.x + frame.size.width
            && mouse_loc.y >= frame.origin.y
            && mouse_loc.y <= frame.origin.y + frame.size.height;

        if !mouse_inside || is_key { return; }
        let buttons: usize = msg_send![objc2::class!(NSEvent), pressedMouseButtons];
        if buttons != 0 { return; }
        let window_number: isize = msg_send![ns_win, windowNumber];
        let top_window: isize = msg_send![objc2::class!(NSWindow), windowNumberAtPoint: mouse_loc, belowWindowWithWindowNumber: 0isize];
        if top_window != window_number { return; }
        if let Some(settings) = app.get_webview_window("settings") {
            if settings.is_focused().unwrap_or(false) { return; }
        }

        // Cooldown to avoid spamming focus grabs
        let cooling = LAST_GRAB.with(|c| {
            c.get().is_some_and(|t| t.elapsed() < Duration::from_millis(250))
        });
        if cooling {
            return;
        }
        LAST_GRAB.with(|c| c.set(Some(Instant::now())));

        // Grab focus: makeKeyAndOrderFront: honors the non-activating panel tag
        let _: () = msg_send![ns_win, makeKeyAndOrderFront: std::ptr::null_mut::<AnyObject>()];
        let mut key_now: bool = msg_send![ns_win, isKeyWindow];
        if !key_now {
            // Last resort: activate the app, then try again
            remember_frontmost_app();
            let shared_app: *mut AnyObject = msg_send![objc2::class!(NSApplication), sharedApplication];
            let _: () = msg_send![shared_app, activateIgnoringOtherApps: true];
            let _: () = msg_send![ns_win, makeKeyAndOrderFront: std::ptr::null_mut::<AnyObject>()];
            key_now = msg_send![ns_win, isKeyWindow];
        }

        // Make the web view the first responder so typing reaches the editor
        if key_now {
            focus_panel_content(ns_win);
        }
    }

    let _ = win.emit("app-focused", ());
}

#[cfg(target_os = "macos")]
fn watch_panel_leave(window: tauri::WebviewWindow) {
    use objc2_app_kit::{
        NSEvent, NSEventMask, NSRunningApplication, NSWorkspace, NSWorkspaceApplicationKey,
        NSWorkspaceDidActivateApplicationNotification,
    };
    use tauri_nspanel::objc2_foundation::{NSNotification, NSOperationQueue};

    let pid = std::process::id() as i32;
    let center = NSWorkspace::sharedWorkspace().notificationCenter();
    let app_switch_window = window.clone();
    let callback = block2::RcBlock::new(move |notification: std::ptr::NonNull<NSNotification>| {
        let notification = unsafe { notification.as_ref() };
        let application = notification
            .userInfo()
            .and_then(|info| info.objectForKey(unsafe { NSWorkspaceApplicationKey }))
            .and_then(|app| app.downcast::<NSRunningApplication>().ok());
        if application.is_some_and(|app| app.processIdentifier() != pid) {
            let _ = app_switch_window.emit("panel-left", ());
        }
    });
    // The workspace retains this process-wide subscription until RayNote exits.
    unsafe {
        let _observer = center.addObserverForName_object_queue_usingBlock(
            Some(NSWorkspaceDidActivateApplicationNotification),
            None,
            Some(&NSOperationQueue::mainQueue()),
            &callback,
        );
    }

    // A click in the already-active app can leave a nonactivating panel without
    // an activation notification. Global monitors see only events sent to other apps.
    let outside_click = block2::RcBlock::new(move |_: std::ptr::NonNull<NSEvent>| {
        if window.is_visible().unwrap_or(false) {
            let _ = window.emit("panel-left", ());
        }
    });
    let _monitor = NSEvent::addGlobalMonitorForEventsMatchingMask_handler(
        NSEventMask::LeftMouseDown | NSEventMask::RightMouseDown | NSEventMask::OtherMouseDown,
        &outside_click,
    );
}

#[cfg(target_os = "macos")]
static PREVIOUS_APP_PID: std::sync::atomic::AtomicI32 = std::sync::atomic::AtomicI32::new(0);

// Call on the main thread before activating RayNote. Keep the previous value
// when RayNote is already frontmost, such as when reopening an existing panel.
#[cfg(target_os = "macos")]
fn remember_frontmost_app() {
    use objc2::{class, msg_send};
    use objc2::runtime::AnyObject;
    use std::sync::atomic::Ordering;
    unsafe {
        let workspace: *mut AnyObject = msg_send![class!(NSWorkspace), sharedWorkspace];
        let app: *mut AnyObject = msg_send![workspace, frontmostApplication];
        if !app.is_null() {
            let pid: i32 = msg_send![app, processIdentifier];
            if pid > 0 && pid != std::process::id() as i32 {
                PREVIOUS_APP_PID.store(pid, Ordering::SeqCst);
            }
        }
    }
}

#[cfg(target_os = "macos")]
fn restore_previous_app() {
    use objc2::{class, msg_send};
    use objc2::runtime::AnyObject;
    use std::sync::atomic::Ordering;
    let pid = PREVIOUS_APP_PID.swap(0, Ordering::SeqCst);
    unsafe {
        let workspace: *mut AnyObject = msg_send![class!(NSWorkspace), sharedWorkspace];
        let frontmost: *mut AnyObject = msg_send![workspace, frontmostApplication];
        let frontmost_pid: i32 = msg_send![frontmost, processIdentifier];
        if frontmost_pid != std::process::id() as i32 {
            // Leave the current foreground app in place after resigning key status.
            return;
        }

        let shared_app: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
        let previous: *mut AnyObject = if pid > 0 {
            msg_send![class!(NSRunningApplication), runningApplicationWithProcessIdentifier: pid]
        } else {
            std::ptr::null_mut()
        };
        if !previous.is_null() {
            let can_yield: bool =
                msg_send![shared_app, respondsToSelector: objc2::sel!(yieldActivationToApplication:)];
            let activated: bool = if can_yield {
                let current: *mut AnyObject = msg_send![class!(NSRunningApplication), currentApplication];
                let _: () = msg_send![shared_app, yieldActivationToApplication: previous];
                msg_send![previous, activateFromApplication: current, options: 0usize]
            } else {
                msg_send![previous, activateWithOptions: 1usize << 1]
            };
            if activated {
                return;
            }
        }
        let _: () = msg_send![shared_app, deactivate];
    }
}

// Use the panel created at startup. AppKit gives a nonactivating panel
// keyboard focus independently of which application is frontmost.
#[cfg(target_os = "macos")]
pub(crate) fn hide_main_panel<R: tauri::Runtime>(panel: &tauri_nspanel::PanelHandle<R>) {
    use objc2::msg_send;

    let is_key: bool = unsafe { msg_send![panel.as_panel(), isKeyWindow] };
    if is_key {
        panel.resign_key_window();
    }
    panel.hide();
    restore_previous_app();
}

/// The usable area of every connected display. Call on the main thread.
#[cfg(target_os = "macos")]
fn visible_screen_frames() -> Vec<window_geometry::Frame> {
    use objc2::{msg_send, runtime::AnyObject};
    // SAFETY: AppKit returns an array of live NSScreen objects, used only here.
    unsafe {
        let screens: *mut AnyObject = msg_send![objc2::class!(NSScreen), screens];
        let count: usize = msg_send![screens, count];
        (0..count).map(|index| {
            let screen: *mut AnyObject = msg_send![screens, objectAtIndex: index];
            let rect: tauri_nspanel::objc2_foundation::NSRect = msg_send![screen, visibleFrame];
            (rect.origin.x, rect.origin.y, rect.size.width, rect.size.height)
        }).collect()
    }
}

/// Keeps a window frame within reach if its display has gone away.
#[cfg(target_os = "macos")]
pub(crate) fn recovered_frame(frame: tauri_nspanel::objc2_foundation::NSRect) -> Option<tauri_nspanel::objc2_foundation::NSRect> {
    use tauri_nspanel::objc2_foundation::{NSPoint, NSRect, NSSize};
    window_geometry::recover_frame(
        (frame.origin.x, frame.origin.y, frame.size.width, frame.size.height), &visible_screen_frames(),
    ).map(|(x, y, width, height)| NSRect::new(NSPoint::new(x, y), NSSize::new(width, height)))
}

#[cfg(target_os = "macos")]
fn setup_macos_panel(app: &tauri::App) {
    remember_frontmost_app();
    use objc2::msg_send;
    use objc2::runtime::AnyObject;
    let window = app.get_webview_window("main").unwrap();
    window.to_panel::<RayNotePanel>().expect("failed to convert window to panel");

    // Configure low-level Cocoa properties on the NSPanel
    let ns_window_ptr = window.ns_window().unwrap() as *mut AnyObject;

    unsafe {
        if let Some(ns_panel) = ns_window_ptr.as_ref() {
            // Resolve saved geometry before making a single native resize.
            let original_frame: tauri_nspanel::objc2_foundation::NSRect = msg_send![ns_panel, frame];
            let mut frame = original_frame;
            // Restore the persisted frame, or size only for legacy records.
            if let Ok(app_dir) = app.path().app_data_dir() {
                for filename in ["window_state.json", "window_size.json"] {
                    let Ok(content) = std::fs::read_to_string(app_dir.join(filename)) else { continue };
                    let Ok(saved) = serde_json::from_str::<serde_json::Value>(&content) else { continue };
                    let (Some(w), Some(h)) = (saved["width"].as_f64(), saved["height"].as_f64()) else { continue };
                    if w < 320.0 || h < 400.0 { continue; }
                    if let (Some(x), Some(y)) = (saved["x"].as_f64(), saved["y"].as_f64()) {
                        frame.origin.x = x;
                        frame.origin.y = y;
                    } else {
                        frame.origin.y += frame.size.height - h;
                    }
                    frame.size.width = w;
                    frame.size.height = h;
                    break;
                }
            }

            // Cocoa screen coordinates and saved frames share a bottom-left origin.
            // Keep valid placements, including displays left of the primary screen.
            let visible_frames = visible_screen_frames();
            let (x, y, w, h) = window_geometry::reachable_frame(
                (frame.origin.x, frame.origin.y, frame.size.width, frame.size.height), &visible_frames);
            frame.origin.x = x; frame.origin.y = y; frame.size.width = w; frame.size.height = h;
            if frame != original_frame {
                let _: () = msg_send![ns_panel, setFrame: frame, display: false];
            }

            // Level 1000 = kCGScreenSaverWindowLevel / NSScreenSaverWindowLevel
            // Guarantees RayNote stays strictly ABOVE native fullscreen apps, auxiliary overlays, and spaces
            let level: isize = 1000;
            let _: () = msg_send![ns_panel, setLevel: level];

            // NSWindowCollectionBehavior:
            // 1 << 0 = CanJoinAllSpaces (persists across all desktops and fullscreen spaces)
            // 1 << 6 = IgnoresCycle (excludes from Cmd+Tab cycle)
            // 1 << 8 = FullScreenAuxiliary (officially permitted by Window Server inside fullscreen spaces)
            let behavior: usize = (1 << 0) | (1 << 6) | (1 << 8);
            let _: () = msg_send![ns_panel, setCollectionBehavior: behavior];

            // NSWindowStyleMaskResizable (1 << 3 = 8) & NSWindowStyleMaskNonactivatingPanel (1 << 7 = 128)
            // Crucial: ensures native Cocoa window border resize handles work and WindowServer allows panel in fullscreen spaces
            let current_mask: usize = msg_send![ns_panel, styleMask];
            let resizable_panel_mask: usize = current_mask | (1 << 3) | (1 << 7);
            let _: () = msg_send![ns_panel, setStyleMask: resizable_panel_mask];

            // Sync the WindowServer tag with the nonactivating mask.
            // NSPanel only does this at creation; setStyleMask later does NOT.
            let sel = objc2::sel!(_setPreventsActivation:);
            let responds: bool = msg_send![ns_panel, respondsToSelector: sel];
            if responds {
                let _: () = msg_send![ns_panel, _setPreventsActivation: true];
            }
            eprintln!("[RayNote focus] preventsActivation call available: {}", responds);

            // Crucial for keyboard & click focus: make panel become key on ANY interaction, not only when clicking text
            let _: () = msg_send![ns_panel, setBecomesKeyOnlyIfNeeded: false];

            // Do not hide when user interacts with fullscreen apps or deactivates RayNote
            let _: () = msg_send![ns_panel, setHidesOnDeactivate: false];

            // Allow transparent backing so the rounded corners clip smoothly
            let _: () = msg_send![ns_panel, setOpaque: false];
        }
    }

    #[cfg(debug_assertions)]
    unsafe {
        if let Some(ns_panel) = ns_window_ptr.as_ref() {
            let current_behavior: usize = msg_send![ns_panel, collectionBehavior];
            let current_level: isize = msg_send![ns_panel, level];
            let current_mask: usize = msg_send![ns_panel, styleMask];
            let is_visible: bool = msg_send![ns_panel, isVisible];
            let is_panel: bool = msg_send![ns_panel, isKindOfClass: objc2::class!(NSPanel)];
            let frame: NSRect = msg_send![ns_panel, frame];
            eprintln!("=== NoteFast Diagnostics: is_panel={}, level={}, behavior={:#x}, styleMask={:#x}, is_visible={}, frame=({:.1}, {:.1}) {:.1}x{:.1} ===", is_panel, current_level, current_behavior, current_mask, is_visible, frame.origin.x, frame.origin.y, frame.size.width, frame.size.height);
        }
    }

    clipboard_menu::install_dictation_item();
}

fn show_and_focus_main_panel_inner<R: tauri::Runtime>(manager: &impl Manager<R>) {
    if !manager.state::<MainWindowReady>().0.load(Ordering::Acquire) {
        return;
    }

    #[cfg(target_os = "macos")]
    {
        use objc2::msg_send;
        use objc2::runtime::AnyObject;

        remember_frontmost_app();

        if let Some(win) = manager.get_webview_window("main") {
            if let Ok(ptr) = win.ns_window() {
                unsafe {
                    if let Some(ns_panel) = (ptr as *mut AnyObject).as_ref() {
                        let behavior: usize = (1 << 0) | (1 << 6) | (1 << 8);
                        let _: () = msg_send![ns_panel, setCollectionBehavior: behavior];
                        let is_always_on_top = manager
                            .try_state::<commands::AlwaysOnTopState>()
                            .map(|s| s.0.load(std::sync::atomic::Ordering::SeqCst))
                            .unwrap_or(true);
                        let level: isize = if is_always_on_top { 1000 } else { 0 };
                        let _: () = msg_send![ns_panel, setLevel: level];
                        let _: () = msg_send![ns_panel, setFloatingPanel: is_always_on_top];
                        let _: () = msg_send![ns_panel, setAlphaValue: 1.0_f64];
                        // A display can be unplugged while the note is hidden.
                        let frame: tauri_nspanel::objc2_foundation::NSRect = msg_send![ns_panel, frame];
                        if let Some(frame) = recovered_frame(frame) {
                            let _: () = msg_send![ns_panel, setFrame: frame, display: false];
                        }
                        let _: () = msg_send![ns_panel, orderFrontRegardless];
                        let _: () = msg_send![ns_panel, makeKeyAndOrderFront: std::ptr::null_mut::<AnyObject>()];
                        focus_panel_content(ns_panel);
                    }
                }
            }
            // A key nonactivating panel can receive typing while the other app
            // stays active. Only force app activation if taking key focus failed.
            if !win.is_focused().unwrap_or(false) {
                let _ = win.set_focus();
            }
            use tauri::Emitter;
            let _ = win.emit("app-focused", ());
        }
    }

    #[cfg(not(target_os = "macos"))]
    {
        if let Some(window) = manager.get_webview_window("main") {
            let _ = window.show();
            let _ = window.set_focus();
            use tauri::Emitter;
            let _ = window.emit("app-focused", ());
        }
    }
}

#[tauri::command]
fn reveal_ready_window(window: tauri::WebviewWindow) {
    match window.label() {
        "main" => {
            if !window.state::<MainWindowReady>().0.swap(true, Ordering::AcqRel) {
                show_and_focus_main_panel(window.app_handle());
            }
        }
        "settings" => {
            let settings = window.state::<SettingsWindowReady>();
            #[cfg(target_os = "macos")]
            if settings.closed.load(Ordering::Acquire) {
                return;
            }
            if !settings.ready.swap(true, Ordering::AcqRel) {
                commands::show_requested_software_updates(&window);
                commands::show_settings_window(&window);
            }
        }
        _ => {}
    }
}

pub fn show_and_focus_main_panel<R: tauri::Runtime>(manager: &impl Manager<R>) {
    let app_handle = manager.app_handle().clone();
    let app_clone = app_handle.clone();
    let _ = app_handle.run_on_main_thread(move || {
        show_and_focus_main_panel_inner(&app_clone);
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut builder = tauri::Builder::default()
        .manage(link_picker::LinkPickerCache::default())
        .manage(MainWindowReady::default())
        .manage(SettingsWindowReady::default())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            for arg in args { commands::route_note_link(app, &arg); }
            show_and_focus_main_panel(app);
        }));

    #[cfg(target_os = "macos")]
    {
        builder = builder
            .plugin(tauri_nspanel::init())
            .plugin(tauri_plugin_updater::Builder::new().build());
    }

    let app = builder
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {
                    if event.state() == ShortcutState::Pressed {
                        let app_handle = app.clone();
                        let _ = app.run_on_main_thread(move || {
                            use tauri::Emitter;

                            #[cfg(target_os = "macos")]
                            {
                                use tauri_nspanel::ManagerExt;

                                if let Ok(panel) = app_handle.get_webview_panel("main") {
                                    if panel.is_visible() {
                                        let _ = app_handle.emit("panel-will-hide", ());
                                        hide_main_panel(&panel);
                                    } else {
                                        show_and_focus_main_panel_inner(&app_handle);
                                    }
                                }
                            }

                            #[cfg(not(target_os = "macos"))]
                            {
                                if let Some(window) = app_handle.get_webview_window("main") {
                                    if let Ok(is_visible) = window.is_visible() {
                                        if is_visible {
                                            let _ = window.emit("panel-will-hide", ());
                                            let _ = window.hide();
                                        } else {
                                            show_and_focus_main_panel_inner(&app_handle);
                                        }
                                    }
                                }
                            }
                        });
                    }
                })
                .build(),
        )
        .setup(|app| {
            #[cfg(target_os = "macos")]
            app.manage(updates::Updates::new(app.config().plugins.0.get("updater")));

            // Initialize database
            let app_dir = app.path().app_data_dir().expect("Failed to get app data dir");
            let db = Database::new(app_dir.clone()).inspect_err(|error| {
                eprintln!("RayNote database startup failed: {error}");
                #[cfg(target_os = "macos")]
                if let Some(main) = tauri_nspanel::objc2_foundation::MainThreadMarker::new() {
                    use tauri_nspanel::objc2_foundation::NSString;
                    let alert = objc2_app_kit::NSAlert::new(main);
                    alert.setMessageText(&NSString::from_str("RayNote couldn’t safely open your notes"));
                    alert.setInformativeText(&NSString::from_str(&format!(
                        "Check available space and folder permissions, and use the latest version of RayNote. Keep the entire folder below, including any Upgrade Backups, before attempting recovery.\n\n{}",
                        app_dir.display()
                    )));
                    alert.runModal();
                }
            })?;
            #[cfg(target_os = "macos")]
            if let Some(main) = tauri_nspanel::objc2_foundation::MainThreadMarker::new() {
                use tauri_nspanel::objc2_foundation::NSString;
                if db.damaged_drafts > 0 {
                    let alert = objc2_app_kit::NSAlert::new(main);
                    alert.setMessageText(&NSString::from_str("Some unsaved edits couldn’t be restored"));
                    alert.setInformativeText(&NSString::from_str(&format!(
                        "Your saved notes are available. RayNote kept the unreadable drafts as .damaged files in this folder. Keep them for recovery.\n\n{}",
                        app_dir.join("Recovery Drafts").display()
                    )));
                    alert.runModal();
                }
                let recovery = database::recovery::offer_legacy_recovery(&db, &app_dir, |count| {
                    let alert = objc2_app_kit::NSAlert::new(main);
                    alert.setMessageText(&NSString::from_str("Recover your older notes?"));
                    let notes = if count == 1 { "1 note".to_owned() } else { format!("{count} notes") };
                    alert.setInformativeText(&NSString::from_str(&format!(
                        "Your RayNote library is empty. An older NoteFast library on this Mac contains {notes}. RayNote can copy these notes into your library. The original files will stay in place."
                    )));
                    alert.addButtonWithTitle(&NSString::from_str("Keep Library Empty"));
                    alert.addButtonWithTitle(&NSString::from_str("Recover Notes"));
                    alert.runModal() == objc2_app_kit::NSAlertSecondButtonReturn
                });
                if let Err(error) = recovery {
                    eprintln!("Legacy recovery failed: {error}");
                    let alert = objc2_app_kit::NSAlert::new(main);
                    alert.setMessageText(&NSString::from_str("RayNote couldn’t finish checking your older notes"));
                    alert.setInformativeText(&NSString::from_str(
                        "Your original files are still in place. Check free space and folder permissions, then reopen RayNote to try again."
                    ));
                    alert.runModal();
                }
            }
            app.manage(std::sync::Arc::new(db));

            #[cfg(not(target_os = "macos"))]
            {
                // Restore window size if previously saved
                let state_file = app_dir.join("window_state.json");
                let size_file = app_dir.join("window_size.json");
                let content_opt = std::fs::read_to_string(&state_file)
                    .or_else(|_| std::fs::read_to_string(&size_file));

                if let Ok(content) = content_opt {
                    if let Ok(saved) = serde_json::from_str::<serde_json::Value>(&content) {
                        if let (Some(w), Some(h)) = (saved["width"].as_f64(), saved["height"].as_f64()) {
                            if w >= 320.0 && h >= 400.0 {
                                if let Some(win) = app.get_webview_window("main") {
                                    let _ = win.set_size(tauri::Size::Logical(tauri::LogicalSize {
                                        width: w,
                                        height: h,
                                    }));
                                }
                            }
                        }
                    }
                }
            }

            // macOS saves the final drag frame. App.tsx debounces other native resizes.
            if let Some(win) = app.get_webview_window("main") {
                let win_clone = win.clone();
                #[cfg(not(target_os = "macos"))]
                let app_dir_clone = app_dir.clone();
                win.on_window_event(move |event| {
                    #[cfg(target_os = "macos")]
                    if commands::is_panel_fullscreen() {
                        if !matches!(event, tauri::WindowEvent::Resized(_))
                            || !commands::exit_panel_fullscreen_after_resize(&win_clone)
                        {
                            return;
                        }
                        let _ = win_clone.emit("note-fullscreen-exited-by-resize", ());
                    }
                    #[cfg(not(target_os = "macos"))]
                    if win_clone.is_fullscreen().unwrap_or(false) {
                        return;
                    }
                    #[cfg(not(target_os = "macos"))]
                    if let tauri::WindowEvent::Resized(physical_size) = event {
                        if physical_size.width > 0 && physical_size.height > 0 {
                            let scale = win_clone.scale_factor().unwrap_or(1.0);
                            let logical_w = (physical_size.width as f64) / scale;
                            let logical_h = (physical_size.height as f64) / scale;
                            if logical_w >= 320.0 && logical_h >= 400.0 {
                                let state_file = app_dir_clone.join("window_state.json");
                                if let Ok(state_str) = std::fs::read_to_string(&state_file) {
                                    if let Ok(mut state_json) = serde_json::from_str::<serde_json::Value>(&state_str) {
                                        state_json["width"] = serde_json::json!(logical_w);
                                        state_json["height"] = serde_json::json!(logical_h);
                                        let _ = std::fs::write(&state_file, state_json.to_string());
                                    }
                                }
                                let size_file = app_dir_clone.join("window_size.json");
                                let json = serde_json::json!({
                                    "width": logical_w,
                                    "height": logical_h
                                });
                                let _ = std::fs::write(size_file, json.to_string());
                            }
                        }
                    }
                });
            }

            // Register global shortcuts to toggle RayNote window (both Phase 4 ⌘⇧Space and ⌘⇧N)
            let defaults = vec!["Shift+CommandOrControl+Space".to_string(), "CommandOrControl+Shift+N".to_string()];
            for shortcut in &defaults { let _ = app.global_shortcut().register(shortcut.as_str()); }
            app.manage(commands::ToggleShortcuts(std::sync::Mutex::new(defaults)));
            app.manage(commands::ToggleMenuItem::default());
            app.manage(commands::AlwaysOnTopState(std::sync::atomic::AtomicBool::new(true)));
            for arg in std::env::args() { commands::route_note_link(app.handle(), &arg); }

            // Set macOS-specific window behavior and subclass to NSPanel
            #[cfg(target_os = "macos")]
            {
                app.set_activation_policy(tauri::ActivationPolicy::Accessory);
                setup_macos_panel(app);
                if let Some(window) = app.get_webview_window("main") {
                    install_window_glass(&window, WindowGlass::Note);
                    stage_window_for_render(&window);
                    watch_panel_leave(window);
                }
                panel_hover::install(app.handle().clone());
                feedback::install(app.handle().clone());
            }

            // Initialize Menu Bar status item if preference is enabled (default true)
            let mut show_menu_bar = true;
            if let Ok(app_dir) = app.path().app_data_dir() {
                let pref_file = app_dir.join("menubar_preference.json");
                if let Ok(content) = std::fs::read_to_string(&pref_file) {
                    if content.trim() == "false" {
                        show_menu_bar = false;
                    }
                }
            }
            if show_menu_bar {
                let _ = set_menu_bar_visible(app.handle().clone(), true);
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            #[cfg(target_os = "macos")]
            set_note_glass_appearance,
            #[cfg(target_os = "macos")]
            updates::get_app_update_state,
            #[cfg(target_os = "macos")]
            updates::check_for_app_update,
            #[cfg(target_os = "macos")]
            updates::install_app_update,
            link_picker::get_note_link_page,
            get_all_notes,
            get_app_architecture,
            web_browsers::list_web_browsers,
            web_browsers::open_web_link_in_browser,
            clipboard_menu::set_clipboard_menu_shortcuts,
            set_toggle_shortcut,
            take_pending_note_link,
            get_recent_notes,
            search_documents,
            get_note,
            create_note,
            create_note_with_content,
            update_note,
            discard_recovery_draft,
            move_library_to_trash,
            delete_note,
            list_trashed_notes,
            restore_trashed_note,
            purge_trashed_note,
            restore_all_trashed_notes,
            purge_trashed_notes,
            toggle_pin,
            get_adjacent_note,
            start_native_drag,
            perform_haptic,
            get_drag_diagnostics,
            get_native_window_frame,
            set_native_window_frame,
            toggle_note_fullscreen,
            hide_window,
            save_window_size,
            quit_app,
            open_settings_window,
            reveal_ready_window,
            close_settings_window,
            open_app_data_folder,
            get_storage_stats,
            set_always_on_top,
            set_menu_bar_visible,
            export_notes_to_folder,
            download_markdown,
            export_all_notes_from_db,
            commands::export_images::download_image,
            flush_done,
            checkpoint_passive,
            write_to_clipboard,
        ])
        .build(tauri::generate_context!())
        .expect("error while building RayNote");

    app.run(|app_handle, event| {
        match event {
            #[cfg(any(target_os = "macos", target_os = "ios"))]
            tauri::RunEvent::Opened { urls } => {
                for url in urls { commands::route_note_link(app_handle, url.as_str()); }
                show_and_focus_main_panel(app_handle);
            }
            tauri::RunEvent::Reopen { .. } => {
                show_and_focus_main_panel(app_handle);
            }
            tauri::RunEvent::ExitRequested { api, code, .. } => {
                static EXITING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
                static EXIT_APPROVED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
                if EXIT_APPROVED.load(std::sync::atomic::Ordering::SeqCst) { return; }
                api.prevent_exit();
                #[cfg(target_os = "macos")]
                if code == Some(updates::UPDATE_EXIT_CODE) && !updates::is_ready(app_handle) { return; }
                if EXITING.swap(true, std::sync::atomic::Ordering::SeqCst) { return; }
                let attempt = commands::begin_exit_flush();

                use tauri::Emitter;
                let _ = app_handle.emit_to("main", "app-will-exit", attempt);

                let handle_clone = app_handle.clone();
                tauri::async_runtime::spawn(async move {
                    let flushed = tauri::async_runtime::spawn_blocking(move || {
                        commands::wait_for_flush_done(attempt, std::time::Duration::from_secs(15))
                    }).await.unwrap_or(false);
                    if !flushed {
                        // Serialize cancellation with queued native exit requests.
                        let app = handle_clone.clone();
                        let _ = handle_clone.run_on_main_thread(move || {
                            #[cfg(target_os = "macos")]
                            let canceled_update = updates::cancel_install_if_ready(&app);
                            #[cfg(not(target_os = "macos"))]
                            let canceled_update = false;
                            EXITING.store(false, std::sync::atomic::Ordering::SeqCst);
                            let _ = app.emit("app-exit-canceled", canceled_update);
                            show_and_focus_main_panel(&app);
                        });
                        return;
                    }

                    if let Some(db) = handle_clone.try_state::<std::sync::Arc<Database>>() {
                        let conn = db.writer.lock().unwrap_or_else(|e| e.into_inner());
                        let _ = conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()));
                    }

                    #[cfg(target_os = "macos")]
                    if updates::is_ready(&handle_clone) {
                        let installer = handle_clone.clone();
                        let installed = tauri::async_runtime::spawn_blocking(move || {
                            updates::install_ready(&installer)
                        }).await.unwrap_or(false);
                        if !installed {
                            EXITING.store(false, std::sync::atomic::Ordering::SeqCst);
                            let _ = handle_clone.emit("app-exit-canceled", true);
                            show_and_focus_main_panel(&handle_clone);
                            return;
                        }
                        EXIT_APPROVED.store(true, std::sync::atomic::Ordering::SeqCst);
                        handle_clone.request_restart();
                        return;
                    }
                    #[cfg(target_os = "macos")]
                    {
                        let installer = handle_clone.clone();
                        let _ = tauri::async_runtime::spawn_blocking(move || {
                            updates::install_on_quit(&installer)
                        }).await;
                    }
                    EXIT_APPROVED.store(true, std::sync::atomic::Ordering::SeqCst);
                    handle_clone.exit(0);
                });
            }
            _ => {}
        }
    });
}
