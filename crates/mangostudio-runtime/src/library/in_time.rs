//! Reads of folders that may never answer, as one on a lost network drive does.
//! One such folder must not hold up the others, nor the machine's answer.

use std::collections::HashMap;
use std::sync::{Arc, LazyLock, Mutex, Weak, mpsc};
use std::time::{Duration, Instant};

use crate::ports::audit::lock;

/// How long a set of library locations may take, all read at once.
pub(crate) const READ_LIMIT: Duration = Duration::from_secs(5);

/// Paths whose last read ran out of time. A read that has ended, whatever way,
/// leaves a dead `Weak` behind.
static STUCK: LazyLock<Mutex<HashMap<String, Weak<()>>>> = LazyLock::new(Mutex::default);

/// Runs every read at once and answers in the given order, with `None` for a
/// path that did not answer within `limit`. A thread cannot be stopped, so
/// while the read of such a path still runs, another one is not started: that
/// path answers `None` at once.
///
/// # Example
///
/// ```ignore
/// let names = read_in_time(READ_LIMIT, [(path.clone(), move || std::fs::read_dir(path))]);
/// ```
pub(crate) fn read_in_time<T, R>(
    limit: Duration,
    reads: impl IntoIterator<Item = (String, R)>,
) -> Vec<Option<T>>
where
    R: FnOnce() -> T + Send + 'static,
    T: Send + 'static,
{
    let deadline = Instant::now() + limit;
    let start = |(path, read): (String, R)| {
        let is_stuck = lock(&STUCK)
            .get(&path)
            .is_some_and(|running| running.strong_count() > 0);
        let started = (!is_stuck).then(|| {
            let (sender, answer) = mpsc::channel();
            let guard = Arc::new(());
            let running = Arc::downgrade(&guard);
            // A thread that cannot start drops the sender: no answer either.
            let _ = std::thread::Builder::new().spawn(move || {
                let _guard = guard;
                let _ = sender.send(read());
            });
            (answer, running)
        });
        (path, started)
    };
    let started: Vec<_> = reads.into_iter().map(start).collect();
    let mut found = Vec::new();
    for (path, started) in started {
        let answered = started.and_then(|(answer, running)| {
            let left = deadline.saturating_duration_since(Instant::now());
            let answered = answer.recv_timeout(left).ok();
            if answered.is_none() {
                lock(&STUCK).insert(path, running);
            }
            answered
        });
        found.push(answered);
    }
    found
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;

    #[test]
    fn a_stuck_path_gets_no_second_thread_until_its_read_ends() {
        let starts = Arc::new(AtomicUsize::new(0));
        let (release, held) = mpsc::channel::<()>();
        let mut held = Some(held);
        let mut read = |limit_ms| {
            let starts = Arc::clone(&starts);
            let held = held.take();
            let read = move || {
                starts.fetch_add(1, Ordering::SeqCst);
                held.map(|held| held.recv());
            };
            let path = "in-time-test/stuck".to_string();
            read_in_time(Duration::from_millis(limit_ms), [(path, read)])
        };
        assert_eq!(read(200), [None]);
        let asked = Instant::now();
        assert_eq!(read(60_000), [None], "expected no wait for a stuck path");
        assert!(asked.elapsed() < Duration::from_secs(30));
        assert_eq!(starts.load(Ordering::SeqCst), 1, "expected one thread");

        release.send(()).unwrap();
        let answers_again = (0..500).any(|_| {
            std::thread::sleep(Duration::from_millis(10));
            read(60_000) == [Some(())]
        });
        assert!(
            answers_again,
            "expected the path to be read once it answers"
        );
    }
}
