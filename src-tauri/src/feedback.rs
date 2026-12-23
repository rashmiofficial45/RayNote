//! AppKit haptics and transient alignment guides. All UI state is main-thread only.
use std::cell::{Cell, RefCell};
use std::path::PathBuf;
use std::ptr::NonNull;
use std::time::{Duration, Instant};

use crate::alignment::{Alignment, Guide};
use crate::commands::FeedbackKind;
use crate::window_geometry::Frame;
use block2::RcBlock;
use objc2::{define_class, msg_send, rc::Retained, DefinedClass, MainThreadOnly, Message};
use objc2_app_kit::{
    NSBackingStoreType, NSBezierPath, NSColor, NSEvent, NSHapticFeedbackManager,
    NSHapticFeedbackPattern, NSHapticFeedbackPerformanceTime, NSHapticFeedbackPerformer, NSPanel,
    NSView, NSWindow, NSWindowAnimationBehavior, NSWindowCollectionBehavior, NSWindowOrderingMode,
    NSWindowStyleMask, NSWindowWillMoveNotification, NSWindowWillStartLiveResizeNotification,
};
use tauri::Manager;
use tauri_nspanel::objc2_foundation::{
    MainThreadMarker, NSNotification, NSNotificationCenter, NSOperationQueue, NSPoint, NSRect,
    NSRunLoop, NSRunLoopCommonModes, NSSize, NSTimer,
};

thread_local! {
    static SESSION: RefCell<Option<Gesture>> = const { RefCell::new(None) };
    static LAST_PULSE: Cell<Option<Instant>> = const { Cell::new(None) };
}

pub(crate) fn pulse(kind: FeedbackKind) {
    if MainThreadMarker::new().is_none() {
        return;
    }
    let now = Instant::now();
    let allowed = LAST_PULSE.with(|last| {
        if last
            .get()
            .is_some_and(|time| now.duration_since(time) < Duration::from_millis(65))
        {
            return false;
        }
        last.set(Some(now));
        true
    });
    if !allowed {
        return;
    }
    let pattern = match kind {
        FeedbackKind::Alignment => NSHapticFeedbackPattern::Alignment,
        FeedbackKind::LevelChange => NSHapticFeedbackPattern::LevelChange,
    };
    NSHapticFeedbackManager::defaultPerformer()
        .performFeedbackPattern_performanceTime(pattern, NSHapticFeedbackPerformanceTime::Now);
}

define_class!(
    // SAFETY: AppKit owns the view hierarchy, calls drawRect: on the main
    // thread and provides a drawing context for the duration of the method.
    #[unsafe(super = NSView)]
    #[thread_kind = MainThreadOnly]
    #[ivars = Cell<bool>]
    struct RayNoteGuideView;

    impl RayNoteGuideView {
        #[unsafe(method(drawRect:))]
        fn draw(&self, _dirty: NSRect) {
            let size = self.bounds().size;
            let path = NSBezierPath::bezierPath();
            if size.width < size.height {
                path.moveToPoint(NSPoint::new(1.5, 0.));
                path.lineToPoint(NSPoint::new(1.5, size.height));
            } else {
                path.moveToPoint(NSPoint::new(0., 1.5));
                path.lineToPoint(NSPoint::new(size.width, 1.5));
            }
            let dash = [7.0, 4.0];
            // SAFETY: two contiguous CGFloat entries, copied by NSBezierPath.
            unsafe { path.setLineDash_count_phase(dash.as_ptr(), 2, 0.) };
            NSColor::colorWithWhite_alpha(0., 0.20).setStroke();
            path.setLineWidth(2.);
            path.stroke();
            let opacity = if self.ivars().get() { 1.0 } else { 0.68 };
            NSColor::colorWithWhite_alpha(1., opacity).setStroke();
            path.setLineWidth(1.);
            path.stroke();
        }
    }
);

// Two thin panels, never a screen-sized surface. They cannot receive input,
// become key, join the window cycle or outlive their drag.
struct Line {
    panel: Retained<NSPanel>,
    view: Retained<RayNoteGuideView>,
}

