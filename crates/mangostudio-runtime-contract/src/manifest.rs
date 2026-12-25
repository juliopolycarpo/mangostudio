//! What a runtime announces about itself in `hello.capabilities`.
//!
//! Mirrors `apps/shared/src/runtime-contract/manifest.ts`. The TypeScript
//! schema reads two absences two different ways, and a Rust manifest builder
//! has to pick a side rather than reproduce the ambiguity:
//!
//! - **`features`**: absent means **granted**. An older peer that predates a
//!   feature flag is assumed to have it, so it is not silently stripped of
//!   tools a hub already trusted.
//! - **The optional top-level members** (`gh`, `terminal`, `terminalCloseAfterRevocation`, `identityIsolation`,
//!   `externalAgents`, and friends): absent means **unavailable**. A peer that
//!   never ran the probe has not answered "yes".
//!
//! [`RuntimeCapabilityManifest`] makes every feature key mandatory and
//! defaults it to `false`: a manifest built here can never omit `features`
//! and accidentally advertise the entire catalog by silence, which is exactly
//! the failure mode the TypeScript schema's own doc comment warns about. The
//! optional top-level members stay `Option`, `None` by default, matching
//! their own "absent means unavailable" reading.

use serde::{Deserialize, Serialize};

/// A runtime's shell, one of the three `RuntimeCapabilityManifestSchema` names.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RuntimeShellKind {
    /// Bourne-again shell.
    Bash,
    /// Z shell.
    Zsh,
    /// Windows PowerShell.
    Powershell,
}

/// How a runtime's host resolves paths.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PathStyle {
    /// Forward-slash paths.
    Posix,
    /// Windows drive-letter paths.
    Win32,
}

/// Whether a CLI is present on the machine, and which version.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitAvailability {
    /// Whether the binary was found on `PATH`.
    pub available: bool,
    /// The version string the binary reported, when it was found.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub version: Option<String>,
}

/// A vendor CLI this runtime can host an adapter for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ExternalAgentTarget {
    /// OpenAI's Codex CLI.
    Codex,
    /// Cursor's CLI.
    Cursor,
    /// Anthropic's Claude Code CLI.
    Claude,
    /// Google's Antigravity CLI.
    Antigravity,
}

/// How a hub isolates one MangoStudio user's vendor credentials from another
/// on a shared machine.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum IdentityIsolationMethod {
    /// One host machine serves exactly one MangoStudio user.
    SingleUserHost,
    /// A distinct OS account per MangoStudio user.
    OsAccount,
    /// A distinct container per MangoStudio user.
    Container,
}

/// A runtime's positive attestation of per-user vendor credential isolation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalIdentityIsolation {
    /// How the isolation is achieved.
    pub method: IdentityIsolationMethod,
    /// Opaque, non-reversible digest used only to detect a changed credential home.
    pub credential_home_fingerprint: String,
}

/// The consent profile that produced [`RuntimeCapabilityManifest::features`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ManifestProfile {
    /// Every capability this build supports is granted.
    Full,
    /// Only read-oriented capabilities are granted.
    Readonly,
    /// Nothing is granted.
    None,
    /// An owner-picked mix of capabilities.
    Custom,
}

impl ManifestProfile {
    /// The wire spelling `serde` gives this profile, for callers that write it
    /// as a plain string rather than serialising the enum.
    ///
    /// # Example
    ///
    /// ```
    /// use mangostudio_runtime_contract::manifest::ManifestProfile;
    ///
    /// assert_eq!(ManifestProfile::Readonly.as_str(), "readonly");
    /// ```
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Full => "full",
            Self::Readonly => "readonly",
            Self::None => "none",
            Self::Custom => "custom",
        }
    }
}

/// What the machine's owner granted, before intersection with what the
/// machine actually has. Mirrors `RuntimeCapabilityAllowSchema`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeCapabilityAllow {
    /// Reading files.
    pub fs_read: bool,
    /// Writing, moving, or deleting files.
    pub fs_write: bool,
    /// Running any command the runtime's account can run, whatever else is denied.
    pub shell: bool,
    /// Running `git`.
    pub git: bool,
    /// Detecting toolchains, version managers, and agent CLIs.
    pub probing: bool,
    /// Connecting to MCP servers.
    pub mcp: bool,
    /// Reading and writing agent library files.
    pub library: bool,
    /// Capturing and reverting filesystem snapshots.
    pub checkpoints: bool,
    /// Replacing this runtime's own binary with one a hub offers.
    pub update: bool,
    /// Launching vendor-owned agent processes. Absent on disk for old files;
    /// resolution treats absence as `false`, never as consent.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub external_agents: Option<bool>,
}

