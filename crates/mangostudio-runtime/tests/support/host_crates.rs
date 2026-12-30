//! Which crates the source-scanning boundary tests read.

use std::path::{Path, PathBuf};

/// The crates that make up the runtime host as `(crate name, crate directory)`. Every directory is
/// its own `CARGO_MANIFEST_DIR` join so `scripts/lib/crate-inputs.ts` records these three crates as
/// inputs of these tests, not the whole `crates/` directory (which would force every crate edit to
/// select the rust lane through it).
pub fn host_crates() -> [(&'static str, PathBuf); 3] {
    [
        (
            "mangostudio-runtime",
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../mangostudio-runtime"),
        ),
        (
            "mangostudio-runtime-core",
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../mangostudio-runtime-core"),
        ),
        (
            "mangostudio-runtime-cold",
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../mangostudio-runtime-cold"),
        ),
    ]
}
