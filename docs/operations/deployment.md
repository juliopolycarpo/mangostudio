# Deployment

MangoStudio can be deployed as standalone platform-specific binaries with embedded frontend assets.

## Docker

Release images are published to GitHub Container Registry. The default image is
Debian Bookworm; Alpine images use the `-alpine` version suffix:

```bash
# Once. Keep this file: the container does not start without the secret, and a new one signs
# everyone out.
(umask 077 && echo "BETTER_AUTH_SECRET=$(openssl rand -base64 32)" > mangostudio.env)

docker run -d --name mangostudio \
  -p 3001:3001 \
  -v mango-data:/data \
  --env-file mangostudio.env \
  -e GEMINI_API_KEY="your-key" \
  ghcr.io/juliopolycarpo/mangostudio:0.1.0

# Stop. The extra seconds let a running reply finish.
docker stop -t 20 mangostudio
```

The image sets `HOME=/data`, so the default runtime files live under the mounted
volume:

- `/data/.mango/config.toml`
- `/data/.mango/.env`
- `/data/.mango/database.sqlite`
- `/data/.mango/uploads`
- `/data/.mango/images`
- `/data/.mango/tool-images`
- `/data/.mango/agents`

Useful environment variables:

| Variable             | Purpose                                                                       |
| -------------------- | ----------------------------------------------------------------------------- |
| `BETTER_AUTH_SECRET` | Required 32+ character auth secret                                            |
| `GEMINI_API_KEY`     | Gemini connector key; other provider keys use the same env                    |
| `API_HOST`           | Explicit bind override; wins over mounted TOML and the image fallback         |
| `API_PORT`           | Container listen port, default `3001`                                         |
| `DATABASE_PATH`      | Override SQLite path, default `/data/.mango/database.sqlite`                  |
| `UPLOADS_DIR`        | Override uploaded file storage path                                           |
| `IMAGES_DIR`         | Override generated image storage path                                         |
| `TOOL_IMAGES_DIR`    | Override custom tool avatar storage path                                      |
| `AGENTS_DIR`         | Override agent settings storage path                                          |
| `BETTER_AUTH_URL`    | Public URL when deployed behind a domain                                      |
| `TRUST_PROXY`        | Set to `true` only behind a proxy that writes `X-Forwarded-For`               |
| `ALLOWED_ORIGINS`    | Comma-separated browser origins allowed when the frontend is served elsewhere |
| `ALLOW_SIGN_UP`      | Set to `true` to admit accounts after the first one                           |