/// Every consent capability's wire name, in `RuntimeCapabilityAllowSchema`'s
/// own declared order.
///
/// The single source of truth a consent surface (a `--allow k=v` validator,
/// a preset table) reads instead of hand-typing the list a second time —
/// mirroring `RUNTIME_CAPABILITY_KEYS` in
/// `apps/shared/src/runtime-home/consent.ts`, which derives the same list
/// from `RuntimeCapabilityAllowSchema.properties` at runtime. This crate has
/// no JSON Schema for `RuntimeCapabilityAllow` to reflect over the same way
/// (it is a hand-written `struct`, not schema-derived), so the order is
/// pinned here once and cross-checked in this module's own tests against
/// [`RuntimeCapabilityAllow`]'s actual serialised field names, rather than
/// trusted to stay in sync by inspection alone.
#[must_use]
pub fn capability_keys() -> [&'static str; 10] {
    [
        "fsRead",
        "fsWrite",
        "shell",
        "git",
        "probing",
        "mcp",
        "library",
        "checkpoints",
        "update",
        "externalAgents",
    ]
}

/// The `features` map: every key mandatory, `false` unless the capability is
/// both implemented and consented.
///
/// The TypeScript schema treats an absent optional key here as **granted**
/// — see the module docs. This type refuses that ambiguity structurally:
/// there is no way to construct one that omits a key, so a Rust-built
/// manifest can only ever grant a feature by explicitly setting it `true`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeCapabilityFeatures {
    /// Executing declared tools.
    pub tools: bool,
    /// `git.exec`.
    pub git: bool,
    /// `probing.*`.
    pub probing: bool,
    /// `mcp.*`.
    pub mcp: bool,
    /// `library.*`.
    pub library: bool,
    /// `snapshot.*`.
    pub checkpoints: bool,
    /// `fs.read-file`, `fs.list-directory`, `fs.glob`, `fs.grep`.
    pub fs_read: bool,
    /// `fs.write-file` and the other mutating `fs.*` methods.
    pub fs_write: bool,
    /// `shell.run`.
    pub shell: bool,
    /// `runtime.update.*`.
    pub update: bool,
    /// `external-agent.*`.
    pub external_agents: bool,
    /// Whether spawn methods accept a `toolchain` selection.
    pub toolchain: bool,
}

/// Version of the implementation descriptor — its feature key set and the
/// fingerprint recipe. Mirrors `RUNTIME_IMPLEMENTATION_SCHEMA_VERSION` in
/// `apps/shared/src/runtime-contract/implementation.ts`.
pub const IMPLEMENTATION_SCHEMA_VERSION: u32 = 1;

/// Feature groups a build implements, independent of consent and machine
/// availability. Mirrors `RuntimeImplementationFeaturesSchema`: every key is
/// required, so a descriptor can never say "yes" by omission.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeImplementationFeatures {
    /// `git.exec` and its `gh.*` siblings.
    pub git: bool,
    /// `probing.*`.
    pub probing: bool,
    /// `mcp.*`.
    pub mcp: bool,
    /// `library.*`.
    pub library: bool,
    /// `snapshot.*`.
    pub checkpoints: bool,
    /// The reading `fs.*` and `workspace.*` methods.
    pub fs_read: bool,
    /// The mutating `fs.*` methods.
    pub fs_write: bool,
    /// `shell.run` and the other shell-gated methods.
    pub shell: bool,
    /// `runtime.update.*`, on a platform that can publish.
    pub update: bool,
    /// `external-agent.*`.
    pub external_agents: bool,
    /// `terminal.*`, on a platform with PTY support.
    pub terminal: bool,
}

