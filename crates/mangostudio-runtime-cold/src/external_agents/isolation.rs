//! Identity-isolation attestation for this runtime's credential home.
//!
//! Hosting external agents rests on the vendor owning authentication, which is
//! only sound when the vendor credentials this process would use belong to
//! the MangoStudio user whose turn runs. This module reports what it can
//! **establish** and nothing more: there is no "assume yes" branch, no
//! configuration flag and no operator override that fabricates proof. Absence
//! is the default, and the hub maps it to `isolation-unproven`.
//!
//! A runtime process only ever reports `os-account` or `container`.
//! `single-user-host` is a claim about the *hub* serving one user, which only
//! the hub's in-process connector can make.
//!
//! Every digest built here is keyed by the credential home's
//! [`host_secret`](super::host_secret): the fingerprint is an HMAC of the home's
//! identity, never a bare hash of guessable material. Runtimes that share a
//! credential home share the secret, so they still report one value for it;
//! another host reports a different one. Without a usable secret nothing is
//! attested and no fingerprint is sent.
//!
//! # Hub withdrawal
//!
//! The hub may answer the handshake with `externalAgentIsolation:
//! "withdrawn"`. The hello manifest built here is sent before the peer's
//! hello arrives, so it cannot react; the hub strips the attestation on its
//! side (`applyHubIsolationClaim` in `apps/api/.../hub-session.ts`). The
//! per-call surface, `runtime.health`'s `externalAgents` subtree, reads the
//! peer's hello on every call and omits the attestation once it is withdrawn
//! (see `external_agents::hub_withdrew_isolation`).

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use super::host_secret::{HostSecret, host_secret_dir, load_or_create};
use super::port::AccountKey;
use mangostudio_runtime_contract::manifest::{ExternalIdentityIsolation, IdentityIsolationMethod};

/// Vendor credential locations relative to the credential home.
const VENDOR_CREDENTIAL_PATHS: [&str; 8] = [
    ".claude",
    ".claude.json",
    ".codex",
    ".cursor",
    // Antigravity CLI keeps its sign-in in the OS keyring, or under
    // `.gemini/antigravity-cli/` where no keyring is available (a container).
    ".gemini",
    ".config/claude",
    ".config/codex",
    ".config/cursor",
];

/// Variables that relocate a vendor's own credential home.
const VENDOR_HOME_VARIABLES: [&str; 2] = ["CLAUDE_CONFIG_DIR", "CODEX_HOME"];

/// Vendor subdirectories guarded under `$XDG_CONFIG_HOME`. The base itself is
/// not guarded: a config volume without vendor directories exposes nothing.
const XDG_VENDOR_SUBDIRECTORIES: [&str; 3] = ["claude", "codex", "cursor"];

/// Sign-in files, and the one subdirectory holding such a file, inside a vendor directory. Each
/// can be a symlink of its own. Other entries are not followed: a `skills` or settings link into a
/// mounted workspace shares no sign-in.
const VENDOR_SIGN_IN_ENTRIES: [&str; 5] = [
    ".credentials.json",
    "auth.json",
    "cli-config.json",
    "antigravity-cli",
    "antigravity-cli/antigravity-oauth-token",
];

/// Domain prefix separating [`host_local_digest_key`] from the published
/// fingerprint: one is key material, the other leaves the machine.
const HOST_DIGEST_KEY_DOMAIN: &str = "mangostudio/host-digest-key\0";

/// Domain prefix of the published `credentialHomeFingerprint`.
const CREDENTIAL_HOME_FINGERPRINT_DOMAIN: &str = "mangostudio/credential-home-fingerprint\0";

/// Leads every published fingerprint, naming the construction.
const FINGERPRINT_PREFIX: &str = "hmac-sha256:";

/// The attestation this process can make about the live machine.
///
/// Reads the home through [`mangostudio_runtime_core::runtime_home::home_dir`] and the
/// environment through the existing probing snapshot, so no new environment
/// read site exists. Blocking: it stats the home, reads `/proc` and, on first
/// use, creates the host secret. `None` when the secret cannot be had.
///
/// # Example
///
/// ```ignore
/// let isolation = detect_external_agent_isolation();
/// manifest.identity_isolation = isolation;
/// ```
pub fn detect_external_agent_isolation() -> Option<ExternalIdentityIsolation> {
    let home = mangostudio_runtime_core::runtime_home::home_dir().ok()?;
    let secret = load_or_create(&host_secret_dir(&home)).ok()?;
    let env = crate::probing::host::build_runtime_path_env(None).env;
    resolve_external_agent_isolation(
        &home,
        &secret,
        is_containerized(),
        read_mount_info().as_deref(),
        &env,
    )
}

