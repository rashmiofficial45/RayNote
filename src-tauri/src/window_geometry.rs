pub(crate) type Frame = (f64, f64, f64, f64);

pub fn reachable_frame(frame: Frame, screens: &[Frame]) -> Frame {
    if screens.is_empty() { return frame; }
    let overlap = |screen: &Frame| {
        let width = (frame.0 + frame.2).min(screen.0 + screen.2) - frame.0.max(screen.0);
        let height = (frame.1 + frame.3).min(screen.1 + screen.3) - frame.1.max(screen.1);
        width.max(0.0) * height.max(0.0)
    };
    let screen = screens.iter().max_by(|a,b| overlap(a).total_cmp(&overlap(b))).unwrap();
    let w = frame.2.min(screen.2);
    let h = frame.3.min(screen.3);
    (frame.0.clamp(screen.0, screen.0 + screen.2 - w),
     frame.1.clamp(screen.1, screen.1 + screen.3 - h), w, h)
}

/// Returns a frame on screen when too little of this one is left to grab, for
/// example after its display was unplugged. A window the user parked partly
/// past an edge stays where it is.
pub fn recover_frame(frame: Frame, screens: &[Frame]) -> Option<Frame> {
    const GRAB_WIDTH: f64 = 80.0;
    const GRAB_HEIGHT: f64 = 40.0;
    // Cocoa's origin is the bottom left. The title bar is at the top.
    let top = frame.1 + frame.3;
    let reachable = screens.iter().any(|screen| {
        let width = (frame.0 + frame.2).min(screen.0 + screen.2) - frame.0.max(screen.0);
        let height = top.min(screen.1 + screen.3) - (top - GRAB_HEIGHT).max(screen.1);
        width >= GRAB_WIDTH && height >= GRAB_HEIGHT / 2.0
    });
    (!reachable && !screens.is_empty()).then(|| reachable_frame(frame, screens))
}

// During a drag, stop the moving edge at the desktop boundary. Restoring
// a saved window instead translates the entire frame (reachable_frame).
pub fn resize_frame((x, y, w, h): Frame, screen: Frame) -> Frame {
    let (left, bottom, width, height) = screen;
    let right = (x + w).min(left + width);
    let top = (y + h).min(bottom + height);
    let x = x.max(left);
    let y = y.max(bottom);
    reachable_frame((x, y, (right - x).max(320.0), (top - y).max(400.0)), &[screen])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dragging_past_display_edges_preserves_opposite_corner() {
        let screen = (-1200.0, 25.0, 1200.0, 875.0);
        assert_eq!(resize_frame((-950.0, 150.0, 1100.0, 800.0), screen),
                   (-950.0, 150.0, 950.0, 750.0));
        assert_eq!(resize_frame((-1300.0, -75.0, 1000.0, 800.0), screen),
                   (-1200.0, 25.0, 900.0, 700.0));
        assert_eq!(resize_frame((-700.0, 125.0, 280.0, 350.0), screen),
                   (-700.0, 125.0, 320.0, 400.0));
    }

    #[test] fn valid_negative_monitor_is_preserved() {
        let frame = (-900.0, 100.0, 380.0, 600.0);
        assert_eq!(reachable_frame(frame, &[(-1200.0, 0.0, 1200.0, 900.0), (0.0, 0.0, 1440.0, 900.0)]), frame);
    }
    #[test] fn detached_display_is_recovered() {
        assert_eq!(reachable_frame((2500.0, 100.0, 380.0, 600.0), &[(0.0, 0.0, 1440.0, 900.0)]), (1060.0, 100.0, 380.0, 600.0));
    }
    #[test] fn only_unreachable_windows_move() {
        let laptop = (0.0, 0.0, 1440.0, 900.0);
        // Left on a display that is gone.
        assert_eq!(recover_frame((2500.0, 100.0, 380.0, 600.0), &[laptop]), Some((1060.0, 100.0, 380.0, 600.0)));
        // The title bar is above the display.
        assert_eq!(recover_frame((100.0, 600.0, 380.0, 600.0), &[laptop]), Some((100.0, 300.0, 380.0, 600.0)));
        // Parked partly off the right and bottom edges, but easy to drag back.
        assert_eq!(recover_frame((1300.0, 100.0, 380.0, 600.0), &[laptop]), None);
        assert_eq!(recover_frame((100.0, -400.0, 380.0, 600.0), &[laptop]), None);
        assert_eq!(recover_frame((-900.0, 100.0, 380.0, 600.0), &[(-1200.0, 0.0, 1200.0, 900.0), laptop]), None);
        assert_eq!(recover_frame((2500.0, 100.0, 380.0, 600.0), &[]), None);
    }
    #[test] fn oversized_frame_fits_current_screen() {
        assert_eq!(reachable_frame((0.0, 0.0, 2000.0, 1500.0), &[(0.0, 25.0, 1440.0, 875.0)]), (0.0, 25.0, 1440.0, 875.0));
    }
}