impl RuntimeImplementationFeatures {
    /// The wire names of every implemented group, sorted — the `features=`
    /// line of the fingerprint recipe.
    ///
    /// # Example
    ///
    /// ```
    /// use mangostudio_runtime_contract::manifest::RuntimeImplementationFeatures;
    ///
    /// let features = RuntimeImplementationFeatures { shell: true, git: true, ..Default::default() };
    /// assert_eq!(features.implemented_keys(), vec!["git", "shell"]);
    /// ```
    #[must_use]
    pub fn implemented_keys(&self) -> Vec<&'static str> {
        let mut keys: Vec<&'static str> = [
            ("git", self.git),
            ("probing", self.probing),
            ("mcp", self.mcp),
            ("library", self.library),
            ("checkpoints", self.checkpoints),
            ("fsRead", self.fs_read),
            ("fsWrite", self.fs_write),
            ("shell", self.shell),
            ("update", self.update),
            ("externalAgents", self.external_agents),
            ("terminal", self.terminal),
        ]
        .into_iter()
        .filter_map(|(key, implemented)| implemented.then_some(key))
        .collect();
        keys.sort_unstable();
        keys
    }
}

/// The implementation ceiling a runtime announces in `hello.capabilities`.
/// Mirrors `RuntimeImplementationSchema`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuntimeImplementation {
    /// [`IMPLEMENTATION_SCHEMA_VERSION`].
    pub schema: u32,
    /// Lowercase hex SHA-256 over the schema version, the sorted implemented
    /// methods, and the sorted implemented feature keys.
    pub fingerprint: String,
    /// Which feature groups this build implements.
    pub features: RuntimeImplementationFeatures,
}

/// `runtime.discover`'s answer. Mirrors `RuntimeDiscoverResultSchema`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuntimeDiscovery {
    /// [`IMPLEMENTATION_SCHEMA_VERSION`].
    pub schema: u32,
    /// The same fingerprint `hello` announced.
    pub fingerprint: String,
    /// Which feature groups this build implements.
    pub features: RuntimeImplementationFeatures,
    /// Every method this build registers, sorted and unique.
    pub methods: Vec<String>,
}

impl RuntimeDiscovery {
    /// The `hello` half of this answer: everything but the method list.
    ///
    /// # Example
    ///
    /// ```
    /// use mangostudio_runtime_contract::manifest::{RuntimeDiscovery, RuntimeImplementationFeatures};
    ///
    /// let discovery = RuntimeDiscovery {
    ///     schema: 1,
    ///     fingerprint: "0".repeat(64),
    ///     features: RuntimeImplementationFeatures::default(),
    ///     methods: vec!["runtime.discover".into()],
    /// };
    /// assert_eq!(discovery.implementation().fingerprint, "0".repeat(64));
    /// ```
    #[must_use]
    pub fn implementation(&self) -> RuntimeImplementation {
        RuntimeImplementation {
            schema: self.schema,
            fingerprint: self.fingerprint.clone(),
            features: self.features,
        }
    }
}