The container listens on every interface, and the first account goes to whoever opens the hub
first. Open it and create yours right after `docker run`. See [Accounts](#accounts).

`ALLOWED_ORIGINS` is only half of a split deployment. It tells this API which origin to accept
requests from; the bundle also has to be told where the API is. Unpack
`mangostudio-<version>-frontend-dist.tar.gz` and edit `config.js` beside `index.html`:

```js
window.__MANGO_CONFIG__ = { apiUrl: 'https://api.example.com' };
```

No rebuild is needed — the file is read at page load, and it outranks anything baked in at
build time. Leave `apiUrl` empty (the shipped default) to use the origin the page was served
from, which is what a single-origin install and the standalone binary both want.
`MANGO_API_URL` sets the same value at build time, for anyone building the bundle themselves.
See `docs/architecture/frontend-build.md`.

The two names must belong to the same site, such as `studio.example.com` and `api.example.com`:
the session cookie is `SameSite=Lax`, so a browser does not send it from another site. The static
host must answer `index.html` for a path that is not a file, or reloading a page fails.

Compose example:

```yaml
services:
  mangostudio:
    image: ghcr.io/juliopolycarpo/mangostudio:0.1.0
    stop_grace_period: 20s
    ports:
      - "3001:3001"
    volumes:
      - mango-data:/data
    environment:
      BETTER_AUTH_SECRET: ${BETTER_AUTH_SECRET:?put it in .env beside this file}
      GEMINI_API_KEY: ${GEMINI_API_KEY:-}
      API_PORT: "3001"
      DATABASE_PATH: /data/.mango/database.sqlite

volumes:
  mango-data:
```

Compose reads `.env` beside the file. Write `BETTER_AUTH_SECRET=<value>` there once, and keep it.

### Upgrade and roll back

To upgrade, pull the new image, then stop and remove the container and run it again with the same
volume and the same secret:

```bash
docker pull ghcr.io/juliopolycarpo/mangostudio:<version>
docker stop -t 20 mangostudio
docker rm mangostudio
```

With Compose, change the tag and run `docker compose up -d`.

A new version can change the database when it starts, and an older one cannot open the changed
database. Going back to an older tag then also means putting back the copy the hub saved before the
change, in `/data/.mango/database-copies`. See
[Database copies made before an update](backup.md#database-copies-made-before-an-update).

### Process model

Both image variants install [`tini`](https://github.com/krallin/tini) from the distribution
package and start the hub through it:

```text
tini -- mangostudio serve
```

`tini` is PID 1. It reaps orphaned processes (a vendor CLI's grandchild, a shell or `git` whose
parent died, an interrupted `docker exec`), which the hub cannot do because it only reaps what
it spawned. It also forwards `SIGTERM` from `docker stop` to the hub, so the hub's graceful
shutdown runs and the container exits with status 0. It does not use `tini -g`: the hub
already stops its own runtime and tool processes, and a group-wide signal would race that.

A stop during a reply gives the reply 5 s to finish and takes at most 15 s, more than the 10 s
`docker stop` waits by default. Use `docker stop -t 20` (Compose: `stop_grace_period: 20s`)
when replies may be running.

You do not need `docker run --init` or Compose `init: true`; the image already has an init, and
a second one in front of it only adds a layer. If you override `--entrypoint`, keep an init in
front of `mangostudio`.

`scripts/release/smoke-docker-image.sh` asserts this on every image: PID 1 is `tini`, the hub is
its child, an orphaned process is reaped and leaves no zombie, and `docker stop` ends the
container with exit code 0 inside the stop timeout. Pull requests that touch a Dockerfile run
it through the `Smoke — Binary` job.

The first GHCR package may need its visibility changed to public in the GitHub
package settings after the first release push.

## Manual binary deploy

For bare-metal installs without a package manager, download the platform archive
and `SHA256SUMS` from [GitHub Releases](https://github.com/juliopolycarpo/mangostudio/releases/latest),
then verify before extracting:

```bash
VERSION=0.1.0
PLATFORM=linux-x64
curl -LO "https://github.com/juliopolycarpo/mangostudio/releases/download/v${VERSION}/SHA256SUMS"
curl -LO "https://github.com/juliopolycarpo/mangostudio/releases/download/v${VERSION}/mangostudio-${VERSION}-${PLATFORM}.tar.gz"

# Linux — verify checksum
grep "mangostudio-${VERSION}-${PLATFORM}.tar.gz" SHA256SUMS | sha256sum -c -

# macOS — verify checksum
grep "mangostudio-${VERSION}-${PLATFORM}.tar.gz" SHA256SUMS | shasum -a 256 -c -

# Or use the project helper (from a clone)
bun ./scripts/release/verify-checksum.ts SHA256SUMS "mangostudio-${VERSION}-${PLATFORM}.tar.gz"

# Create the destination before tar -C (sudo is needed for /opt).
sudo install -d -m 0755 /opt/mangostudio
sudo tar -xzf "mangostudio-${VERSION}-${PLATFORM}.tar.gz" -C /opt/mangostudio
```

Windows archives use `.zip` instead of `.tar.gz` (`windows-x64`, `windows-arm64`).
Asset names and archive layout are documented in
[`docs/reference/releasing.md`](../reference/releasing.md#release-asset-naming).

Windows-only environment variable:

| Variable        | Purpose                                                                                                                                                                                                                                                                                             |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MANGO_WSL_EXE` | Overrides which `wsl.exe` the hub spawns for WSL environments. Auto-detected otherwise (`%ProgramFiles%\WSL\wsl.exe`, then `%ProgramW6432%\WSL\wsl.exe` for a 32-bit host process, then `%SystemRoot%\System32\wsl.exe`, then PATH); `mango doctor --env` reports the resolved path and its source. |

## Production Build

```bash
bun run build:binary # native build for this host's OS, architecture and libc
# Explicit bytecode cross-compilation fallback, with all 8 prebuilt Rust runtimes:
bun run build:binary --compiler bytecode --runtime-dir .mango/runtime-prebuilt
```

The native build compiles the hub with Bun AOT, runtime trimming, production minification,
ESM and external source maps. It embeds the frontend in `.mango/out/<platform>/mangostudio`
and places the cargo-built `mangostudio-runtime` beside it. A foreign `--platform` fails
before frontend or runtime work, even with `--runtime-dir`.

`--runtime-dir <dir>` provides `<dir>/<platform>/mangostudio-runtime[.exe]`; otherwise cargo
builds the host runtime locally. Cross-compilation requires both `--compiler bytecode`
and a prebuilt runtime for each requested target. Without `--platform`, bytecode mode
selects all 8 targets. See [releasing.md](../reference/releasing.md#how-the-runtime-binary-is-built).

For a prepared frontend, `--reuse-frontend` requires `apps/frontend/dist/build-info.json`
from the same clean HEAD and build mode, with `gitDirty: false`. It preserves the original
build time and regenerates absolute embed paths on the current host.

## Platform Targets

| Platform           | Arch   | Variant       |
| ------------------ | ------ | ------------- |
| `linux-x64`        | x86_64 | glibc         |
| `linux-x64-musl`   | x86_64 | musl (Alpine) |
| `linux-arm64`      | ARM64  | glibc         |
| `linux-arm64-musl` | ARM64  | musl (Alpine) |
| `windows-x64`      | x86_64 | —             |
| `windows-arm64`    | ARM64  | —             |
| `darwin-x64`       | x86_64 | —             |
| `darwin-arm64`     | ARM64  | —             |

## Binary Layout

```
.mango/out/linux-x64/
  ├── mangostudio          # Bun-compiled hub (frontend embedded)
  ├── mangostudio-runtime  # cargo-built runtime; launched as Local
  ├── run.sh               # Startup helper script
  └── README.md            # Platform notes
```

The binary serves the embedded frontend SPA. API routes are served under `/api/` and SPA routes fallback to `index.html`.

The two binaries are one unit: the hub launches `mangostudio-runtime` from beside its own
executable, and the protocol handshake refuses a runtime whose version differs. Keep them
together when copying a build, and upgrade both at once.

## Runtime Binary Requirements

The runtime is a native Rust binary with no interpreter or shared runtime to install:

- **Linux glibc** (`linux-x64`, `linux-arm64`): glibc 2.17 or newer, the same floor as the hub.
- **Linux musl** (`*-musl`): the runtime is statically linked and needs no extra packages. The
  hub is a Bun-compiled binary that links `libstdc++` dynamically, so a bare Alpine needs
  `apk add libstdc++` before running the hub from a matching `*-musl` archive.
  Use [manual extraction](#manual-binary-deploy); latest stable `v0.1.1` has no
  installer-script assets (checked 2026-10-22).
- **Windows**: the MSVC C runtime is linked statically, so no Visual C++ Redistributable is
  needed.
- **macOS**: one binary per architecture (`darwin-x64`, `darwin-arm64`).

`mangostudio-runtime --version` prints the bare release version; `mangostudio doctor` and
WSL/SSH provisioning compare it with the hub's. Every release asset, raw runtime binaries
included, is listed in `SHA256SUMS`, and `SHA256SUMS` carries a build provenance attestation:

```bash
gh attestation verify SHA256SUMS --repo juliopolycarpo/mangostudio
```

See [releasing.md](../reference/releasing.md#how-the-runtime-binary-is-built) for how each
target is built and checked.

## Configuration

### A file the hub cannot use

The hub does not start on a `config.toml` it cannot read or parse, and the same goes for the `.env`
beside it that it cannot read. The error names the file, the line and the reason. A missing file is
fine. A wrong type also stops the start for the keys that decide who gets in, where the hub listens
and which database it opens: everything under `[security]`, `server.host`, `server.port`,
`database.path`, `auth.secret`, `auth.url` and `terminal.enabled`. For any other key the hub uses the
default and warns in the start output and in `mangostudio doctor`. Unknown keys are accepted.

While the file cannot be loaded:

- `serve`, `restart`, `upgrade`, `setup`, `backup`, `env`, `library`, `service install`, `start` and
  `restart`, and `reset-password` with no hub running, refuse.
- `doctor`, `status`, `logs`, `stop`, `killserver`, `open`, `version`, `help`, `service status`,
  `stop` and `uninstall` still work.
- `upgrade --rollback` installs the previous version and does not restart the hub.
- A hub that is already running keeps the values it loaded. It does not write to the file, and it
  refuses to restart itself or install the service from the machine page.

### Paths

`~` is the home folder of the user that runs the hub. The standalone binary resolves a relative
path against the folder of `config.toml`; a source checkout resolves it against the repository root.
Earlier versions resolved it against `/` in the binary and did not expand `~`. When only that old
location holds the data, the hub keeps using it and says so at start.

### Accounts

An account can run commands on the hub's machine as the hub's OS user, so a hub does not take
new ones from everyone who can reach it. The first account can always be created. After that,
sign-up is closed: the sign-in page says so and the API answers 403 with the code
`SIGN_UP_CLOSED`. Accounts that already exist are not affected.

**Breaking default:** earlier versions admitted anyone. To let more people create an account, open
sign-up with `ALLOW_SIGN_UP=true` (environment or `.env`) or in config.toml, and restart the hub:

```toml
[security]
allowSignUp = true
```

Turn it off again once they have signed up.

Someone who forgot their password gets back in with
[`mangostudio reset-password`](../reference/cli.md#reset-password) on the hub's machine.

A hub that listens beyond loopback and has no account prints a warning when it starts, because
whoever opens it first gets the first account. Create yours before you expose the hub: start it
once on `localhost`, sign up, then restart it with the public host.

#### Deleting a chat or an account

A deletion removes the rows first, then the files that only they named: attachments, generated
images that nothing else references, and the copies kept for undoing changes. The hub stores those
names together with the deletion, so a hub that stops in between removes the files when it starts. A
file it cannot remove, such as one another program holds open, is tried again at the next deletion
or start, and the log says `not_removed_yet`.

#### Deleting an account

Settings > Account deletes the account after asking for its password. The hub stops what the
account has running and removes its chats, generated images, attachments, checkpoints, settings,
sessions, API keys, stored provider keys (keychain, config.toml and `.env`) and machines with their
pairings. Nothing new starts for the account meanwhile, and the hub waits for requests it was
already handling, such as a connector being added; if one does not finish in 20 seconds the account
stays, and you can delete it again.

When a stored key cannot be removed, for example because the keychain is locked, the hub says so and
keeps the account; delete it again once that is fixed. Connectors it removed before that stay
removed. The hub does not record whether an MCP server or a machine has secrets in the keychain. If the keychain
does not answer, as on a machine that has none, the account is deleted, and the hub keeps the names
of those entries and tries to remove them each time it starts.

After a crash the account is either still there, and can be deleted again, or gone, and the hub
removes what is left when it starts.

The text of a deleted row stays in a database file until something is written over it. So after the
deletion the hub writes over it, together with what chats deleted earlier left there. Up to 128 MB
of data that takes one step, and nobody is served for its length: about 1.3 seconds at 100 MB on an
SSD. In a larger database the hub writes over the free space a megabyte at a time and serves
requests in between: under 2 seconds for an account of 100 MB in a database of 1 GB. Fragments of
deleted messages can then remain between the rows of other accounts. To remove those too, stop the
hub and run `sqlite3 ~/.mango/database.sqlite VACUUM`: about 12 seconds per GB, with as much free
disk space as the database takes. If the hub stops before it is done, it goes on when it starts.

These stay:

- Repositories, worktrees and library files, with the hub's backups of library files.
- The runtime on other machines. It is refused when it dials in again. To remove it, delete the
  environment with the option to remove the runtime before you delete the account.
- Connectors shared by the whole hub: keys in config.toml or `.env` that nobody added in the browser.
- Images sent through the older `POST /upload`, because the hub does not record who sent them.
- Vendor CLI logins, which belong to the operating system account.
- Backups you made earlier, and any other copy of the database file, such as a snapshot of the disk.
  The hub also does not overwrite the disk blocks of files it removes.
- The log files of the hub.
- The copies in `database-copies`, saved before updates, while the hub has other accounts: they need
  them to go back to an older version. Later updates push these copies out. Deleting the last account
  deletes them, and with them the way back.

When the last account is deleted, sign-up opens again only on a hub that nothing but its own machine
reaches. It stays closed when the hub listens beyond loopback, when `auth.url`, `publicUrl` or an
allowed origin is not a loopback address, when `trustProxy` is on, and for any request that carries a
proxy header or asks for another host name. The next account could run commands on the machine, and
nobody may be watching. Start the hub with `ALLOW_SIGN_UP=true` to create an account there. The hub
cannot see a proxy that is configured nowhere and adds no header, so set `auth.url` behind a proxy.

### Listen-default upgrade notice

**Breaking default:** an unconfigured hub now binds `localhost` in foreground and
detached mode. Installations that relied on implicit LAN access must opt in with
`mangostudio serve 0.0.0.0` (or `serve lan`), `API_HOST=0.0.0.0`, or
`[server] host = "0.0.0.0"` in config.toml. A CLI host wins over `API_HOST`;
process environment wins over the `.env` beside config.toml, then TOML, then the
default. Explicit hosts keep their behavior.

Both Docker variants set `MANGOSTUDIO_DEFAULT_API_HOST=0.0.0.0` so published
ports remain reachable by default. This process-only fallback is below an explicit
CLI host, `API_HOST` (process or adjacent `.env`), and a mounted TOML host. Authentication, TLS
termination and allowed browser origins still need their normal configuration.
The all-interface example below is an explicit remote-access opt-in.

Production configuration uses `~/.mango/config.toml` and `~/.mango/.env` for the process user:

```toml
[server]
host = "0.0.0.0"
port = 3001
# How peers outside this process reach the hub, which is a different question
# from how it binds. Required for paired WebSocket runtimes: the pairing card
# has no other way to print the address they dial, and a request header would
# be a spoofable guess. Env override: PUBLIC_URL. Direct URL environments do
# not need this — the hub dials the runtime's baseUrl instead.
publicUrl = "https://your-domain.com"
# Only for a split deployment, where the frontend bundle is served from a
# different origin than this API. Added to the server's own origins, never
# substituted for them. Each entry must be a bare scheme://host[:port] — a path,
# a trailing slash, or an explicit default port fails at startup, because every
# gate compares the browser's Origin header by exact string. Env override:
# ALLOWED_ORIGINS (comma-separated), which replaces this list.
allowedOrigins = ["https://studio.example.com"]

[database]
path = "/var/lib/mangostudio/database.sqlite"

[uploads]
dir = "/var/lib/mangostudio/uploads"

[images]
dir = "/var/lib/mangostudio/images"

[agents]
dir = "/var/lib/mangostudio/agents"

[auth]
# The output of: openssl rand -base64 32
secret = "<random secret>"
url = "https://your-domain.com"
```

**Required for production:**

- Set `auth.secret` to a strong random string (32+ characters).
- Set `auth.url` to your public-facing URL.
- Give the hub a host name of its own. It cannot be served below a path such as
  `https://example.com/mango`, and refuses to start with such an `auth.url`.
- Use a reverse proxy for TLS termination.
- Create your account before the hub is reachable by others ([Accounts](#accounts)).

## Database

The SQLite database defaults to `~/.mango/database.sqlite`. For production, configure a persistent path:

```toml
[database]
path = "/var/lib/mangostudio/database.sqlite"
```

SQLite with WAL mode is suitable for single-server deployments. The database file should be backed up regularly.

The hub runs the database in WAL mode and, once its migrations have finished, lowers `PRAGMA synchronous`
from `FULL` to `NORMAL`. At `NORMAL` a commit is appended to the write-ahead log without an fsync, and
the log is synced when SQLite checkpoints it into the main file. If the file system does not give the
hub WAL mode, it keeps `FULL` and logs `synchronous_kept_full`.

Every connection starts at `FULL`: the hub sets it explicitly after switching to WAL. macOS links Apple's
SQLite, whose WAL default is `NORMAL`, so a connection that opens a WAL file there would otherwise run its
migrations below `FULL`. The pending migrations apply as one transaction: a failed or interrupted
upgrade leaves the schema and its migration records as they were, and a successful one costs a single
fsync.

On macOS, `fsync` reaches only the drive's cache. `F_FULLFSYNC` reaches stable storage, and SQLite uses it
for ordinary syncs only when `PRAGMA fullfsync` is on; Apple's build already uses it for checkpoints
(`checkpoint_fullfsync` defaults to on). After the migrations the hub sets `fullfsync = 1` on macOS, so the
always-synced writes below survive a power loss and not only an operating-system crash. Commits at `NORMAL`
do not sync, so ordinary writes pay nothing; each always-synced commit does, once per tool call that is not
a plain read. On a GitHub-hosted macOS runner (a virtual disk) the median `FULL` commit took 1.1 to 1.3 ms
with the flag and 0.1 to 0.2 ms without, in three runs of 290 commits. A physical drive's flush time
differs. Migrations keep the plain `fsync`.

What a failure costs depends on what failed:

- **The hub crashes or is killed.** Nothing is lost: the operating system still holds the written pages.
- **Power loss or an operating-system crash.** Any commit from roughly the last 30 seconds (the
  operating system's writeback interval) can be lost, unless it is one of the writes below. That is the
  tail of a streaming reply (the next start marks that turn interrupted), recent sign-ins (those users
  sign in again), settings changes and other ordinary edits. The database stays consistent, because
  SQLite never applies half a commit.
- **Always synced (`FULL`).** Two kinds of write commit at `FULL`, and an fsync of the log also persists
  every commit before it:
  - Tool side-effect markers: the checkpoint that records a tool call as running (any tool that is not
    a plain read), each finished generated image, the receipt written before an external-agent turn is
    submitted, and the result of a standalone image generation. The hub waits for that checkpoint
    before it starts the tool, so a crash or a power loss cannot leave a call that ran recorded as not
    started. If the checkpoint cannot be written, the tool does not start and the model receives an
    error. This covers image generation too. A call cancelled while its marker is being written does
    not start and is normally stored as `cancelled`; if the hub crashes before that is saved,
    recovery finds the `running` marker and reads the outcome as unknown. This costs one fsync per
    such call.
  - Revocations: replacing or revoking a runtime pairing token, revoking an API key, and the auth
    requests that delete or rotate a credential (sign-out, revoking one or all sessions, changing or
    resetting a password, updating or deleting an API key). Sign-in, sign-up and session reads stay at
    `NORMAL`. A credential you were told is gone does not come back.

Migrations run at `FULL`, before the connection is lowered, so they keep the same durability as before
this change and the window in which a power loss can interrupt an upgrade is no larger than it was.

### Who can read the data

On Linux and macOS the hub makes `~/.mango` and the folders for uploads, images and undo copies with
mode 0700, and the files in them, the database, `config.toml` and `.env` with 0600. Only the
account that runs the hub can read them. On Windows the access list of the profile folder applies.

Older versions let every account of the machine read them. At each start the hub removes the access
of others from those folders, also when they are configured outside `~/.mango`, and from the
database, `config.toml` and `.env`. It does not touch links, or files that another account owns. The
access of the group stays, in case you gave it to a backup account. New files are closed to the
group all the same, so let such an account run `mangostudio backup` as the hub's user, or copy the
data as root.

With a host folder mounted at `/data`, the container's user owns the data. Read it on the host as
root, or through `docker exec`.

A disk without permissions, such as exFAT and some network shares, keeps the access its mount
options give. The hub starts anyway. When the disk refuses the change, the log has a
`still_open_to_other_accounts` line with the paths.

The runtime treats `audit.log` and the logs of installs the same way on every machine.

## Reverse Proxy

### nginx

```nginx
# Outside the server block, in the http context. A file in conf.d/ is already there.
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 443 ssl;
    server_name your-domain.com;

    ssl_certificate /etc/ssl/certs/your-cert.pem;
    ssl_certificate_key /etc/ssl/private/your-key.pem;

    # Compress the frontend bundle and JSON. text/html is always included once
    # gzip is on; text/event-stream is left out, so SSE stays uncompressed.
    gzip on;
    gzip_vary on;
    gzip_types text/css text/javascript application/javascript application/json image/svg+xml;

    # nginx refuses more than 1 MB by default. Attachments go up to 20 MB.
    client_max_body_size 25m;

    location / {
        proxy_pass http://127.0.0.1:3001;
        proxy_http_version 1.1;
        proxy_set_header Host $host;

        # The app, its terminals and paired runtimes use WebSockets.
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;

        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        # Required for SSE streaming. The timeout also covers a quiet WebSocket.
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 3600s;
    }
}
```

### Caddy

```
your-domain.com {
    # Compress the frontend bundle and JSON. The list is explicit because the
    # default one matches text/*, which also compresses SSE (text/event-stream)
    # once an event is larger than 512 bytes.
    encode zstd gzip {
        match {
            header Content-Type text/html*
            header Content-Type text/css*
            header Content-Type text/javascript*
            header Content-Type application/javascript*
            header Content-Type application/json*
            header Content-Type image/svg+xml*
        }
    }
    reverse_proxy 127.0.0.1:3001
}
```

### Compression

The hub serves the frontend bundle uncompressed and leaves compression to the proxy. Both
examples above compress it: the main JavaScript file drops from about 1.8 MB to about 0.6 MB
on the wire, which matters for remote access (a browser on the same machine gains little).
Fonts and images are already compressed and are not listed.

SSE responses (`text/event-stream`) are deliberately left uncompressed, so each event reaches
the browser as soon as the hub sends it. If you extend either list, keep `text/event-stream`
out of it, and keep `proxy_buffering off` in nginx.

If another proxy, load balancer or CDN sits in front of nginx and adds a `Via` request header,
nginx treats the request as proxied and skips gzip by default. Add `gzip_proxied any;` beside
`gzip on;` in that setup.

To check a deployment, request a hashed asset from the page with a `GET` and read the headers
(`curl -I` sends `HEAD`, and a proxy usually does not compress a header-only response, so it can
print no `Content-Encoding` even when the `GET` is compressed):

```bash
curl -sS -o /dev/null -D - -H 'Accept-Encoding: gzip' \
  https://your-domain.com/assets/main-<hash>.js | grep -i '^content-encoding:'
```

A compressed response prints its `Content-Encoding: gzip` header (the case varies by proxy).
No output (and `grep` exiting with 1) means the proxy sent the file uncompressed. To check
Caddy's zstd path, send `Accept-Encoding: zstd` instead and expect `zstd`.

### Trusting proxy headers

Behind a reverse proxy (including Docker behind nginx/Caddy/a load balancer) the
socket peer is the proxy, not the client, so by default every caller collapses
to one rate-limit counter. Set `TRUST_PROXY=true` (env) or `trustProxy = true`
under `[security]` in `config.toml` so the hub takes the client's address
from the `X-Forwarded-For` header the proxy sets.

The same setting decides the local-surface guard that gates environment installs
and the machine actions (`/api/machine/restart`, `/api/machine/service`,
`/api/machine/logs`). That guard asks whether the browser is at this machine's
keyboard, and the socket peer cannot answer it behind a proxy — every caller
arrives from loopback. With `TRUST_PROXY=true` the forwarded client answers
instead, so a remote signed-in session is correctly refused.

The hub reads the **last** entry of `X-Forwarded-For`, for the guard and for every
limit. nginx's `$proxy_add_x_forwarded_for` _appends_ the address it saw to whatever
the caller sent, so the last entry is the one your proxy wrote. The entries before it
are the caller's own claim: a remote browser can put `X-Forwarded-For: 127.0.0.1` on a
request, and a client that could pick its address would never reach a limit. Caddy
drops the caller's list and sends one entry, unless the caller is in its
`trusted_proxies`. The hub does not read `X-Real-IP` or `CF-Connecting-IP`, because a
caller can send those too.

Every limit counts an IPv6 client by its /64 network, because one client usually has all
of its addresses. Sign-in and sign-up allow three attempts in ten seconds. Where the hub
sees one address for everybody, everybody shares those attempts, and anyone can
lock the others out for as long as they keep trying. That is the case behind a
proxy without `TRUST_PROXY=true`, behind a proxy that sets no
`X-Forwarded-For`, and in a container whose network rewrites the source address
(Docker Desktop and rootless Docker).

> **Only enable this behind a proxy that actually sets those headers.** With
> direct internet exposure, or behind something that forwards a caller's
> `X-Forwarded-For` verbatim without appending to it, a trusted header lets any
> client spoof its IP — evading rate limiting, and passing the local-surface
> guard.

#### When a CDN sits in front of the proxy

The last entry is then the address of the CDN's server, so everybody who comes through
one server shares its limits. Tell your proxy which addresses are the CDN's, and it
passes on the client's. List only the ranges the CDN publishes: whoever connects from
a trusted range chooses the address the hub sees.

In nginx, `$proxy_add_x_forwarded_for` appends the corrected address by itself:

```nginx
# In the server block, one line per range of the CDN.
set_real_ip_from 203.0.113.0/24;
real_ip_header X-Forwarded-For;
real_ip_recursive on;
```

In Caddy, `trusted_proxies` alone still ends the list with the CDN's address, so also
replace the header:

```caddyfile
{
    servers {
        trusted_proxies static 203.0.113.0/24
        trusted_proxies_strict
    }
}

chat.example.com {
    reverse_proxy 127.0.0.1:3001 {
        header_up X-Forwarded-For {client_ip}
    }
}
```

The same applies to two proxies of your own in a row: the inner one, which talks to the
hub, needs the outer one's address.

#### When the proxy sets no forwarded header

A proxy that forwards without `X-Forwarded-For` — an nginx `location` block with
no `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;` — leaves the
guard with only the socket peer to read, and that peer is the proxy, on
loopback. Every remote browser then passes a check that means "at this machine's
keyboard".

`ALLOW_DIRECT_LOOPBACK` (env) or `allowDirectLoopback` under `[security]`
decides what happens there. It defaults to `true`: an unforwarded request is
judged by its socket peer, exactly as it was before `TRUST_PROXY` was set, so a
browser that reaches the hub directly — bypassing the proxy on `localhost:3001`
— keeps the machine page and its installs.

```toml
[security]
trustProxy = true
allowDirectLoopback = false
```

Set it to `false` when the proxy in front of this hub does not set
`X-Forwarded-For` and you cannot change that. An unforwarded request is then
refused as `client-unverified` rather than accepted as local — a distinct reason
from `client-not-loopback`, so the page says the address could not be
established instead of claiming the caller is somewhere else. Direct requests to
the hub's own port are refused with it, and the CLI (`mangostudio restart`,
`mangostudio service install`) remains the way in.

## Systemd Service

A system unit for a server, with the binaries of [Manual binary deploy](#manual-binary-deploy) in
`/opt/mangostudio`. For a hub under your own account, `mangostudio service install` writes a user
unit instead. Create the account the hub runs as:

```bash
sudo useradd --system --create-home --home-dir /var/lib/mangostudio --shell /usr/sbin/nologin mangostudio
sudo install -d -o mangostudio -g mangostudio -m 0700 /var/lib/mangostudio/.mango
```

Give it an auth secret, once. A unit has no terminal to generate one in, so without it the hub
exits at once:

```bash
echo "BETTER_AUTH_SECRET=$(openssl rand -base64 32)" |
  sudo -u mangostudio tee /var/lib/mangostudio/.mango/.env > /dev/null
```

The hub reads `/var/lib/mangostudio/.mango/config.toml` and `.env`. Save the unit as
`/etc/systemd/system/mangostudio.service`:

```ini
[Unit]
Description=MangoStudio
After=network.target

[Service]
Type=simple
User=mangostudio
WorkingDirectory=/opt/mangostudio
ExecStart=/opt/mangostudio/mangostudio serve
Restart=on-failure
RestartSec=5
Environment="HOME=/var/lib/mangostudio"

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now mangostudio
```

### Upgrade a manual install

`mangostudio upgrade` does not replace binaries that were extracted by hand. Verify the new archive as
above, then:

```bash
sudo systemctl stop mangostudio
sudo tar -xzf "mangostudio-${VERSION}-${PLATFORM}.tar.gz" -C /opt/mangostudio
sudo systemctl start mangostudio
```

To roll back, do the same with the older archive. A new version can change the database when it
starts, and an older one cannot open the changed database: put back the copy from before the change
first, as in [Database copies made before an update](backup.md#database-copies-made-before-an-update).

## Smoke Testing

Validate the binary before deployment:

```bash
PLATFORM=linux-x64 bun run scripts/test-build.ts
```

The rebuild requires a matching host OS, architecture and libc. For a manifest-backed
prebuilt target, `SKIP_BUILD=1` also requires `SOURCE_SHA` and `DISTRIBUTION_CHANNEL`.
Foreign targets receive layout and checksum checks; behavior checks run only when the
host can execute the target.

This verifies executable targets:

- Binary exists and is executable.
- Frontend assets are present (`index.html`, JS, CSS).
- Health endpoint responds (`GET /api/health`).
- SPA fallback serves `index.html` for non-API routes.
- API routes are not intercepted by SPA fallback.
- Auth routes return expected responses.
