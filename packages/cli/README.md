# mangostudio

Install [MangoStudio](https://mangostudio.dev) — an
AI-powered image generation and chat studio — as a single command.

## Install

```bash
npm install -g mangostudio
# or: bun add -g mangostudio
```

This pulls the prebuilt standalone binary for your platform (via a
platform-specific optional dependency) and puts `mangostudio` on your PATH.
The standalone executable itself needs neither Node.js nor Bun. The installed command
is `bin/mangostudio.js`, a JavaScript wrapper with `#!/usr/bin/env node` and
`engines.node >=18`; it needs Node.js 18+ on PATH, even when installed with Bun.
To run the wrapper with Bun explicitly, use
`bun /path/to/mangostudio/bin/mangostudio.js <command>` (replace the path with the
installed package path). Installing with Bun alone does not change the shebang.

The wrapper stays running until `mangostudio` ends and exits the way it did, with its
exit code or signal. On Linux and macOS, `SIGTERM` and `SIGHUP` sent to the wrapper
reach the server, and so does `SIGINT` when the wrapper has no terminal. On a terminal,
Ctrl+C already reaches both.

## Usage

`mangostudio` is a CLI that manages one local server:

```bash
mangostudio serve [host|port|host:port] # foreground (default localhost:3001)
mangostudio serve lan:3001 -d           # background (logs to ~/.mango/logs/)
mangostudio status         # show the running instance
mangostudio stop           # graceful shutdown
mangostudio doctor         # environment diagnostics
mangostudio --version      # print the installed version
```

Run `mangostudio` with no arguments for the full command list.

Configure it with environment variables:

| Variable                      | Purpose                                                    |
| ----------------------------- | ---------------------------------------------------------- |
| `BETTER_AUTH_SECRET`          | Auth signing secret, at least 32 characters                |
| `GEMINI_API_KEY`              | Google Gemini API key                                      |
| `API_HOST`                    | Host to listen on (default: `localhost`)                   |
| `API_PORT`                    | Port to listen on (default: `3001`)                        |
| `ALLOW_SIGN_UP`               | `true` admits accounts after the first one                 |
| `DATABASE_PATH`               | SQLite database path (default: `~/.mango/database.sqlite`) |
| `UPLOADS_DIR`                 | Upload directory (default: `~/.mango/uploads`)             |
| `MANGO_CHATGPT_AUTH_BASE_URL` | ChatGPT OAuth endpoint override for debugging              |
| `MANGO_CHATGPT_BASE_URL`      | ChatGPT backend endpoint override for debugging            |

On first run, `mangostudio serve` can generate a strong auth secret and ask
whether to store it in `~/.mango/.env` or `~/.mango/config.toml`.

The first person to open the hub creates its account, and sign-up then closes. If you use
`serve lan`, sign up right away: until you do, anyone on the network can take that first account
and run commands on your machine.

The database is created and migrated automatically on first run.

## Supported platforms

`linux-x64`, `linux-arm64`, `darwin-x64`, `darwin-arm64`, `win32-x64`,
`win32-arm64`. Other targets (including musl builds) are available as direct
downloads on the [releases page](https://github.com/juliopolycarpo/mangostudio/releases).

To check which platform package the wrapper resolved (for example when
diagnosing an install), run it with `MANGOSTUDIO_WRAPPER_INFO=1`:

```bash
MANGOSTUDIO_WRAPPER_INFO=1 mangostudio
```

This prints the detected platform, the resolved `@mangostudio/cli-*` package,
its version, the binary path, and the wrapper's own real path, then exits
without starting the CLI.

## License

MIT