/// What a runtime announces about itself in `hello.capabilities`.
///
/// See the module docs for the `features`-vs-optional-top-level-member
/// asymmetry this type resolves. Build one with [`RuntimeCapabilityManifest::new`],
/// which fills every feature `false` and every optional member `None`, then
/// set only what the runtime actually supports and was consented.
///
/// # Write-only, by design
///
/// This type derives `Serialize` only. Nothing in this repository deserialises a
/// `RuntimeCapabilityManifest` today — the runtime builds one and hands it to a hub, and no
/// hub-side reader parses one back into this type. That asymmetry is intentional, not an
/// oversight: a contract-legal manifest from an older runtime (built before a feature like
/// `fsRead` or `toolchain` existed) omits that key entirely, and the wire's own semantics (see
/// the module docs) read an absent `features` key as **granted**, never as `false`. This
/// struct makes every feature key mandatory precisely so a Rust-built manifest can never
/// reproduce that omission by accident — which is exactly why it must not also be the type a
/// peer's manifest is deserialised into. Adding `#[serde(default)]` to the newer feature
/// fields would compile, but it would read a missing key as `false`, inverting the wire's
/// "absent means granted" rule for exactly the peers this asymmetry exists to protect.
///
/// A future reader of a peer's manifest needs a *separate* type with a three-way split on
/// `features`, matching `RuntimeCapabilityManifestSchema` in
/// `apps/shared/src/runtime-contract/manifest.ts` exactly:
/// - `tools`, `git`, `probing`, `mcp`, `library`, `checkpoints` — required `bool`, no absence
///   reading applies. These six predate every optional feature key, so they were never
///   optional on the wire to begin with; a manifest missing one of them is not an old peer,
///   it is malformed.
/// - `fsRead`, `fsWrite`, `shell`, `update` — `Option<bool>`, `unwrap_or(true)`: absent means
///   an older peer that predates the key, assumed to still have the capability.
/// - `externalAgents`, `toolchain` — `Option<bool>`, `unwrap_or(false)`: absent means an older
///   peer that never announced them, and never had them.
///
/// Build that type deliberately, with a test pinning all three readings, rather than reaching
/// for `#[serde(default)]` here.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeCapabilityManifest {
    /// The host operating system, e.g. `"linux"`, `"darwin"`, `"win32"`.
    pub platform: String,
    /// The host CPU architecture, e.g. `"x86_64"`, `"aarch64"`.
    pub arch: String,
    /// How this runtime's host resolves paths.
    pub path_style: PathStyle,
    /// The runtime process owner's home directory, in the host's own path style.
    pub home_dir: String,
    /// Shells this runtime can open an interactive session with. Mirrors
    /// `RuntimeCapabilityManifestSchema`'s `uniqueItems: true`; serialised de-duplicated
    /// regardless of what this `Vec` holds in memory, via this crate's private
    /// `serialize_unique` (not linked: it is not part of this type's public API).
    #[serde(serialize_with = "serialize_unique")]
    pub shells: Vec<RuntimeShellKind>,
    /// Whether `git` is on `PATH`, and which version.
    pub git: GitAvailability,
    /// Whether the GitHub CLI is on `PATH`, for `gh.exec` / `gh.mutate`.
    /// Absent means unavailable, not merely unannounced. In `hello` the
    /// runtime answers from its `PATH` walk without waiting for
    /// `gh --version`, so `version` can be absent there and the first `hello`
    /// for a `gh` that is on `PATH` but cannot start still reads available;
    /// `runtime.health` carries the probed answer.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub gh: Option<GitAvailability>,
    /// Every feature key, explicitly. See the type's own docs.
    pub features: RuntimeCapabilityFeatures,
    /// Vendor CLIs this runtime hosts an adapter for. Absent means none. Mirrors the same
    /// `uniqueItems: true` constraint as `shells`, de-duplicated the same way via this crate's
    /// private `serialize_unique_option`.
    #[serde(
        skip_serializing_if = "Option::is_none",
        default,
        serialize_with = "serialize_unique_option"
    )]
    pub external_agents: Option<Vec<ExternalAgentTarget>>,
    /// This runtime's positive attestation of per-user credential isolation.
    /// Absent is unproven, never a denial.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub identity_isolation: Option<ExternalIdentityIsolation>,
    /// Whether this runtime can open an interactive PTY. Absent means
    /// unavailable, not merely unannounced.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub terminal: Option<bool>,
    /// Positive attestation that this build keeps `terminal.close` available after shell
    /// consent is revoked and terminates owned sessions when revocation is observed.
    /// Absent means this behavior is unproven. Unlike `terminal`, it is independent of
    /// current shell consent and shell discovery, so a later regrant needs no reconnect.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub terminal_close_after_revocation: Option<bool>,
    /// Literal login argv and bounded ephemeral first-viewer output.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub terminal_login_argv: Option<bool>,
    /// Whether `install.run` accepts a `script`. Absent means `false`.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub install_script: Option<bool>,
    /// Whether this runtime re-checks the paths a hub names against the
    /// path filter a call carried. Absent means `false`.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub enforces_path_policy: Option<bool>,
    /// Whether this runtime can publish new slot bytes on Windows. Absent
    /// means `false`.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub publishes_windows_slot: Option<bool>,
    /// Which directory-hash domain this runtime computes. Absent means v2.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub directory_hash_domain: Option<u32>,
    /// The consent profile that produced `features`. Absent on older peers.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub profile: Option<ManifestProfile>,
    /// What the machine's owner granted, before intersection with what the
    /// machine actually has. Absent on older peers.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub allow: Option<RuntimeCapabilityAllow>,
    /// What this build implements, independent of consent and availability —
    /// the ceiling `features` is intersected with. Absent on older peers.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub implementation: Option<RuntimeImplementation>,
}

