//! Says where a slow start is stuck.
//!
//! The hub waits a fixed time for `hello` and then ends this process. A start that hangs would
//! leave nothing behind, so a thread of its own writes the steps taken so far to stderr, which
//! the hub adds to the failure it reports. It is no async task, because a blocked async runtime
//! is one of the things it has to report. A start that takes a normal time writes nothing.

use std::fmt::Write as _;
use std::sync::mpsc::{RecvTimeoutError, Sender, channel};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

/// When a start that is still running is reported, counted from its beginning. The first comes
/// before the hub's 5 seconds on Linux and macOS end, the last before its 30 seconds on Windows.
const REPORT_AT: [Duration; 3] = [
    Duration::from_secs(3),
    Duration::from_secs(10),
    Duration::from_secs(25),
];

/// The steps of one start, reported while it lasts. Dropping it ends the reports.
///
/// # Example
///
/// ```ignore
/// let startup = StartupWatch::begin("async runtime");
/// startup.step("consent");
/// drop(startup); // `hello` is on its way
/// ```
pub(crate) struct StartupWatch {
    started: Instant,
    steps: Arc<Mutex<Vec<(&'static str, Duration)>>>,
    /// Never sent on: the thread sees it closed when this is dropped.
    _running: Sender<()>,
}

impl StartupWatch {
    /// Starts the clock with `first` as the step that is running.
    pub(crate) fn begin(first: &'static str) -> Self {
        Self::reporting(first, &REPORT_AT, |line| eprintln!("{line}"))
    }

    fn reporting(
        first: &'static str,
        report_at: &'static [Duration],
        report: impl Fn(&str) + Send + 'static,
    ) -> Self {
        let started = Instant::now();
        let steps = Arc::new(Mutex::new(vec![(first, Duration::ZERO)]));
        let (running, ended) = channel::<()>();
        let reported = Arc::clone(&steps);
        // Without the thread a slow start is not explained, but it still starts.
        let _ = std::thread::Builder::new()
            .name("startup-watch".to_owned())
            .spawn(move || {
                for at in report_at {
                    let wait = at.saturating_sub(started.elapsed());
                    if ended.recv_timeout(wait) != Err(RecvTimeoutError::Timeout) {
                        return;
                    }
                    let steps = reported.lock().unwrap_or_else(PoisonError::into_inner);
                    report(&describe(&steps, started.elapsed()));
                }
            });
        Self {
            started,
            steps,
            _running: running,
        }
    }

    /// Ends the step before and begins `name`.
    pub(crate) fn step(&self, name: &'static str) {
        self.steps
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .push((name, self.started.elapsed()));
    }
}

fn describe(steps: &[(&'static str, Duration)], elapsed: Duration) -> String {
    let mut line = format!(
        "mangostudio-runtime: still starting after {} ms; steps began at",
        elapsed.as_millis()
    );
    for (index, (name, at)) in steps.iter().enumerate() {
        let separator = if index == 0 { "" } else { "," };
        let _ = write!(line, "{separator} {name} {} ms", at.as_millis());
    }
    line
}

#[cfg(test)]
mod tests {
    use std::sync::mpsc::{Receiver, channel};
    use std::time::Duration;

    use super::StartupWatch;

    fn watch(report_at: &'static [Duration]) -> (StartupWatch, Receiver<String>) {
        let (lines, reported) = channel();
        let watch = StartupWatch::reporting("first", report_at, move |line| {
            let _ = lines.send(line.to_owned());
        });
        (watch, reported)
    }

    #[test]
    fn a_start_that_hangs_names_the_step_it_is_in() {
        let (startup, reported) = watch(&const { [Duration::from_millis(200)] });
        startup.step("second");
        let line = reported
            .recv_timeout(Duration::from_secs(10))
            .expect("expected a report of the running start | received: none within 10 s");
        assert!(
            line.starts_with("mangostudio-runtime: still starting after ")
                && line.contains("steps began at first 0 ms, second "),
            "expected both steps with their times | received: {line}"
        );
    }

    #[test]
    fn a_start_that_ended_reports_nothing() {
        let (startup, reported) = watch(&const { [Duration::from_secs(5)] });
        drop(startup);
        // The thread owns the other end, so this ends as soon as the thread does.
        let line = reported.recv_timeout(Duration::from_secs(4));
        assert_eq!(
            line,
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected),
            "expected the watch to end without a report"
        );
    }
}