/// Chooses the attestation by what this machine is: container first, because
/// a container is also an OS account and the container check is the stricter
/// one. `KUBERNETES_SERVICE_HOST` counts as a container too: a containerd pod
/// with a private cgroup namespace shows none of the filesystem signs. Only on
/// Linux, where pods run: elsewhere the variable is left over from a cluster
/// tool, and no mount table could ever answer the stricter check.
/// Never returns `single-user-host`.
///
/// # Example
///
/// ```ignore
/// let isolation = resolve_external_agent_isolation(&home, &secret, false, None, &env);
/// ```
pub(crate) fn resolve_external_agent_isolation(
    home: &Path,
    secret: &HostSecret,
    containerized: bool,
    mount_info: Option<&str>,
    env: &HashMap<String, String>,
) -> Option<ExternalIdentityIsolation> {
    let in_pod = cfg!(target_os = "linux") && non_empty(env, "KUBERNETES_SERVICE_HOST").is_some();
    if containerized || in_pod {
        return container_isolation(home, secret, mount_info, env);
    }
    os_account_isolation(home, secret)
}

/// Attests that this process runs as its own OS account with a readable
/// credential home. `None` when the home cannot be resolved or statted.
///
/// # Example
///
/// ```ignore
/// let isolation = os_account_isolation(Path::new("/home/ada"), &secret);
/// ```
pub(crate) fn os_account_isolation(
    home: &Path,
    secret: &HostSecret,
) -> Option<ExternalIdentityIsolation> {
    attestation(IdentityIsolationMethod::OsAccount, home, secret)
}

/// Attests a per-user container whose isolation is intact. `None` when the
/// mount table is unavailable or exposes a vendor credential path.
///
/// # Example
///
/// ```ignore
/// let isolation = container_isolation(&home, &secret, Some(&mountinfo), &env);
/// ```
pub(crate) fn container_isolation(
    home: &Path,
    secret: &HostSecret,
    mount_info: Option<&str>,
    env: &HashMap<String, String>,
) -> Option<ExternalIdentityIsolation> {
    let mount_info = mount_info?;
    if has_vendor_credential_mount(home, mount_info, env) {
        return None;
    }
    attestation(IdentityIsolationMethod::Container, home, secret)
}

/// True when a mount point in `mount_info` exposes a vendor credential path.
///
/// A mount at or under a vendor path refuses (one credential file is enough).
/// A mount at or above the credential home or a vendor path refuses (an
/// ancestor brings them along), except `/`, which every container has as its
/// own rootfs. Each vendor path counts as written and as resolved, because the
/// mount table names the target of a `~/.claude` symlink, never the link. A link
/// that cannot be followed refuses: nothing shows where it leads. An
/// unresolvable home yields `false`; the caller's attestation then fails on the
/// same home anyway. Paths compare as `/`-separated strings:
/// mountinfo is Linux-only.
///
/// # Example
///
/// ```ignore
/// assert!(has_vendor_credential_mount(&home, "36 35 0:32 / /home/ada/.claude rw - ext4 x rw", &env));
/// ```
pub(crate) fn has_vendor_credential_mount(
    home: &Path,
    mount_info: &str,
    env: &HashMap<String, String>,
) -> bool {
    let Some(home) = realpath(home) else {
        return false;
    };
    let Some(vendor_paths) = vendor_credential_paths(&home, env) else {
        return true;
    };
    let mut ancestor_targets = vec![home];
    ancestor_targets.extend(vendor_paths.iter().cloned());

    mount_info
        .split('\n')
        .filter_map(|line| line.split(' ').nth(4))
        .map(decode_mount_point)
        .filter(|mount_point| mount_point != "/")
        .any(|mount_point| {
            vendor_paths
                .iter()
                .any(|path| is_at_or_under(&mount_point, path))
                || ancestor_targets
                    .iter()
                    .any(|path| is_at_or_under(path, &mount_point))
        })
}

/// A key for digests that must not be reproducible off this machine: hex
/// `HMAC-SHA256(secret, "mangostudio/host-digest-key\0" + identity)`. Callers
/// must degrade rather than fall back to an unkeyed digest when it is `None`.
///
/// # Example
///
/// ```ignore
/// let key = host_local_digest_key(&home, &secret).expect("readable home");
/// ```
pub(crate) fn host_local_digest_key(home: &Path, secret: &HostSecret) -> Option<String> {
    host_identity(home).map(|identity| digest_key_for(secret, &identity))
}

/// The Codex account-fingerprint key for this machine, from the live home.
///
/// Reads the home through [`mangostudio_runtime_core::runtime_home::home_dir`], as
/// [`detect_external_agent_isolation`] does. `None` when the home cannot be
/// read or the host secret cannot be had, and then no fingerprint is sent at
/// all. Blocking: it stats the home and, on first use, creates the secret.
///
/// # Example
///
/// ```ignore
/// let key = detect_account_fingerprint_key();
/// ```
pub(crate) fn detect_account_fingerprint_key() -> Option<AccountKey> {
    let home = mangostudio_runtime_core::runtime_home::home_dir().ok()?;
    let secret = load_or_create(&host_secret_dir(&home)).ok()?;
    account_fingerprint_key(host_local_digest_key(&home, &secret)?)
}

