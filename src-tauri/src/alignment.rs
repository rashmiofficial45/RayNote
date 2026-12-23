//! Alignment is measured in AppKit points in the current screen's visible frame.
//! Process each axis separately so a corner touch produces just one impulse.
use crate::window_geometry::Frame;

const CAPTURE: f64 = 4.;
const RELEASE: f64 = 10.;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Guide {
    pub position: f64,
    pub aligned: bool,
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum Contact {
    Low,
    Middle,
    High,
    Minimum,
}

#[derive(Clone, Copy)]
struct Axis {
    start: (f64, f64),
    contact: Option<Contact>,
    moving_low: Option<bool>,
}

impl Axis {
    fn new(origin: f64, length: f64) -> Self {
        Self {
            start: (origin, length),
            contact: None,
            moving_low: None,
        }
    }

    // Inputs are (origin, length), never physical pixels or top-left screen coordinates.
    fn update(
        &mut self,
        range: (f64, f64),
        screen: (f64, f64),
        minimum: f64,
        resize: bool,
    ) -> ((f64, f64), Option<Guide>, bool) {
        let (low, length) = range;
        let high = low + length;
        let (left, size) = screen;
        let right = left + size;
        let middle = left + size * 0.5;
        let (initial, extent) = self.start;
        let left_delta = (initial - low).abs();
        let right_delta = (initial + extent - high).abs();
        let first_sample = self.moving_low.is_none();
        if left_delta.max(right_delta) >= 0.5 {
            self.moving_low = Some(left_delta > right_delta);
        }
        let Some(moving_low) = self.moving_low else {
            return (range, None, false);
        };
        let edge = if moving_low { low } else { high };
        let near = if moving_low { left } else { right };
        let outer = if moving_low {
            Contact::Low
        } else {
            Contact::High
        };
        let initial_edge = if moving_low {
            initial
        } else {
            initial + extent
        };
        let candidates = if resize {
            // Do not align to the center if it would violate the minimum size.
            let can_fit = if moving_low {
                high - middle
            } else {
                middle - low
            } >= minimum;
            [
                (outer, edge - near, initial_edge - near, near),
                (
                    Contact::Middle,
                    if can_fit {
                        edge - middle
                    } else {
                        f64::INFINITY
                    },
                    initial_edge - middle,
                    middle,
                ),
                (Contact::Minimum, length - minimum, extent - minimum, edge),
            ]
        } else {
            [
                (Contact::Low, low - left, initial - left, left),
                (Contact::High, high - right, initial + extent - right, right),
                (
                    Contact::Middle,
                    low + length * 0.5 - middle,
                    initial + extent * 0.5 - middle,
                    middle,
                ),
            ]
        };

        // Seed an already aligned axis on pointer-down. It must not pulse
        // just because the user dragged the other axis.
        let previous = self.contact;
        self.contact = None;
        for (target, distance, start_distance, position) in candidates {
            let threshold = if target == Contact::Minimum {
                0.5
            } else {
                CAPTURE
            };
            let outside = |delta: f64| match target {
                Contact::Low => delta < 0.,
                Contact::High => delta > 0.,
                _ => false,
            };
            // A fast native move can jump past an edge in one display frame.
            // Register that contact, but don't pull a window off a second display.
            let held = previous == Some(target)
                || (first_sample
                    && (start_distance.abs() <= threshold || (!resize && outside(start_distance))));
            let across = !resize && outside(distance);
            if !across && distance.abs() > if held { RELEASE } else { threshold } {
                continue;
            }
            self.contact = Some(target);
            let pulse = !held;
            if across && distance.abs() > CAPTURE {
                return (range, None, pulse);
            }
            let snapped = if target == Contact::Minimum {
                range
            } else if !resize {
                (low - distance, length)
            } else if moving_low {
                (low - distance, length + distance)
            } else {
                (low, length - distance)
            };
            return (
                snapped,
                Some(Guide {
                    position,
                    aligned: true,
                }),
                pulse,
            );
        }
        let guide = (resize && left_delta.max(right_delta) >= 0.5).then_some(Guide {
            position: edge,
            aligned: false,
        });
        (range, guide, false)
    }
}

pub struct Alignment {
    axes: [Axis; 2],
    screen: Frame,
    resize: bool,
}

pub struct AlignedFrame {
    pub frame: Frame,
    pub guides: [Option<Guide>; 2],
    pub pulse: bool,
}

impl Alignment {
    pub fn new(start: Frame, screen: Frame, resize: bool) -> Self {
        Self {
            axes: [Axis::new(start.0, start.2), Axis::new(start.1, start.3)],
            screen,
            resize,
        }
    }

    pub fn update(&mut self, frame: Frame, screen: Frame, minimum: (f64, f64)) -> AlignedFrame {
        if screen != self.screen {
            *self = Self::new(frame, screen, self.resize);
        }
        let ((x, w), vertical, x_contact) = self.axes[0].update(
            (frame.0, frame.2),
            (screen.0, screen.2),
            minimum.0,
            self.resize,
        );
        let ((y, h), horizontal, y_contact) = self.axes[1].update(
            (frame.1, frame.3),
            (screen.1, screen.3),
            minimum.1,
            self.resize,
        );
        AlignedFrame {
            frame: (x, y, w, h),
            guides: [vertical, horizontal],
            pulse: x_contact || y_contact,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const SCREEN: Frame = (-1440., 24., 1440., 900.);
    const START: Frame = (-1320., 75., 460., 540.);
    const MIN: (f64, f64) = (320., 400.);

    #[test]
    fn both_axes_pulse_once_at_a_corner_and_rearm_only_after_leaving() {
        let mut a = Alignment::new(START, SCREEN, false);
        let mut pulses = 0;
        for offset in [3., 2., 0., -1., 0., 6., 9., 3., 0.] {
            let current = (-1440. + offset, 24. + offset, 460., 540.);
            let hit = a.update(current, SCREEN, MIN);
            pulses += usize::from(hit.pulse);
            assert_eq!(hit.frame, (-1440., 24., 460., 540.));
            assert!(hit.guides.iter().all(|g| g.is_some_and(|g| g.aligned)));
        }
        assert_eq!(pulses, 1);
        assert!(!a.update(START, SCREEN, MIN).pulse);
        assert!(a.update((-1440., 75., 460., 540.), SCREEN, MIN).pulse);
    }

    #[test]
    fn center_uses_the_visible_work_area_and_keeps_size() {
        let mut a = Alignment::new(START, SCREEN, false);
        let result = a.update((-947., 202., 460., 540.), SCREEN, MIN);
        assert!(result.pulse);
        assert_eq!(result.frame, (-950., 204., 460., 540.));
        assert_eq!(result.guides[0].unwrap().position, -720.);
        assert_eq!(result.guides[1].unwrap().position, 474.);
    }

    #[test]
    fn resize_only_guides_the_moving_edge_and_leaves_the_opposite_corner_fixed() {
        let mut a = Alignment::new(START, SCREEN, true);
        let free = a.update((-1320., 75., 520., 540.), SCREEN, MIN);
        assert!(!free.pulse);
        assert_eq!(
            free.guides[0],
            Some(Guide {
                position: -800.,
                aligned: false
            })
        );
        assert!(free.guides[1].is_none());
        let center = a.update((-1320., 75., 598., 540.), SCREEN, MIN);
        assert!(center.pulse);
        assert_eq!(center.frame, (-1320., 75., 600., 540.));
        let far = a.update((-1320., 75., 1318., 848.), SCREEN, MIN);
        assert_eq!(far.frame, (-1320., 75., 1320., 849.));
        let mut a = Alignment::new(START, SCREEN, true);
        let near = a.update((-1438., 27., 578., 588.), SCREEN, MIN);
        assert_eq!(near.frame, (-1440., 24., 580., 591.));
        assert!(near.pulse);
    }

    #[test]
    fn anchored_and_already_touching_edges_are_silent() {
        let start = (-1440., 24., 470., 480.);
        let mut a = Alignment::new(start, SCREEN, false);
        assert!(!a.update(start, SCREEN, MIN).pulse);
        assert!(!a.update((-1434., 24., 470., 480.), SCREEN, MIN).pulse);
        assert!(!a.update(start, SCREEN, MIN).pulse);
        assert!(!a.update((-1400., 24., 470., 480.), SCREEN, MIN).pulse);
        assert!(a.update(start, SCREEN, MIN).pulse);
        let mut b = Alignment::new(start, SCREEN, true);
        let drag = b.update((-1440., 24., 470., 491.), SCREEN, MIN);
        assert!(!drag.pulse);
        assert!(drag.guides[0].is_none());
    }

    #[test]
    fn minimum_and_midpoint_do_not_shrink_below_limits() {
        let start = (-1038., 75., 460., 430.);
        let mut a = Alignment::new(start, SCREEN, true);
        let result = a.update((-1038., 75., 320., 400.), SCREEN, MIN);
        assert_eq!(result.frame, (-1038., 75., 320., 400.));
        assert!(result.pulse);
        assert!(!a.update(result.frame, SCREEN, MIN).pulse);
    }

    #[test]
    fn fast_display_crossing_does_not_trap_the_window() {
        let mut a = Alignment::new(START, SCREEN, false);
        let past = (-420., 75., 460., 540.);
        let first = a.update(past, SCREEN, MIN);
        assert!(first.pulse);
        assert_eq!(first.frame, past);
        assert!(!a.update(past, SCREEN, MIN).pulse);
        let next = (0., 30., 1728., 990.);
        let result = a.update((-180., 75., 460., 540.), next, MIN);
        assert_eq!(result.guides, [None, None]);
        assert!(!result.pulse);
    }
}