/// Keeps the first occurrence of each value in `items` and drops every later repeat,
/// preserving the relative order of what remains.
///
/// `shells` and `external_agents` both mirror a JSON Schema `uniqueItems: true`
/// constraint, but neither field's public `Vec` type stops a caller from constructing one
/// with a repeated entry (`vec![RuntimeShellKind::Bash, RuntimeShellKind::Bash]` compiles
/// fine). Left alone, that manifest would serialise with the duplicate intact and only fail
/// [`crate::schemas::validate_manifest`] — the worst possible time to discover it. Used as
/// both fields' `serialize_with`, so a duplicate cannot reach the wire no matter how the
/// `Vec` behind it was built.
fn dedup_preserving_order<T: Copy + PartialEq>(items: &[T]) -> Vec<T> {
    let mut deduped: Vec<T> = Vec::with_capacity(items.len());
    for &item in items {
        if !deduped.contains(&item) {
            deduped.push(item);
        }
    }
    deduped
}

/// `serialize_with` for a `Vec<T>` field that must serialise with no duplicate entries. See
/// [`dedup_preserving_order`].
fn serialize_unique<T, S>(items: &[T], serializer: S) -> Result<S::Ok, S::Error>
where
    T: Copy + PartialEq + Serialize,
    S: serde::Serializer,
{
    dedup_preserving_order(items).serialize(serializer)
}

/// `serialize_with` for an `Option<Vec<T>>` field that must serialise with no duplicate
/// entries when present. See [`dedup_preserving_order`].
fn serialize_unique_option<T, S>(items: &Option<Vec<T>>, serializer: S) -> Result<S::Ok, S::Error>
where
    T: Copy + PartialEq + Serialize,
    S: serde::Serializer,
{
    items
        .as_ref()
        .map(|items| dedup_preserving_order(items))
        .serialize(serializer)
}