/// The account key for a [`host_local_digest_key`]: the hex text's own bytes,
/// not the bytes it decodes to. Continuations saved by older installs hold
/// fingerprints keyed that way, and a new one must equal them.
/// Takes the fresh digest's buffer so the adapter adds no intermediate copy.
///
/// # Example
///
/// ```ignore
/// let key = account_fingerprint_key(host_local_digest_key(&home, &secret)?)?;
/// ```
pub(crate) fn account_fingerprint_key(digest_key: String) -> Option<AccountKey> {
    AccountKey::new(digest_key.into_bytes())
}

fn attestation(
    method: IdentityIsolationMethod,
    home: &Path,
    secret: &HostSecret,
) -> Option<ExternalIdentityIsolation> {
    let identity = host_identity(home)?;
    Some(ExternalIdentityIsolation {
        method,
        credential_home_fingerprint: fingerprint_for(secret, &identity),
    })
}

fn fingerprint_for(secret: &HostSecret, identity: &str) -> String {
    format!(
        "{FINGERPRINT_PREFIX}{}",
        secret.hmac_hex(CREDENTIAL_HOME_FINGERPRINT_DOMAIN, identity)
    )
}

fn digest_key_for(secret: &HostSecret, identity: &str) -> String {
    secret.hmac_hex(HOST_DIGEST_KEY_DOMAIN, identity)
}

/// The unpublished material every digest is built from. Not domain-separated
/// by method, so one shared account collides across methods at the hub.
fn host_identity(home: &Path) -> Option<String> {
    let home = realpath(home)?;
    let (dev, ino) = stat_identity(Path::new(&home))?;
    Some(identity_string(
        mangostudio_runtime_core::platform::node_platform(),
        current_uid(),
        &home,
        dev,
        ino,
    ))
}

/// `[platform, uid | "no-uid", home, dev, ino].join("\0")`. `dev` and `ino` go
/// through `f64` and keep the digits a JavaScript `String(number)` printed in
/// the TypeScript runtime, so a credential home keeps the identity it had
/// before that runtime was retired: a value above 2^53 is rounded, and Rust's
/// shortest round-trip `f64` display prints the same digits as JavaScript for
/// integers below 1e21.
fn identity_string(platform: &str, uid: Option<u32>, home: &str, dev: u64, ino: u64) -> String {
    let uid = uid.map_or_else(|| "no-uid".to_owned(), |uid| uid.to_string());
    #[expect(
        clippy::cast_precision_loss,
        reason = "matches the JavaScript number the TypeScript runtime formats"
    )]
    let (dev, ino) = (dev as f64, ino as f64);
    format!("{platform}\0{uid}\0{home}\0{dev}\0{ino}")
}

#[cfg(unix)]
fn current_uid() -> Option<u32> {
    Some(nix::unistd::getuid().as_raw())
}

#[cfg(not(unix))]
fn current_uid() -> Option<u32> {
    None
}

/// Device and inode of the directory at `path`. On Windows this is the volume
/// serial and 64-bit file index from [`mangostudio_runtime_core::file_identity`], which is what
/// Bun's `statSync` reports as `dev` and `ino`.
fn stat_identity(path: &Path) -> Option<(u64, u64)> {
    let file = mangostudio_runtime_core::file_identity::open_for_identity(path).ok()?;
    let metadata = file.metadata().ok()?;
    let identity =
        mangostudio_runtime_core::file_identity::object_identity(&file, &metadata).ok()?;
    Some((identity.device(), identity.inode()))
}

/// `realpathSync` stand-in: `canonicalize`, as a string.
///
/// On Windows the verbatim `\\?\` prefix `canonicalize` adds is removed so the
/// string reads like Bun's. Two known gaps remain there: Bun keeps 8.3 short
/// names and the caller's casing where `canonicalize` expands and normalizes
/// them, so a home reached through a short name fingerprints differently than
/// under the TypeScript runtime. The crate has no TS-compatible resolver to
/// reuse; Unix, where the attestation matters most, has no such gap.
fn realpath(path: &Path) -> Option<String> {
    let resolved = std::fs::canonicalize(path).ok()?;
    let resolved = resolved.to_string_lossy();
    Some(
        mangostudio_runtime_core::verbatim_path::simplify_verbatim(&resolved)
            .unwrap_or_else(|| resolved.into_owned()),
    )
}

/// Vendor directories (defaults under `home`, then relocations) and their sign-in entries, each
/// as written and as resolved. `None` when one is a symlink that cannot be followed.
fn vendor_credential_paths(home: &str, env: &HashMap<String, String>) -> Option<Vec<String>> {
    let mut written: Vec<String> = VENDOR_CREDENTIAL_PATHS
        .iter()
        .map(|relative| join(home, relative))
        .collect();
    written.extend(
        VENDOR_HOME_VARIABLES
            .iter()
            .filter_map(|variable| non_empty(env, variable))
            .map(str::to_owned),
    );
    if let Some(base) = non_empty(env, "XDG_CONFIG_HOME") {
        written.extend(
            XDG_VENDOR_SUBDIRECTORIES
                .iter()
                .map(|vendor| join(base, vendor)),
        );
    }
    let sign_in_entries: Vec<String> = written
        .iter()
        .flat_map(|vendor| VENDOR_SIGN_IN_ENTRIES.map(|entry| join(vendor, entry)))
        .collect();
    written.extend(sign_in_entries);

    let mut paths = Vec::with_capacity(written.len() * 2);
    for path in written {
        let target = Path::new(&path);
        for ancestor in target.ancestors() {
            if let Some(resolved) = realpath(ancestor) {
                // A path not created yet will appear wherever its nearest existing parent leads.
                let mut resolved = PathBuf::from(resolved);
                resolved.extend(target.strip_prefix(ancestor).into_iter().flatten());
                paths.push(resolved.to_string_lossy().into_owned());
                break;
            }
            if ancestor.is_symlink() {
                return None;
            }
        }
        paths.push(path);
    }
    Some(paths)
}

