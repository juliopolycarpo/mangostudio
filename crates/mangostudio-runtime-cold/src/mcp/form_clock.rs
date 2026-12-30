//! The time limit of one tool call, which does not run while the server waits for a person to
//! fill in a form.

use std::future::Future;
use std::pin::pin;
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::watch;
use tokio::time::Instant;

/// The longest one tool call waits on its forms, all of them together, so that a form nobody
/// answers cannot hold the call and every later call to that server for ever.
pub(super) const FORM_WAIT_LIMIT: Duration = Duration::from_secs(30 * 60);

#[derive(Default, Clone, Copy)]
struct Forms {
    open: usize,
    answered: usize,
}

/// The forms one tool call has open. [`within`] watches it.
#[derive(Clone, Default)]
pub(super) struct FormGate(Arc<watch::Sender<Forms>>);

impl FormGate {
    /// Marks one form open until the returned guard is dropped.
    pub(super) fn open(&self) -> OpenForm {
        self.0.send_modify(|forms| forms.open += 1);
        OpenForm {
            gate: self.clone(),
            answered: false,
        }
    }
}

/// One open form.
pub(super) struct OpenForm {
    gate: FormGate,
    answered: bool,
}

impl OpenForm {
    /// Records that a person answered this form, which gives the call its full limit again.
    ///
    /// A form the server withdrew, or one nobody received, is not answered: a server that keeps
    /// asking and withdrawing must not keep its call alive.
    pub(super) fn answered(&mut self) {
        self.answered = true;
    }
}

impl Drop for OpenForm {
    fn drop(&mut self) {
        self.gate.0.send_modify(|forms| {
            forms.open -= 1;
            forms.answered += usize::from(self.answered);
        });
    }
}

/// Which limit a tool call ran out of.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Expired {
    /// The server did not reply within the call's own limit.
    Call,
    /// Its forms waited [`FORM_WAIT_LIMIT`] in total.
    Form,
}

/// Waits for `reply` for at most `limit` of time with no form open, and at most `form_limit` of
/// time with one open.
///
/// # Example
/// ```ignore
/// let reply = within(handle.await_response(), timeout, FORM_WAIT_LIMIT, &forms).await?;
/// ```
pub(super) async fn within<F: Future>(
    reply: F,
    limit: Duration,
    form_limit: Duration,
    forms: &FormGate,
) -> Result<F::Output, Expired> {
    let mut changes = forms.0.subscribe();
    let mut reply = pin!(reply);
    let (mut left, mut form_left, mut answered) = (limit, form_limit, 0);
    loop {
        let now = *changes.borrow_and_update();
        if now.answered != answered {
            answered = now.answered;
            left = limit;
        }
        let waiting = now.open > 0;
        let budget = if waiting { &mut form_left } else { &mut left };
        let started = Instant::now();
        tokio::select! {
            biased;
            output = &mut reply => return Ok(output),
            // `forms` holds the sender, so this only ever reports a change.
            _ = changes.changed() => *budget = budget.saturating_sub(started.elapsed()),
            () = tokio::time::sleep(*budget) => {
                return Err(if waiting { Expired::Form } else { Expired::Call });
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LIMIT: Duration = Duration::from_secs(60);
    const FORM_LIMIT: Duration = Duration::from_secs(1_800);

    fn seconds(count: u64) -> Duration {
        Duration::from_secs(count)
    }

    /// A server that replies after `steps`: each is a form (open for this long, answered or not)
    /// or a stretch of work.
    async fn server(forms: FormGate, steps: Vec<Step>) {
        for step in steps {
            match step {
                Step::Work(time) => tokio::time::sleep(seconds(time)).await,
                Step::Form(time, answered) => {
                    let mut open = forms.open();
                    tokio::time::sleep(seconds(time)).await;
                    if answered {
                        open.answered();
                    }
                }
            }
        }
    }

    enum Step {
        Work(u64),
        Form(u64, bool),
    }

    async fn run(steps: Vec<Step>) -> Result<(), Expired> {
        let forms = FormGate::default();
        within(server(forms.clone(), steps), LIMIT, FORM_LIMIT, &forms).await
    }

    #[tokio::test(start_paused = true)]
    async fn time_on_a_form_is_not_time_on_the_call() {
        use Step::{Form, Work};
        for (name, steps) in [
            ("a slow answer", vec![Form(600, true), Work(1)]),
            (
                "a form near the limit",
                vec![Work(59), Form(600, true), Work(59)],
            ),
            (
                "several forms",
                vec![Form(500, true), Work(50), Form(500, true), Work(50)],
            ),
        ] {
            let outcome = run(steps).await;
            assert_eq!(outcome, Ok(()), "{name}: expected the reply");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn the_limits_still_end_a_call() {
        use Step::{Form, Work};
        for (name, steps, expired) in [
            ("no form", vec![Work(61)], Expired::Call),
            (
                "after an answer",
                vec![Form(10, true), Work(61)],
                Expired::Call,
            ),
            (
                "forms withdrawn over and over",
                vec![Work(40), Form(1, false), Work(40)],
                Expired::Call,
            ),
            (
                "an unanswered form",
                vec![Form(3_600, false)],
                Expired::Form,
            ),
            (
                "forms that add up",
                vec![Form(1_000, true), Form(1_000, true)],
                Expired::Form,
            ),
        ] {
            let outcome = run(steps).await;
            assert_eq!(
                outcome,
                Err(expired),
                "{name}: expected the limit to end it"
            );
        }
    }
}