impl RuntimeCapabilityManifest {
    /// Builds a manifest with the required identity fields filled in, every
    /// feature `false`, and every optional member `None` — the safe default
    /// this type exists to make the only reachable one. Set fields on the
    /// result to announce what this runtime actually supports.
    ///
    /// # Example
    ///
    /// ```
    /// use mangostudio_runtime_contract::manifest::{
    ///     GitAvailability, PathStyle, RuntimeCapabilityManifest, RuntimeShellKind,
    /// };
    ///
    /// let mut manifest = RuntimeCapabilityManifest::new(
    ///     "linux",
    ///     "x86_64",
    ///     PathStyle::Posix,
    ///     "/home/mango",
    ///     [RuntimeShellKind::Bash],
    ///     GitAvailability { available: true, version: Some("2.43.0".into()) },
    /// );
    /// assert!(!manifest.features.fs_read);
    /// manifest.features.fs_read = true;
    /// assert!(manifest.gh.is_none());
    /// ```
    #[must_use]
    pub fn new(
        platform: impl Into<String>,
        arch: impl Into<String>,
        path_style: PathStyle,
        home_dir: impl Into<String>,
        shells: impl IntoIterator<Item = RuntimeShellKind>,
        git: GitAvailability,
    ) -> Self {
        Self {
            platform: platform.into(),
            arch: arch.into(),
            path_style,
            home_dir: home_dir.into(),
            shells: shells.into_iter().collect(),
            git,
            gh: None,
            features: RuntimeCapabilityFeatures::default(),
            external_agents: None,
            identity_isolation: None,
            terminal: None,
            terminal_close_after_revocation: None,
            terminal_login_argv: None,
            install_script: None,
            enforces_path_policy: None,
            publishes_windows_slot: None,
            directory_hash_domain: None,
            profile: None,
            allow: None,
            implementation: None,
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, to_value};

    use super::{
        ExternalAgentTarget, GitAvailability, IMPLEMENTATION_SCHEMA_VERSION, PathStyle,
        RuntimeCapabilityAllow, RuntimeCapabilityManifest, RuntimeDiscovery,
        RuntimeImplementationFeatures, RuntimeShellKind, capability_keys,
    };
    use crate::schemas::validate_manifest;

    fn minimal() -> RuntimeCapabilityManifest {
        RuntimeCapabilityManifest::new(
            "linux",
            "x86_64",
            PathStyle::Posix,
            "/home/mango",
            [RuntimeShellKind::Bash],
            GitAvailability {
                available: true,
                version: Some("2.43.0".into()),
            },
        )
    }

    #[test]
    fn a_minimal_manifest_grants_nothing() {
        let manifest = minimal();
        let features = manifest.features;
        assert!(!features.tools);
        assert!(!features.fs_read);
        assert!(!features.fs_write);
        assert!(!features.external_agents);
    }

    #[test]
    fn a_minimal_manifest_leaves_every_optional_member_absent() {
        let manifest = minimal();
        assert!(manifest.gh.is_none());
        assert!(manifest.external_agents.is_none());
        assert!(manifest.identity_isolation.is_none());
        assert!(manifest.terminal.is_none());
        assert!(manifest.terminal_close_after_revocation.is_none());
        assert!(manifest.enforces_path_policy.is_none());
        assert!(manifest.publishes_windows_slot.is_none());
        assert!(manifest.directory_hash_domain.is_none());
        assert!(manifest.profile.is_none());
        assert!(manifest.allow.is_none());
        assert!(manifest.implementation.is_none());
    }

    /// The Rust mirror must carry exactly the implementation feature keys the
    /// TypeBox schema declares — no more, no fewer — so the hub's ceiling
    /// never reads a group this build forgot to announce as absent.
    #[test]
    fn implementation_features_mirror_manifest_schema_json_exactly() {
        let schema: Value =
            serde_json::from_str(crate::schemas::MANIFEST_SCHEMA_JSON).expect("well-formed JSON");
        let mut declared: Vec<String> =
            schema["properties"]["implementation"]["properties"]["features"]["properties"]
                .as_object()
                .expect("implementation.features has named properties")
                .keys()
                .cloned()
                .collect();
        declared.sort();
        let all = RuntimeImplementationFeatures {
            git: true,
            probing: true,
            mcp: true,
            library: true,
            checkpoints: true,
            fs_read: true,
            fs_write: true,
            shell: true,
            update: true,
            external_agents: true,
            terminal: true,
        };
        let wire = to_value(all).expect("serialises");
        let mut wire_keys: Vec<String> = wire
            .as_object()
            .expect("an object")
            .keys()
            .cloned()
            .collect();
        wire_keys.sort();
        assert_eq!(
            wire_keys, declared,
            "expected implementation.features keys: {declared:?} | received: {wire_keys:?}"
        );
        let mut listed: Vec<String> = all
            .implemented_keys()
            .iter()
            .map(|key| (*key).to_string())
            .collect();
        listed.sort();
        assert_eq!(listed, declared, "implemented_keys() must name every group");
    }

    /// `catalog.json` bounds the method list and each name, so a peer cannot
    /// answer an unbounded document; this pins that the Rust validator reads
    /// those bounds from the embedded schema.
    #[test]
    fn a_discovery_answer_beyond_the_catalog_bounds_is_refused() {
        let discovery = |methods: Vec<String>| {
            to_value(RuntimeDiscovery {
                schema: IMPLEMENTATION_SCHEMA_VERSION,
                fingerprint: "0".repeat(64),
                features: RuntimeImplementationFeatures::default(),
                methods,
            })
            .expect("serialises")
        };
        let at_limit: Vec<String> = (0..1024).map(|index| format!("m.m{index}")).collect();
        let over_limit: Vec<String> = (0..1025).map(|index| format!("m.m{index}")).collect();
        let long_name = vec![format!("m.{}", "a".repeat(127))];

        assert!(crate::schemas::validate_result("runtime.discover", &discovery(at_limit)).is_ok());
        assert!(
            crate::schemas::validate_result("runtime.discover", &discovery(over_limit)).is_err(),
            "expected 1025 methods to exceed maxItems 1024"
        );
        assert!(
            crate::schemas::validate_result("runtime.discover", &discovery(long_name)).is_err(),
            "expected a 129-character method name to exceed maxLength 128"
        );
    }

    #[test]
    fn a_manifest_announcing_its_implementation_validates() {
        let mut manifest = minimal();
        let discovery = RuntimeDiscovery {
            schema: IMPLEMENTATION_SCHEMA_VERSION,
            fingerprint: "0".repeat(64),
            features: RuntimeImplementationFeatures {
                shell: true,
                ..RuntimeImplementationFeatures::default()
            },
            methods: vec!["runtime.discover".into()],
        };
        manifest.implementation = Some(discovery.implementation());

        let value = to_value(&manifest).expect("serialises");
        assert_eq!(value["implementation"]["features"]["shell"], true);
        assert!(validate_manifest(&value).is_ok(), "{value}");
        let discovered = to_value(&discovery).expect("serialises");
        assert!(
            crate::schemas::validate_result("runtime.discover", &discovered).is_ok(),
            "{discovered}"
        );
    }

    #[test]
    fn a_minimal_manifest_validates_against_manifest_schema_json() {
        let value = to_value(minimal()).expect("serialises");
        assert!(validate_manifest(&value).is_ok(), "{value}");
    }

    #[test]
    fn positive_terminal_cleanup_attestation_uses_the_wire_name() {
        let mut manifest = minimal();
        manifest.terminal_close_after_revocation = Some(true);

        let value = to_value(manifest).expect("serialises");
        assert_eq!(value["terminalCloseAfterRevocation"], true);
        assert!(validate_manifest(&value).is_ok(), "{value}");
    }

    /// `manifest.schema.json` pins `shells` to `uniqueItems: true`. Nothing in
    /// `RuntimeCapabilityManifest`'s public `Vec<RuntimeShellKind>` type stops a caller from
    /// building one with a repeat, so the wire itself must de-duplicate.
    #[test]
    fn a_duplicate_shell_is_deduplicated_on_the_wire() {
        let mut manifest = minimal();
        manifest.shells = vec![RuntimeShellKind::Bash, RuntimeShellKind::Bash];

        let value = to_value(&manifest).expect("serialises");
        assert_eq!(value["shells"], serde_json::json!(["bash"]));
        assert!(validate_manifest(&value).is_ok(), "{value}");
    }

    /// Same guarantee as the shells test above, for `externalAgents`.
    #[test]
    fn a_duplicate_external_agent_is_deduplicated_on_the_wire() {
        let mut manifest = minimal();
        manifest.external_agents =
            Some(vec![ExternalAgentTarget::Codex, ExternalAgentTarget::Codex]);

        let value = to_value(&manifest).expect("serialises");
        assert_eq!(value["externalAgents"], serde_json::json!(["codex"]));
        assert!(validate_manifest(&value).is_ok(), "{value}");
    }

    /// `capability_keys` must name exactly the fields `RuntimeCapabilityAllow`
    /// itself serialises — the regression this guards is the list drifting
    /// from the struct it is supposed to describe (a renamed field, a
    /// capability added to one but not the other).
    #[test]
    fn capability_keys_match_the_allow_structs_own_field_names() {
        let all_true = RuntimeCapabilityAllow {
            fs_read: true,
            fs_write: true,
            shell: true,
            git: true,
            probing: true,
            mcp: true,
            library: true,
            checkpoints: true,
            update: true,
            external_agents: Some(true),
        };
        let value = to_value(all_true).expect("serialises");
        let mut wire_keys: Vec<String> = value
            .as_object()
            .expect("an object")
            .keys()
            .cloned()
            .collect();
        wire_keys.sort();
        let mut declared_keys: Vec<String> = capability_keys()
            .iter()
            .map(|key| (*key).to_string())
            .collect();
        declared_keys.sort();
        assert_eq!(wire_keys, declared_keys);
    }

    /// Reads the feature key list from `manifest.schema.json` itself rather
    /// than typing it a second time — the regression this guards against is
    /// a feature key this type has that the embedded schema does not, *or*
    /// the reverse (an extra key on the wire the schema never declared),
    /// which `manifest.schema.json`'s own `additionalProperties` leniency
    /// would otherwise let slip past `validate_manifest` undetected. Compares
    /// the two key sets for exact equality, not just "every declared key is
    /// present" — the same pattern `errors.rs`'s
    /// `the_service_error_kinds_mirror_strings_json_exactly` uses.
    #[test]
    fn every_declared_feature_key_is_present_and_false_on_the_wire() {
        let schema: Value =
            serde_json::from_str(crate::schemas::MANIFEST_SCHEMA_JSON).expect("well-formed JSON");
        let mut declared_keys = schema["properties"]["features"]["properties"]
            .as_object()
            .expect("features has named properties")
            .keys()
            .cloned()
            .collect::<Vec<_>>();
        declared_keys.sort();

        let value = to_value(minimal()).expect("serialises");
        let features = value["features"].as_object().expect("features is present");
        let mut wire_keys = features.keys().cloned().collect::<Vec<_>>();
        wire_keys.sort();

        assert!(!declared_keys.is_empty());
        assert_eq!(
            wire_keys, declared_keys,
            "features on the wire must have exactly the keys manifest.schema.json declares, no \
             more and no fewer | wire: {wire_keys:?} | schema: {declared_keys:?}"
        );
        for key in &declared_keys {
            assert_eq!(
                features.get(key),
                Some(&Value::Bool(false)),
                "expected features.{key} to be present and false | received: {features:?}"
            );
        }
    }
}
