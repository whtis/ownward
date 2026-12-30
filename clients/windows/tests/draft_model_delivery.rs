//! 只验证原生宿主负责的两段逻辑。WebView2 的页面验收另行记录。
use ownward_windows::{
    connection::{
        build_bridge_state_json, same_origin, ConnectionMode, MemoryTokenStore,
        PersistedConnectionConfig, ServerProfile, TokenStore,
    },
    supervisor::{CurrentReleasePointer, LocalServiceSupervisor, WindowsPaths},
    updater::{UpdaterPreferences, UpdaterSnapshot},
};
use std::fs::{self, File};
use std::io::Write;
use std::path::Path;
use zip::{write::SimpleFileOptions, ZipWriter};

// 极小的内置主机。只走真实解包和指针切换，不启动守护进程。
fn package(path: &Path, page: &str) {
    let mut zip = ZipWriter::new(File::create(path).unwrap());
    for file in ["src/daemon.ts", "web/dist/index.html"] {
        zip.start_file(file, SimpleFileOptions::default()).unwrap();
        zip.write_all(page.as_bytes()).unwrap();
    }
    zip.finish().unwrap();
}

#[test]
fn bundled_host_needs_a_higher_build_to_serve_changed_pages() {
    // 从 Ownward 会话跑测试时，不能让源码模式覆盖模拟包，尤其不能触碰真实配置。
    if std::env::var_os("OWNWARD_SOURCE_ROOT").is_some() {
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "bundled_host_needs_a_higher_build_to_serve_changed_pages",
            ])
            .env_remove("OWNWARD_SOURCE_ROOT")
            .status()
            .unwrap();
        assert!(status.success());
        return;
    }
    let tmp = std::env::temp_dir().join(format!("ownward-pages-{}", std::process::id()));
    fs::create_dir(&tmp).unwrap();
    let paths = WindowsPaths {
        program_dir: tmp.join("program"),
        state_root: tmp.join("state"),
        data_root: tmp.join("data"),
        releases_dir: tmp.join("releases"),
        current_pointer_file: tmp.join("current.json"),
        connection_file: tmp.join("connection.json"),
        updater_prefs_file: tmp.join("prefs.json"),
        updates_cache_dir: tmp.join("updates"),
        home_dir: tmp.clone(),
    };
    let resources = paths.program_dir.join("resources");
    fs::create_dir_all(&resources).unwrap();
    let mut supervisor = LocalServiceSupervisor::new(paths);
    for (page, build, expected) in [
        ("A", 10, "A"),
        ("B", 10, "A"),
        ("B", 11, "B"),
        ("C", 11, "B"),
        ("C", 12, "C"),
    ] {
        package(&resources.join("runtime.zip"), page);
        let (dir, _) = supervisor.ensure_release_unpacked("1.0.0", build).unwrap();
        for file in ["src/daemon.ts", "web/dist/index.html"] {
            assert_eq!(fs::read_to_string(dir.join(file)).unwrap(), expected);
        }
    }
    assert!(supervisor.rollback_if_available().unwrap());
    let restored = CurrentReleasePointer::load(&supervisor.paths.current_pointer_file).unwrap();
    assert_eq!(restored.build, 11);
    fs::remove_dir_all(tmp).unwrap();
}

#[test]
fn desktop_bridge_follows_the_selected_host_with_the_same_client_build() {
    let mut cfg = PersistedConnectionConfig::default();
    let tokens = MemoryTokenStore::default();
    for id in ["one", "two"] {
        cfg.profiles.push(ServerProfile {
            id: id.into(),
            url: format!("https://{id}.example:8443"),
            name: id.into(),
            last_connected_at: None,
        });
        tokens.save_token(id, &format!("fake-secret-{id}")).unwrap();
    }
    let snapshot = UpdaterSnapshot::idle(&UpdaterPreferences::default(), true);
    let mut previous = String::new();
    for (id, expected) in [
        (None, "http://127.0.0.1:4811"),
        (Some("one"), "https://one.example:8443"),
        (Some("two"), "https://two.example:8443"),
        (None, "http://127.0.0.1:4811"),
    ] {
        cfg.mode = if id.is_some() {
            ConnectionMode::Remote
        } else {
            ConnectionMode::Local
        };
        cfg.active_profile_id = id.map(String::from);
        let state = build_bridge_state_json(&cfg, &tokens, 4811, "1.0.0", 10, "bundled", &snapshot);
        assert_eq!(state["serverOrigin"], expected);
        assert!(!state.to_string().contains("fake-secret-"));
        let page = format!("{expected}/api/providers/draft-model-page?v=1&lang=zh");
        assert!(same_origin(&page, expected));
        assert!(!same_origin(&page, &previous));
        previous = expected.into();
    }
}