fn non_empty<'a>(env: &'a HashMap<String, String>, key: &str) -> Option<&'a str> {
    env.get(key)
        .map(String::as_str)
        .filter(|value| !value.is_empty())
}

fn join(base: &str, relative: &str) -> String {
    PathBuf::from(base)
        .join(relative)
        .to_string_lossy()
        .into_owned()
}

/// True when `candidate` is `parent` or sits underneath it.
fn is_at_or_under(candidate: &str, parent: &str) -> bool {
    if candidate == parent {
        return true;
    }
    if parent.ends_with('/') {
        return candidate.starts_with(parent);
    }
    candidate
        .strip_prefix(parent)
        .is_some_and(|rest| rest.starts_with('/'))
}

/// Decodes the octal escapes mountinfo uses for space, tab, newline and
/// backslash.
fn decode_mount_point(raw: &str) -> String {
    const ESCAPES: [(&str, char); 4] = [("040", ' '), ("011", '\t'), ("012", '\n'), ("134", '\\')];
    let mut decoded = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(index) = rest.find('\\') {
        decoded.push_str(&rest[..index]);
        let after = &rest[index + 1..];
        match ESCAPES.iter().find(|(code, _)| after.starts_with(code)) {
            Some((code, character)) => {
                decoded.push(*character);
                rest = &after[code.len()..];
            }
            None => {
                decoded.push('\\');
                rest = after;
            }
        }
    }
    decoded.push_str(rest);
    decoded
}

/// Docker's `/.dockerenv`, Podman's `/run/.containerenv`, or an engine name in
/// the cgroup path. Container proof reads `/proc/self/mountinfo`, which only
/// Linux has, so elsewhere this is always `false` and the runtime reports
/// `os-account` or nothing, never `container`.
#[cfg(target_os = "linux")]
fn is_containerized() -> bool {
    if Path::new("/.dockerenv").exists() || Path::new("/run/.containerenv").exists() {
        return true;
    }
    std::fs::read_to_string("/proc/self/cgroup").is_ok_and(|cgroup| cgroup_names_engine(&cgroup))
}

#[cfg(not(target_os = "linux"))]
fn is_containerized() -> bool {
    false
}

#[cfg_attr(
    all(not(target_os = "linux"), not(test)),
    expect(dead_code, reason = "cgroups are Linux-only")
)]
fn cgroup_names_engine(cgroup: &str) -> bool {
    ["docker", "containerd", "podman", "lxc", "kubepods"]
        .iter()
        .any(|engine| cgroup.contains(engine))
}

#[cfg(target_os = "linux")]
fn read_mount_info() -> Option<String> {
    std::fs::read_to_string("/proc/self/mountinfo").ok()
}

#[cfg(not(target_os = "linux"))]
fn read_mount_info() -> Option<String> {
    None
}

#[cfg(test)]
mod tests {
    //! Container cases are Unix-only: mountinfo paths are `/`-separated.

    use super::*;

    fn no_env() -> HashMap<String, String> {
        HashMap::new()
    }

    #[cfg(unix)]
    fn env_of(key: &str, value: &str) -> HashMap<String, String> {
        HashMap::from([(key.to_owned(), value.to_owned())])
    }

    /// One `/proc/self/mountinfo` line for a mount point, in the real layout.
    fn mount_line(mount_point: &str) -> String {
        format!("36 35 0:32 / {mount_point} rw,relatime shared:1 - ext4 /dev/sda1 rw")
    }

    fn absent_home() -> PathBuf {
        std::env::temp_dir().join("mangostudio-absent-credential-home")
    }

    fn real_home() -> PathBuf {
        mangostudio_runtime_core::runtime_home::home_dir()
            .expect("this test host has a home directory")
    }

    /// A fresh credential home, canonical so mount lines match its realpath.
    fn temp_home(prefix: &str) -> (crate::test_support::ScratchDir, String) {
        let dir = crate::test_support::scratch_dir(prefix);
        let path = realpath(dir.path()).expect("temp home resolves");
        (dir, path)
    }

    fn method_of(isolation: Option<&ExternalIdentityIsolation>) -> Option<IdentityIsolationMethod> {
        isolation.map(|isolation| isolation.method)
    }

