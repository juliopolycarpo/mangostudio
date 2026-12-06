//! Compare product sign-in descriptors and refusal codes with the adopted SDK inside
//! the private adapter. Terminal product code consumes only the shared descriptor.
use mango_agent_acp::error::AUTH_REQUIRED_CODE;

const HUB_REMEDIES: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../apps/shared/src/external-agents/remedies.ts"
);

fn read(path: &str) -> String {
    std::fs::read_to_string(path).unwrap_or_else(|error| {
        panic!("expected a readable hub source at {path} | received {error}")
    })
}

/// The quoted literal right after `marker` in `source`.
fn literal_after<'a>(source: &'a str, marker: &str) -> Result<&'a str, String> {
    let start = source
        .find(marker)
        .ok_or_else(|| format!("expected the source to contain `{marker}`"))?
        + marker.len();
    let rest = &source[start..];
    let rest = rest.strip_prefix('\'').ok_or_else(|| {
        format!(
            "expected a single-quoted literal after `{marker}` | received {:?}",
            rest.chars().take(24).collect::<String>()
        )
    })?;
    let end = rest
        .find('\'')
        .ok_or_else(|| format!("expected a closing quote after `{marker}`"))?;
    Ok(&rest[..end])
}

#[test]
fn the_literal_after_a_marker_is_read_and_a_missing_marker_is_named() {
    let source = "const CODE = 'a-b'; other: 'c'";
    assert_eq!(literal_after(source, "const CODE = "), Ok("a-b"));
    let missing = literal_after(source, "const NOPE = ");
    assert!(
        matches!(&missing, Err(message) if message.contains("const NOPE = ")),
        "expected a failure naming the missing marker | received {missing:?}"
    );
    let unquoted = literal_after("const CODE = 12;", "const CODE = ");
    assert!(
        matches!(&unquoted, Err(message) if message.contains("single-quoted")),
        "expected a failure about the missing quote | received {unquoted:?}"
    );
}

#[test]
fn the_hubs_signed_out_code_is_the_one_the_sdk_ends_a_refused_prompt_with() {
    let source = read(HUB_REMEDIES);
    let received = literal_after(&source, "export const EXTERNAL_AUTH_REQUIRED_ERROR_CODE = ")
        .unwrap_or_else(|message| panic!("{message} | in {HUB_REMEDIES}"));
    assert_eq!(
        received, AUTH_REQUIRED_CODE,
        "expected EXTERNAL_AUTH_REQUIRED_ERROR_CODE to equal the SDK's AUTH_REQUIRED_CODE | received {received:?}"
    );
}

#[test]
fn the_hubs_cursor_sign_in_command_is_the_one_the_sdk_profile_tells_a_person_to_run() {
    let profile =
        mango_agent_acp::builtin_profile("cursor").expect("the SDK ships the cursor profile");
    let received = crate::login::command("cursor");
    assert_eq!(
        received,
        profile.login_text(),
        "expected the hub's cursor loginCommand to equal the SDK profile's login text | received {received:?}"
    );
}

#[test]
fn the_hubs_antigravity_sign_in_command_is_the_one_the_sdk_profile_tells_a_person_to_run() {
    let profile = mango_agent_acp::builtin_profile("antigravity")
        .expect("the SDK ships the antigravity profile");
    let received = crate::login::command("antigravity");
    assert_eq!(
        received,
        profile.login_text(),
        "expected the hub's antigravity loginCommand to equal the SDK profile's login text | received {received:?}"
    );
    assert_eq!(
        received, "agy acp --login",
        "expected the documented sign-in command"
    );
}

#[test]
fn descriptor_matches_the_adopted_vendor_login_metadata() {
    assert_eq!(
        crate::login::command("codex"),
        mango_agent_codex::harness::CODEX_LOGIN_HINT
    );
    assert_eq!(
        crate::login::command("claude"),
        mango_agent_claude::pinned::LOGIN_COMMAND
    );
    assert_eq!(
        crate::login::command("cursor"),
        mango_agent_acp::builtin_profile("cursor")
            .unwrap()
            .login_text()
    );
}
