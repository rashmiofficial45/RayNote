//! SQLite sorts these strings and uses exact equality for revision checks.
use time::{SignedDuration, UtcDateTime};

pub(crate) fn now() -> String {
    encode(UtcDateTime::now())
}

pub(crate) fn next_revision(current: &str) -> String {
    format_revision(UtcDateTime::now(), current)
}

fn format_revision(timestamp: UtcDateTime, current: &str) -> String {
    let value = encode(timestamp);
    if value == current {
        encode(timestamp + SignedDuration::NANOSECOND)
    } else {
        value
    }
}

// Preserve the original UTC offset and 0/3/6/9 fractional digits. RFC 3339's
// other valid spellings (e.g. Z) would change the ordering of existing notes.
fn encode(timestamp: UtcDateTime) -> String {
    use std::fmt::Write;
    let (h, m, s, ns) = timestamp.as_hms_nano();
    let mut result = format!("{}T{h:02}:{m:02}:{s:02}", timestamp.date());
    if ns != 0 {
        let (fraction, width) = if ns % 1_000_000 == 0 {
            (ns / 1_000_000, 3)
        } else if ns % 1_000 == 0 {
            (ns / 1_000, 6)
        } else {
            (ns, 9)
        };
        write!(result, ".{fraction:0width$}").unwrap();
    }
    result.push_str("+00:00");
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_revision_precision_and_offset_are_stable() {
        for (nanos, fraction) in [
            (0, ""),
            (1_000_000, ".001"),
            (123_400_000, ".123400"),
            (123_456_700, ".123456700"),
            (1, ".000000001"),
        ] {
            let instant = UtcDateTime::from_unix_timestamp_nanos(nanos).unwrap();
            let expected = format!("1970-01-01T00:00:00{fraction}+00:00");
            assert_eq!(format_revision(instant, "older"), expected);
            assert_ne!(format_revision(instant, &expected), expected);
        }
    }

    #[test]
    fn revision_collision_rolls_into_the_next_day() {
        let instant = UtcDateTime::from_unix_timestamp_nanos(-1).unwrap();
        assert_eq!(
            format_revision(instant, "1969-12-31T23:59:59.999999999+00:00"),
            "1970-01-01T00:00:00+00:00"
        );
    }
}
