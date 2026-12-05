use std::path::Path;

fn main() {
    // THIRD_PARTY_NOTICES.md is bundled, so tauri_build needs it to exist. `tauri build` writes the real one first
    // (beforeBuildCommand); dev builds, cargo check and cargo test get this placeholder instead.
    let notices = Path::new("../THIRD_PARTY_NOTICES.md");
    if !notices.exists() {
        std::fs::write(
            notices,
            "# Third-party notices\n\nNot generated for this build: run `node scripts/notices.mjs`.\n",
        )
        .expect("could not write a placeholder THIRD_PARTY_NOTICES.md");
    }
    tauri_build::build()
}