impl Line {
    fn new(window: &NSWindow, rect: NSRect) -> Self {
        let main = window.mtm();
        let panel = NSPanel::initWithContentRect_styleMask_backing_defer(
            NSPanel::alloc(main),
            rect,
            NSWindowStyleMask::Borderless | NSWindowStyleMask::NonactivatingPanel,
            NSBackingStoreType::Buffered,
            false,
        );
        // SAFETY: the Retained handle owns the only release on our side.
        unsafe { panel.setReleasedWhenClosed(false) };
        panel.setIgnoresMouseEvents(true);
        panel.setHasShadow(false);
        panel.setOpaque(false);
        panel.setBackgroundColor(Some(&NSColor::clearColor()));
        panel.setHidesOnDeactivate(false);
        panel.setAnimationBehavior(NSWindowAnimationBehavior::None);
        panel.setExcludedFromWindowsMenu(true);
        panel.setCollectionBehavior(
            NSWindowCollectionBehavior::FullScreenAuxiliary
                | NSWindowCollectionBehavior::IgnoresCycle
                | NSWindowCollectionBehavior::Transient
                | NSWindowCollectionBehavior::MoveToActiveSpace,
        );
        panel.setLevel(window.level());
        let allocated = RayNoteGuideView::alloc(main).set_ivars(Cell::new(false));
        // SAFETY: NSView's designated initializer receives a valid, finite frame.
        let view: Retained<RayNoteGuideView> = unsafe {
            msg_send![super(allocated), initWithFrame: NSRect::new(NSPoint::ZERO, rect.size)]
        };
        panel.setContentView(Some(&view));
        Self { panel, view }
    }

    fn show(&self, window: &NSWindow, rect: NSRect, aligned: bool) {
        if self.view.ivars().replace(aligned) != aligned {
            self.view.setNeedsDisplay(true);
        }
        if self.panel.frame() != rect {
            self.panel.setFrame_display(rect, true);
        }
        if !self.panel.isVisible() {
            self.panel
                .orderWindow_relativeTo(NSWindowOrderingMode::Above, window.windowNumber());
        }
    }
}

impl Drop for Line {
    fn drop(&mut self) {
        self.panel.orderOut(None);
    }
}

fn frame(rect: NSRect) -> Frame {
    (
        rect.origin.x,
        rect.origin.y,
        rect.size.width,
        rect.size.height,
    )
}

fn rect((x, y, w, h): Frame) -> NSRect {
    NSRect::new(NSPoint::new(x, y), NSSize::new(w, h))
}

#[derive(Clone, Copy, PartialEq)]
enum Action {
    Move,
    NativeResize,
    CustomResize,
}

struct Gesture {
    owner: Retained<NSWindow>,
    action: Action,
    file: Option<PathBuf>,
    start: Frame,
    alignment: Alignment,
    lines: [Option<Line>; 2],
    timer: Retained<NSTimer>,
    last: Option<(Frame, Frame)>,
}

impl Drop for Gesture {
    fn drop(&mut self) {
        self.timer.invalidate();
    }
}

impl Gesture {
    fn new(window: &NSWindow, action: Action, file: Option<PathBuf>) -> Option<Self> {
        MainThreadMarker::new()?;
        let screen = frame(window.screen()?.visibleFrame());
        let start = frame(window.frame());
        // performWindowDragWithEvent: returns immediately and may consume
        // mouse-up. Only track the primary button while a gesture is active.
        let callback = RcBlock::new(|timer: NonNull<NSTimer>| {
            // SAFETY: AppKit passes the live timer to its own main-loop block.
            tick(unsafe { timer.as_ref() });
        });
        // SAFETY: the block captures no objects and executes on the main run loop.
        let timer = unsafe {
            let timer = NSTimer::timerWithTimeInterval_repeats_block(1. / 60., true, &callback);
            NSRunLoop::mainRunLoop().addTimer_forMode(&timer, NSRunLoopCommonModes);
            timer
        };
        Some(Self {
            owner: window.retain(),
            action,
            file,
            start,
            last: None,
            alignment: Alignment::new(start, screen, action != Action::Move),
            lines: [None, None],
            timer,
        })
    }

    fn show(&mut self, screen: Frame, guides: [Option<Guide>; 2]) {
        let (x, y, w, h) = screen;
        if w < 3. || h < 3. {
            self.lines = [None, None];
            return;
        }
        for (i, guide) in guides.into_iter().enumerate() {
            let Some(guide) = guide else {
                if let Some(line) = &self.lines[i] {
                    if line.panel.isVisible() {
                        line.panel.orderOut(None);
                    }
                }
                continue;
            };
            let origin = (guide.position - 1.5).round();
            let bounds = if i == 0 {
                rect((origin.clamp(x, x + w - 3.), y, 3., h))
            } else {
                rect((x, origin.clamp(y, y + h - 3.), w, 3.))
            };
            let line = self.lines[i].get_or_insert_with(|| Line::new(&self.owner, bounds));
            line.show(&self.owner, bounds, guide.aligned);
        }
    }

