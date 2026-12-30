//! A stand-in `cursor-agent` for the compiled-runtime qualification suite.
//!
//! The hub-to-binary tests need a vendor the real runtime can discover, launch
//! through its own guarded launcher and drive over ACP, on every platform the
//! suite runs on, without a login. This binary is that vendor: it pipes its
//! real stdio through the SDK's own named fake, `FakeAcpAgent`, so the wire it
//! speaks is the one the SDK's harness is already proven against rather than a
//! second hand-written ACP peer.
//!
//! Every turn streams the fake's default updates (a command catalog, a thought,
//! `hello`, a completed tool call, usage) and then asks one permission question
//! before it ends. An allow ends the turn with `end_turn`; a `session/cancel`
//! waits for the question to be withdrawn and ends it `cancelled`, as ACP
//! requires. `--version` prints a Cursor-shaped version so probing accepts it.
//!
//! Built by `cargo build -p mangostudio-runtime --example fake_cursor_agent`,
//! in its own invocation: building it alongside the runtime binary would unify
//! the SDK's `testing` feature into the binary under qualification.
//!
//! ```text
//! $ fake_cursor_agent --version
//! 2026.09.10-fd3934a
//! ```

use mango_agent_acp::testing::{Approval, FakeAcpAgent};

#[path = "support/fake_acp_stdio.rs"]
mod fake_acp_stdio;

/// The version the qualification suite expects discovery to report.
const VERSION: &str = "2026.09.10-fd3934a";

#[tokio::main(flavor = "current_thread")]
async fn main() -> std::process::ExitCode {
    let agent = FakeAcpAgent::new()
        .with_modes(["agent", "plan", "ask"])
        .asking_for_approval(Approval::Once);
    fake_acp_stdio::run(
        "fake_cursor_agent",
        VERSION,
        &["cursor-agent", "acp"],
        agent,
    )
    .await
}