    /// The secret of one test host. Tests that need a second host build their own.
    fn host_secret() -> HostSecret {
        HostSecret::from_bytes([1; crate::external_agents::host_secret::HOST_SECRET_LEN])
    }

    fn other_host_secret() -> HostSecret {
        HostSecret::from_bytes([2; crate::external_agents::host_secret::HOST_SECRET_LEN])
    }

    fn assert_fingerprint_shape(fingerprint: &str) {
        let digest = fingerprint.strip_prefix("hmac-sha256:").unwrap_or_else(|| {
            panic!("expected fingerprint shape: hmac-sha256:<64 hex> | received: {fingerprint}")
        });
        assert!(
            digest.len() == 64
                && digest
                    .bytes()
                    .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f')),
            "expected fingerprint shape: hmac-sha256:<64 hex> | received: {fingerprint}"
        );
    }

    // single-user-host identity isolation

    #[test]
    fn single_user_host_fingerprints_the_home_without_exposing_it() {
        let isolation = attestation(
            IdentityIsolationMethod::SingleUserHost,
            &real_home(),
            &host_secret(),
        )
        .expect("expected attestation for a readable home | received: none");
        assert_eq!(isolation.method, IdentityIsolationMethod::SingleUserHost);
        assert_fingerprint_shape(&isolation.credential_home_fingerprint);
    }

    #[test]
    fn single_user_host_degrades_when_the_home_is_unreadable() {
        assert_eq!(
            attestation(
                IdentityIsolationMethod::SingleUserHost,
                &absent_home(),
                &host_secret()
            ),
            None,
            "unreadable home must yield no attestation, not a weaker one"
        );
    }

    // os-account identity isolation

    #[test]
    fn os_account_attests_the_account_this_process_runs_as() {
        let isolation = os_account_isolation(&real_home(), &host_secret())
            .expect("expected os-account attestation for a readable home | received: none");
        assert_eq!(isolation.method, IdentityIsolationMethod::OsAccount);
        assert_fingerprint_shape(&isolation.credential_home_fingerprint);
    }

    #[test]
    fn os_account_degrades_rather_than_failing_on_an_unreadable_home() {
        assert_eq!(
            os_account_isolation(&absent_home(), &host_secret()),
            None,
            "unreadable home must yield no attestation, not a weaker one"
        );
    }

    #[test]
    fn same_home_produces_the_same_digest_whatever_the_method() {
        let home = real_home();
        assert_eq!(
            os_account_isolation(&home, &host_secret())
                .map(|isolation| isolation.credential_home_fingerprint),
            attestation(
                IdentityIsolationMethod::SingleUserHost,
                &home,
                &host_secret()
            )
            .map(|isolation| isolation.credential_home_fingerprint),
            "fingerprints must not be domain-separated by method"
        );
    }

    #[test]
    fn fingerprint_leaks_the_home_path_into_neither_digest_nor_prefix() {
        let home = real_home();
        let fingerprint = os_account_isolation(&home, &host_secret())
            .map(|isolation| isolation.credential_home_fingerprint)
            .unwrap_or_default();
        assert!(
            !fingerprint.contains(home.to_string_lossy().as_ref()),
            "expected fingerprint without the home path | received: {fingerprint}"
        );
        assert_fingerprint_shape(&fingerprint);
    }

    // Pinned derivations. Expected digests were computed independently with
    // Python's `hmac` over the same `join("\0")` identity, under a secret of
    // thirty-two `0x01` bytes.

    #[test]
    fn fingerprint_and_digest_key_are_pinned_hmacs_of_the_identity() {
        let identity = identity_string("linux", Some(1000), "/home/ada", 66306, 12345);
        assert_eq!(identity, "linux\u{0}1000\u{0}/home/ada\u{0}66306\u{0}12345");
        assert_eq!(
            fingerprint_for(&host_secret(), &identity),
            "hmac-sha256:53127dce6be5791a10be95c90e8b526d81b48a73da2f31e3cf189eaa5ce0b387"
        );
        assert_eq!(
            digest_key_for(&host_secret(), &identity),
            "26662ef73b5faff85437cc5101fabbefe87274f331973829f1b29dcb240120fb"
        );
    }

    #[test]
    fn the_fingerprint_is_not_derivable_from_the_identity_alone() {
        // The reported gap: an observer who guesses platform, uid, home path,
        // dev and ino must still not reproduce the published value.
        let identity = identity_string("linux", Some(1000), "/home/ada", 66306, 12345);
        let unkeyed = format!(
            "sha256:{}",
            mangostudio_runtime_core::hex::sha256_hex(identity.as_bytes())
        );
        assert_ne!(
            fingerprint_for(&host_secret(), &identity),
            unkeyed,
            "expected a keyed fingerprint, received the unkeyed sha256 of the identity"
        );
    }

    #[test]
    fn two_hosts_report_different_fingerprints_for_one_identity() {
        let identity = identity_string("linux", Some(1000), "/home/ada", 66306, 12345);
        assert_ne!(
            fingerprint_for(&host_secret(), &identity),
            fingerprint_for(&other_host_secret(), &identity),
            "expected a fingerprint that does not collide across hosts"
        );
        assert_ne!(
            digest_key_for(&host_secret(), &identity),
            digest_key_for(&other_host_secret(), &identity),
            "expected an account key that does not collide across hosts"
        );
    }