    fn process(&mut self, raw: Frame, screen: Frame, done: bool) -> Frame {
        let minimum = self.owner.minSize();
        let aligned = self.alignment.update(
            raw,
            screen,
            (minimum.width.max(320.), minimum.height.max(400.)),
        );
        if !done && self.last != Some((raw, screen)) {
            self.show(screen, aligned.guides);
        }
        self.last = Some((raw, screen));
        if aligned.pulse {
            pulse(FeedbackKind::Alignment);
        }
        aligned.frame
    }
}

fn tick(timer: &NSTimer) {
    let Some(mut drag) = SESSION.take() else {
        return;
    };
    if !std::ptr::eq(&*drag.timer, timer) {
        SESSION.set(Some(drag));
        return;
    }
    if !drag.owner.isVisible() || drag.owner.isMiniaturized() || !drag.owner.isOnActiveSpace() {
        return;
    }
    let done = NSEvent::pressedMouseButtons() & 1 == 0;
    if drag.action != Action::CustomResize {
        let Some(screen) = drag.owner.screen() else {
            return;
        };
        let current = frame(drag.owner.frame());
        let visible = frame(screen.visibleFrame());
        if !done && drag.last == Some((current, visible)) {
            SESSION.set(Some(drag));
            return;
        }
        let aligned = drag.process(current, visible, done);
        if done && current != drag.start {
            // AppKit owns native dragging. Only make a small correction on
            // release, preserving free movement between neighboring displays.
            if aligned != current {
                drag.owner.setFrame_display(rect(aligned), true);
            }
            if let Some(path) = drag
                .file
                .as_ref()
                .filter(|_| !crate::commands::is_panel_fullscreen())
            {
                let final_rect = drag.owner.frame();
                let json = serde_json::json!({
                    "x": final_rect.origin.x, "y": final_rect.origin.y,
                    "width": final_rect.size.width, "height": final_rect.size.height,
                });
                let _ = std::fs::write(path, json.to_string());
            }
        }
    }
    if !done {
        SESSION.set(Some(drag));
    }
}

pub(crate) fn begin_move(window: &NSWindow, file: Option<PathBuf>) {
    if NSEvent::pressedMouseButtons() & 1 == 0 {
        return;
    }
    SESSION.set(Gesture::new(window, Action::Move, file));
}

pub(crate) fn resize(window: &NSWindow, raw: Frame, screen: Frame, done: bool) -> Frame {
    let mut gesture = SESSION
        .take()
        .filter(|drag| drag.action == Action::CustomResize && std::ptr::eq(&*drag.owner, window));
    if gesture.is_none() {
        gesture = Gesture::new(window, Action::CustomResize, None);
    }
    let Some(mut drag) = gesture else { return raw };
    let result = drag.process(raw, screen, done);
    if !done {
        SESSION.set(Some(drag));
    }
    result
}

// Native Settings resizes and AppKit drag regions bypass the webview handles.
// Observe both windows without retaining a Settings window after it closes.
pub(crate) fn install(app: tauri::AppHandle) {
    let center = NSNotificationCenter::defaultCenter();
    // SAFETY: AppKit notification constants are available on supported macOS.
    for (name, action) in unsafe {
        [
            (
                NSWindowWillStartLiveResizeNotification,
                Action::NativeResize,
            ),
            (NSWindowWillMoveNotification, Action::Move),
        ]
    } {
        let app = app.clone();
        let callback = RcBlock::new(move |notification: NonNull<NSNotification>| {
            // SAFETY: AppKit delivers the live notification synchronously.
            let Some(window) = (unsafe { notification.as_ref() })
                .object()
                .and_then(|object| object.downcast::<NSWindow>().ok())
            else {
                return;
            };
            if NSEvent::pressedMouseButtons() & 1 == 0 || SESSION.with_borrow(|s| s.is_some()) {
                return;
            }
            let owns = |label| {
                app.get_webview_window(label)
                    .and_then(|w| w.ns_window().ok())
                    == Some(Retained::as_ptr(&window).cast_mut().cast())
            };
            let main = owns("main");
            if !main && !owns("settings") {
                return;
            }
            if main && crate::commands::is_panel_fullscreen() {
                return;
            }
            let file = if main {
                app.path()
                    .app_data_dir()
                    .ok()
                    .map(|dir| dir.join("window_state.json"))
            } else {
                None
            };
            SESSION.set(Gesture::new(&window, action, file));
        });
        // SAFETY: these process-wide observers are retained by the center.
        unsafe {
            let _token = center.addObserverForName_object_queue_usingBlock(
                Some(name),
                None,
                Some(&NSOperationQueue::mainQueue()),
                &callback,
            );
        }
    }
}
