use std::path::PathBuf;

fn main() {
    let manifest_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let repo_root = manifest_dir.parent().unwrap();
    let dist_assets = repo_root
        .join("dist")
        .join("assets")
        .join("characters")
        .join("mecha_shark");
    let dist_manifest = dist_assets.join("manifest.json");

    println!("cargo:rerun-if-changed={}", dist_manifest.display());
    println!(
        "cargo:rerun-if-changed={}",
        repo_root.join("src-tauri").join("icons").join("icon.ico").display()
    );

    if !dist_manifest.is_file() {
        panic!(
            "Missing staged assets at {}. Run `node scripts/stage_frontend.mjs` first.",
            dist_manifest.display()
        );
    }
}