    #[test]
    fn one_secret_keeps_one_home_one_fingerprint_across_restarts() {
        let home = real_home();
        let scratch = crate::test_support::scratch_dir("mangostudio-isolation-restart-");
        let before_restart = load_or_create(scratch.path()).unwrap();
        let after_restart = load_or_create(scratch.path()).unwrap();
        assert_eq!(
            os_account_isolation(&home, &before_restart),
            os_account_isolation(&home, &after_restart),
            "expected the same fingerprint for the same home across a restart"
        );
    }

    /// Bun reported `dev`/`ino` as JavaScript numbers, so values above 2^53
    /// round; `String(Number(18446744073709551615n))` is `18446744073709552000`.
    /// The identity keeps those digits so existing homes keep their identity.
    #[test]
    fn large_inodes_and_no_uid_format_like_javascript_numbers() {
        let identity = identity_string("win32", None, r"C:\Users\ada", 3_405_691_582, u64::MAX);
        assert_eq!(
            identity,
            "win32\u{0}no-uid\u{0}C:\\Users\\ada\u{0}3405691582\u{0}18446744073709552000"
        );
    }

    #[test]
    fn an_empty_digest_key_yields_no_account_fingerprint_key() {
        assert!(
            account_fingerprint_key(String::new()).is_none(),
            "expected no key, so no unkeyed fingerprint, for an empty digest key"
        );
        let key = account_fingerprint_key("host-local-key".into()).expect("a non-empty key");
        assert_eq!(
            key.bytes(),
            b"host-local-key",
            "expected the host digest text's bytes"
        );
    }

    #[test]
    fn the_account_key_retains_the_fresh_digest_buffer() {
        let digest = String::from("host-local-key");
        let buffer = digest.as_ptr();
        let key = account_fingerprint_key(digest).expect("a non-empty digest key");
        assert_eq!(
            key.bytes().as_ptr(),
            buffer,
            "expected the supplied allocation retained"
        );
    }

    #[test]
    fn host_local_digest_key_is_domain_separated_and_absent_for_an_unreadable_home() {
        let home = real_home();
        let key = host_local_digest_key(&home, &host_secret()).expect("readable home yields a key");
        let fingerprint = os_account_isolation(&home, &host_secret())
            .expect("readable home yields an attestation")
            .credential_home_fingerprint;
        assert_ne!(
            format!("{FINGERPRINT_PREFIX}{key}"),
            fingerprint,
            "key must not equal the published fingerprint"
        );
        assert_eq!(host_local_digest_key(&absent_home(), &host_secret()), None);
    }

    #[test]
    fn cgroup_detection_names_every_engine() {
        for engine in ["docker", "containerd", "podman", "lxc", "kubepods"] {
            assert!(
                cgroup_names_engine(&format!("0::/{engine}/abc")),
                "{engine} not detected"
            );
        }
        assert!(!cgroup_names_engine("0::/user.slice/user-1000.slice"));
    }

    // container identity isolation

    #[cfg(unix)]
    #[test]
    fn container_attests_when_the_credential_home_is_its_own() {
        let (_dir, home) = temp_home("mangostudio-container-home-");
        let isolation = container_isolation(
            Path::new(&home),
            &host_secret(),
            Some(&mount_line("/proc")),
            &no_env(),
        );
        assert_eq!(
            method_of(isolation.as_ref()),
            Some(IdentityIsolationMethod::Container)
        );
    }

    #[cfg(unix)]
    #[test]
    fn container_refuses_a_bind_mounted_vendor_directory() {
        let (_dir, home) = temp_home("mangostudio-container-home-");
        for vendor in [".claude", ".codex", ".cursor", ".gemini", ".config/cursor"] {
            let isolation = container_isolation(
                Path::new(&home),
                &host_secret(),
                Some(&mount_line(&join(&home, vendor))),
                &no_env(),
            );
            assert_eq!(
                isolation, None,
                "vendor rule: a mounted {vendor} must refuse"
            );
        }
    }

