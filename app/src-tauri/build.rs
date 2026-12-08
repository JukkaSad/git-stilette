fn main() {
    // The icons are embedded by generate_context!, which Cargo does not track:
    // rerun on icon changes so the app is recompiled with them.
    println!("cargo:rerun-if-changed=icons");
    tauri_build::build()
}
