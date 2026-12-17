//! AppKit tracks the current visible panel rectangle across display changes,
//! resizes and Spaces. No mouse sampling or repeating background dispatch.
use objc2::{define_class, msg_send, rc::Retained, AnyThread, DefinedClass, MainThreadOnly};
use objc2_app_kit::{NSEvent, NSTrackingArea, NSTrackingAreaOptions, NSWindow};
use tauri::Manager;
use tauri_nspanel::objc2_foundation::{MainThreadMarker, NSObject};

define_class!(
    // SAFETY: NSObject allows subclassing. AppKit delivers tracking events on
    // the main thread and both selectors take precisely one NSEvent.
    #[unsafe(super = NSObject)]
    #[thread_kind = MainThreadOnly]
    #[ivars = tauri::AppHandle]
    struct RayNoteHoverOwner;

    impl RayNoteHoverOwner {
        #[unsafe(method(mouseEntered:))]
        fn entered(&self, _event: &NSEvent) {
            super::focus_on_panel_entry(self.ivars());
        }

        #[unsafe(method(mouseExited:))]
        fn exited(&self, _event: &NSEvent) {}
    }
);

thread_local! {
    // The view owns the tracking area. Its owner is a non-retaining reference.
    // The main window is hidden and shown throughout the process lifetime.
    static OWNER: std::cell::OnceCell<Retained<RayNoteHoverOwner>> = const { std::cell::OnceCell::new() };
}

pub(crate) fn install(app: tauri::AppHandle) {
    let Some(main) = MainThreadMarker::new() else {
        return;
    };
    let Some(win) = app.get_webview_window("main") else {
        return;
    };
    let Ok(ptr) = win.ns_window() else { return };
    // SAFETY: Tauri owns the live NSWindow. The retained owner outlives its
    // tracking area, and these calls run during setup on the AppKit thread.
    unsafe {
        let Some(window) = (ptr as *const NSWindow).as_ref() else {
            return;
        };
        let Some(view) = window.contentView() else {
            return;
        };
        let this = RayNoteHoverOwner::alloc(main).set_ivars(app);
        let owner: Retained<RayNoteHoverOwner> = msg_send![super(this), init];
        let options = NSTrackingAreaOptions::MouseEnteredAndExited
            | NSTrackingAreaOptions::ActiveAlways
            | NSTrackingAreaOptions::InVisibleRect
            | NSTrackingAreaOptions::EnabledDuringMouseDrag;
        let area = NSTrackingArea::initWithRect_options_owner_userInfo(
            NSTrackingArea::alloc(),
            view.bounds(),
            options,
            Some(&owner),
            None,
        );
        if OWNER.with(|slot| slot.set(owner).is_ok()) {
            view.addTrackingArea(&area);
        }
    }
}
