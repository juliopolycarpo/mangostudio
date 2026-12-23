//! The stdio half the fake ACP agents share: `--version`, then the scripted agent relayed over
//! this process's own stdin and stdout.
//!
//! Each example includes it with `#[path]`. Cargo builds no example from this directory, because
//! it has no `main.rs`.

use std::path::PathBuf;
use std::process::ExitCode;

use mango_agent_acp::testing::FakeAcpAgent;
use mango_external_agents::testing::FakeLauncher;
use mango_external_agents::{LaunchSpec, ProcessLauncher};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

/// Runs one fake vendor CLI: prints `version` for `--version`, otherwise serves `agent`, which
/// sees itself launched as `argv`. `name` labels a failure on stderr.
///
/// Usage: `fake_acp_stdio::run("fake_cursor_agent", VERSION, &["cursor-agent", "acp"], agent).await`.
pub async fn run(name: &str, version: &str, argv: &[&str], agent: FakeAcpAgent) -> ExitCode {
    if std::env::args().nth(1).as_deref() == Some("--version") {
        println!("{version}");
        return ExitCode::SUCCESS;
    }
    match relay(argv, agent).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{name}: {error}");
            ExitCode::FAILURE
        }
    }
}

/// Relays stdin lines into the scripted agent and its output to stdout until
/// the client closes stdin.
async fn relay(argv: &[&str], agent: FakeAcpAgent) -> Result<(), Box<dyn std::error::Error>> {
    let launcher = FakeLauncher::new();
    launcher.push(agent.process());
    let child = launcher
        .spawn(LaunchSpec {
            argv: argv.iter().map(|&arg| arg.to_owned()).collect(),
            cwd: PathBuf::from("."),
            env: Default::default(),
            stdin: true,
            hide_window: false,
        })
        .await?;
    let mut agent_stdin = child.stdin.ok_or("the scripted agent has no stdin")?;
    let mut agent_stdout = child.stdout;

    let input = tokio::spawn(async move {
        let mut lines = BufReader::new(tokio::io::stdin()).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if agent_stdin
                .write_all(format!("{line}\n").as_bytes())
                .await
                .is_err()
            {
                break;
            }
        }
        let _ = agent_stdin.close().await;
    });

    let mut stdout = tokio::io::stdout();
    while let Some(chunk) = agent_stdout.next_chunk().await? {
        stdout.write_all(&chunk).await?;
        stdout.flush().await?;
    }
    input.abort();
    let _ = input.await;
    Ok(())
}