    /// `ln -s /data/claude ~/.claude` on a shared volume: the mount table names `/data`, not the
    /// link.
    #[cfg(unix)]
    #[test]
    fn container_refuses_vendor_links_that_lead_onto_a_mount() {
        use std::os::unix::fs::symlink;

        for (link, target_exists) in [
            (".claude", true),
            (".codex", true),
            (".cursor", true),
            (".gemini", true),
            (".claude.json", true),
            (".config/cursor", true),
            // The vendor directory below a linked `.config` is not created yet.
            (".config", true),
            // The volume has no directory for this vendor yet.
            (".claude", false),
            (".config", false),
            (".claude/.credentials.json", true),
            (".codex/auth.json", true),
            (".cursor/cli-config.json", true),
            (".gemini/antigravity-cli", true),
            (".gemini/antigravity-cli/antigravity-oauth-token", true),
        ] {
            let (_dir, home) = temp_home("mangostudio-container-home-");
            let (_volume_dir, volume) = temp_home("mangostudio-shared-volume-");
            let link_path = Path::new(&home).join(link);
            std::fs::create_dir_all(link_path.parent().expect("the link has a parent")).unwrap();
            let target = Path::new(&volume).join("shared");
            if target_exists {
                std::fs::create_dir(&target).unwrap();
            }
            symlink(&target, &link_path).unwrap();
            for mount_point in [Path::new(&volume), &target] {
                let isolation = container_isolation(
                    Path::new(&home),
                    &host_secret(),
                    Some(&mount_line(&mount_point.to_string_lossy())),
                    &no_env(),
                );
                assert_eq!(
                    isolation,
                    None,
                    "vendor rule: ~/{link} linked to {} (exists: {target_exists}) must refuse a \
                     mount at {}",
                    target.display(),
                    mount_point.display()
                );
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn container_attests_links_that_share_no_sign_in() {
        use std::os::unix::fs::symlink;

        let (_dir, home) = temp_home("mangostudio-container-home-");
        let (_volume_dir, volume) = temp_home("mangostudio-shared-volume-");
        // A vendor directory linked to the container's own disk, and one shared `skills` folder.
        let own = Path::new(&home).join("dotfiles/claude");
        std::fs::create_dir_all(&own).unwrap();
        symlink(&own, Path::new(&home).join(".claude")).unwrap();
        symlink(&volume, own.join("skills")).unwrap();
        let isolation = container_isolation(
            Path::new(&home),
            &host_secret(),
            Some(&mount_line(&volume)),
            &no_env(),
        );
        assert_eq!(
            method_of(isolation.as_ref()),
            Some(IdentityIsolationMethod::Container),
            "expected container attestation when only skills lead onto a mount"
        );
    }

    #[cfg(unix)]
    #[test]
    fn container_refuses_when_the_whole_home_is_mounted() {
        let (_dir, home) = temp_home("mangostudio-container-home-");
        assert_eq!(
            container_isolation(
                Path::new(&home),
                &host_secret(),
                Some(&mount_line(&home)),
                &no_env()
            ),
            None,
            "ancestor rule: a mount at the credential home must refuse"
        );
    }

    #[cfg(unix)]
    #[test]
    fn container_refuses_when_the_mount_table_cannot_be_read() {
        let (_dir, home) = temp_home("mangostudio-container-home-");
        assert_eq!(
            container_isolation(Path::new(&home), &host_secret(), None, &no_env()),
            None,
            "an unverifiable container must be unproven"
        );
    }

    #[cfg(unix)]
    #[test]
    fn decodes_the_octal_escapes_mountinfo_uses_for_spaces() {
        let (_dir, spaced) = temp_home("mango space-");
        let escaped = format!("{}/.claude", spaced.replace(' ', r"\040"));
        assert!(
            has_vendor_credential_mount(Path::new(&spaced), &mount_line(&escaped), &no_env()),
            "octal decoding: {escaped} must decode to the vendor path"
        );
    }

    #[test]
    fn decodes_every_mountinfo_escape() {
        assert_eq!(
            decode_mount_point(r"a\040b\011c\012d\134e\999"),
            "a b\tc\nd\\e\\999",
            "octal decoding: only the four mountinfo escapes decode"
        );
    }

    #[cfg(unix)]
    #[test]
    fn is_unmoved_by_a_mount_merely_near_a_vendor_directory() {
        let (_dir, home) = temp_home("mangostudio-container-home-");
        assert!(!has_vendor_credential_mount(
            Path::new(&home),
            &mount_line(&join(&home, ".claude-backup")),
            &no_env()
        ));
    }

    #[cfg(unix)]
    #[test]
    fn refuses_a_mount_below_a_vendor_directory() {
        let (_dir, home) = temp_home("mangostudio-container-home-");
        for relative in [
            ".claude/.credentials.json",
            ".codex/auth.json",
            ".claude/settings.json/deeper",
        ] {
            assert!(
                has_vendor_credential_mount(
                    Path::new(&home),
                    &mount_line(&join(&home, relative)),
                    &no_env()
                ),
                "vendor rule: a mount at {relative} must refuse"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn refuses_a_mount_above_the_credential_home() {
        let (_dir, home) = temp_home("mangostudio-container-home-");
        let parent = Path::new(&home).parent().expect("temp home has a parent");
        assert!(
            has_vendor_credential_mount(
                Path::new(&home),
                &mount_line(&parent.to_string_lossy()),
                &no_env()
            ),
            "ancestor rule: a mount above the credential home must refuse"
        );
    }

    #[cfg(unix)]
    #[test]
    fn does_not_treat_the_container_rootfs_as_a_shared_credential_mount() {
        let (_dir, home) = temp_home("mangostudio-container-home-");
        assert!(
            !has_vendor_credential_mount(Path::new(&home), &mount_line("/"), &no_env()),
            "root exception: `/` is every container's own rootfs"
        );
        let table = format!("{}\n{}", mount_line("/"), mount_line("/proc"));
        let isolation =
            container_isolation(Path::new(&home), &host_secret(), Some(&table), &no_env());
        assert_eq!(
            method_of(isolation.as_ref()),
            Some(IdentityIsolationMethod::Container),
            "root exception: a rootfs-only table must still attest container"
        );
    }

    #[cfg(unix)]
    #[test]
    fn guards_a_relocated_codex_home() {
        let (_dir, home) = temp_home("mangostudio-container-home-");
        assert!(
            has_vendor_credential_mount(
                Path::new(&home),
                &mount_line("/mnt/host-codex"),
                &env_of("CODEX_HOME", "/mnt/host-codex")
            ),
            "vendor rule: a relocated CODEX_HOME mount must refuse"
        );
    }

    #[cfg(unix)]
    #[test]
    fn guards_a_relocated_claude_configuration_directory() {
        let (_dir, home) = temp_home("mangostudio-container-home-");
        assert!(
            has_vendor_credential_mount(
                Path::new(&home),
                &mount_line("/mnt/host-claude/.credentials.json"),
                &env_of("CLAUDE_CONFIG_DIR", "/mnt/host-claude")
            ),
            "vendor rule: a mount under a relocated CLAUDE_CONFIG_DIR must refuse"
        );
    }

    #[cfg(unix)]
    #[test]
    fn guards_vendor_subdirectories_of_a_relocated_xdg_config_home() {
        let (_dir, home) = temp_home("mangostudio-container-home-");
        let env = env_of("XDG_CONFIG_HOME", "/mnt/xdg");
        assert!(has_vendor_credential_mount(
            Path::new(&home),
            &mount_line("/mnt/xdg/cursor"),
            &env
        ));
        assert!(!has_vendor_credential_mount(
            Path::new(&home),
            &mount_line("/mnt/xdg/some-other-app"),
            &env
        ));
    }

    // resolveExternalAgentIsolation

    #[cfg(target_os = "linux")]
    #[test]
    fn a_kubernetes_pod_without_markers_is_checked_as_a_container() {
        let (_home, path) = temp_home("isolation-kubernetes");
        let env = env_of("KUBERNETES_SERVICE_HOST", "10.0.0.1");
        let resolve = |mount_point: &str| {
            method_of(
                resolve_external_agent_isolation(
                    Path::new(&path),
                    &host_secret(),
                    false,
                    Some(&mount_line(mount_point)),
                    &env,
                )
                .as_ref(),
            )
        };

        let shared = resolve(&format!("{path}/.claude"));
        assert_eq!(
            shared, None,
            "expected a mounted credential path: no attestation | received: {shared:?}"
        );
        let private = resolve("/");
        assert_eq!(
            private,
            Some(IdentityIsolationMethod::Container),
            "expected method: container | received: {private:?}"
        );
    }

    #[test]
    fn resolve_reports_os_account_off_a_container() {
        let (_dir, home) = temp_home("mangostudio-resolve-home-");
        let isolation = resolve_external_agent_isolation(
            Path::new(&home),
            &host_secret(),
            false,
            None,
            &no_env(),
        );
        assert_eq!(
            method_of(isolation.as_ref()),
            Some(IdentityIsolationMethod::OsAccount)
        );
    }

    #[cfg(unix)]
    #[test]
    fn resolve_takes_the_stricter_container_path_when_containerized() {
        let (_dir, home) = temp_home("mangostudio-resolve-home-");
        let clean = resolve_external_agent_isolation(
            Path::new(&home),
            &host_secret(),
            true,
            Some(&mount_line("/proc")),
            &no_env(),
        );
        assert_eq!(
            method_of(clean.as_ref()),
            Some(IdentityIsolationMethod::Container)
        );
        let shared = mount_line(&join(&home, ".claude"));
        assert_eq!(
            resolve_external_agent_isolation(
                Path::new(&home),
                &host_secret(),
                true,
                Some(&shared),
                &no_env()
            ),
            None,
            "a containerized runtime must not fall back to os-account past the mount check"
        );
    }

    #[test]
    fn resolve_never_claims_single_user_host_from_a_runtime_process() {
        let (_dir, home) = temp_home("mangostudio-resolve-home-");
        for containerized in [false, true] {
            let isolation = resolve_external_agent_isolation(
                Path::new(&home),
                &host_secret(),
                containerized,
                Some(&mount_line("/proc")),
                &no_env(),
            );
            assert_ne!(
                method_of(isolation.as_ref()),
                Some(IdentityIsolationMethod::SingleUserHost),
                "a runtime process must never claim single-user-host (containerized: {containerized})"
            );
        }
    }

    #[test]
    fn resolve_attests_nothing_when_the_credential_home_is_unreadable() {
        assert_eq!(
            resolve_external_agent_isolation(
                &absent_home(),
                &host_secret(),
                false,
                None,
                &no_env()
            ),
            None,
            "unreadable home must yield no attestation, not a weaker one"
        );
    }
}

#[cfg(test)]
#[path = "adapter/key_tests.rs"]
mod sdk_key_tests;
