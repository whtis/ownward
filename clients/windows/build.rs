fn main() {
    println!("cargo:rerun-if-env-changed=OWNWARD_BUILD_NUMBER");
    println!("cargo:rerun-if-env-changed=OWNWARD_APP_VERSION");

    #[cfg(feature = "desktop-shell")]
    {
        tauri_build::try_build(
            tauri_build::Attributes::new().app_manifest(
                tauri_build::AppManifest::new().commands(&["desktop_post"]),
            ),
        )
        .expect("failed to run tauri-build");
    }
}
