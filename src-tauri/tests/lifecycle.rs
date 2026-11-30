#![cfg(feature = "test-fixtures")]

mod support;
use std::{
    fs,
    net::{TcpListener, TcpStream},
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use support::TestCore as Core;

struct Directory(PathBuf);

static NEXT_DIRECTORY: AtomicU64 = AtomicU64::new(0);

impl Directory {
    fn new() -> Self {
        let id = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        // Clock precision alone does not distinguish concurrent tests on macOS.
        let sequence = NEXT_DIRECTORY.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "sing-shell test-{}-{id}-{sequence}",
            std::process::id()
        ));
        fs::create_dir(&path).unwrap();
        Self(path)
    }
    fn config(&self, value: serde_json::Value) -> PathBuf {
        let path = self.0.join("配置 with spaces.json");
        fs::write(&path, value.to_string()).unwrap();
        path
    }
}

impl Drop for Directory {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn concurrent_tests_use_distinct_directories() {
    let barrier = std::sync::Arc::new(std::sync::Barrier::new(8));
    let threads: Vec<_> = (0..8)
        .map(|_| {
            let barrier = barrier.clone();
            thread::spawn(move || {
                barrier.wait();
                Directory::new()
            })
        })
        .collect();
    let directories: Vec<_> = threads
        .into_iter()
        .map(|thread| thread.join().unwrap())
        .collect();
    let paths: std::collections::HashSet<_> =
        directories.iter().map(|directory| &directory.0).collect();
    assert_eq!(paths.len(), directories.len());
}

fn fixture() -> &'static Path {
    Path::new(env!("CARGO_BIN_EXE_core-fixture"))
}

fn wait(mut predicate: impl FnMut() -> bool) {
    let start = Instant::now();
    while !predicate() {
        assert!(start.elapsed() < Duration::from_secs(5), "timed out");
        thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn imports_persists_runs_and_releases_the_listener() {
    let directory = Directory::new();
    let core = Core::open(directory.0.join("data")).unwrap();
    core.select_core(fixture()).unwrap();
    fs::write(directory.0.join("relative.txt"), "relative data").unwrap();
    let port = TcpListener::bind(("127.0.0.1", 0))
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let config = directory.config(serde_json::json!({"port":port,"relativeFile":"relative.txt"}));
    let original = fs::read(&config).unwrap();
    core.import_config(&config).unwrap();
    core.start().unwrap();
    wait(|| TcpStream::connect(("127.0.0.1", port)).is_ok());
    assert_eq!(core.snapshot().unwrap().status, "running");
    assert!(core.start().unwrap_err().contains("已在运行"));
    assert!(core.import_config(&config).unwrap_err().contains("先停止"));
    wait(|| {
        core.snapshot()
            .unwrap()
            .logs
            .iter()
            .any(|log| log.text() == "fixture stderr")
    });
    assert!(core
        .snapshot()
        .unwrap()
        .logs
        .iter()
        .all(|log| log.text().len() <= 8192));
    core.stop().unwrap();
    assert_eq!(core.snapshot().unwrap().status, "stopped");
    let _listener = TcpListener::bind(("127.0.0.1", port)).unwrap();
    assert_eq!(fs::read(&config).unwrap(), original);
    drop(core);
    let restored = Core::open(directory.0.join("data")).unwrap();
    assert_eq!(
        restored.snapshot().unwrap().settings.config_path.unwrap(),
        config.canonicalize().unwrap()
    );
    assert_eq!(restored.snapshot().unwrap().status, "stopped");
}

#[test]
fn failed_import_preserves_previous_configuration_and_changed_configs_are_rechecked() {
    let directory = Directory::new();
    let core = Core::open(directory.0.join("data")).unwrap();
    assert!(core.start().is_err());
    assert_eq!(core.snapshot().unwrap().status, "failed");
    assert!(core.select_core(Path::new("relative-program")).is_err());
    core.select_core(fixture()).unwrap();
    assert_eq!(core.snapshot().unwrap().status, "stopped");
    assert!(core.snapshot().unwrap().error.is_none());
    let config = directory.config(serde_json::json!({}));
    core.import_config(&config).unwrap();
    core.runtime.report("previous failed operation".into());
    core.core.check().unwrap();
    assert!(core.snapshot().unwrap().error.is_none());
    let settings = fs::read(directory.0.join("data/settings.json")).unwrap();
    fs::write(&config, r#"{"invalid":true}"#).unwrap();
    assert!(core
        .import_config(&config)
        .unwrap_err()
        .contains("校验失败"));
    assert_eq!(
        fs::read(directory.0.join("data/settings.json")).unwrap(),
        settings
    );
    assert!(core.start().is_err());
    assert!(core.snapshot().unwrap().pid.is_none());
    assert!(core
        .snapshot()
        .unwrap()
        .logs
        .iter()
        .any(|log| log.text().contains("invalid configuration")));
}

#[test]
fn unexpected_exit_is_reported_and_core_can_be_restarted() {
    let directory = Directory::new();
    let core = Core::open(directory.0.join("data")).unwrap();
    core.select_core(fixture()).unwrap();
    let config = directory.config(serde_json::json!({"exit":true}));
    core.import_config(&config).unwrap();
    assert!(core.start().is_err());
    wait(|| core.snapshot().unwrap().status == "failed");
    assert!(core.snapshot().unwrap().error.unwrap().contains("意外退出"));
    fs::write(config, "{}").unwrap();
    core.start().unwrap();
    assert_eq!(core.snapshot().unwrap().status, "running");
    core.stop().unwrap();
}

#[test]
fn dropping_the_application_stops_the_core() {
    let directory = Directory::new();
    let core = Core::open(directory.0.join("data")).unwrap();
    core.select_core(fixture()).unwrap();
    let port = TcpListener::bind(("127.0.0.1", 0))
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let config = directory.config(serde_json::json!({"port":port}));
    core.import_config(&config).unwrap();
    core.start().unwrap();
    wait(|| TcpStream::connect(("127.0.0.1", port)).is_ok());
    drop(core);
    let _listener = TcpListener::bind(("127.0.0.1", port)).unwrap();
}

#[test]
fn corrupted_settings_are_not_overwritten_even_after_stop() {
    let directory = Directory::new();
    fs::write(directory.0.join("settings.json"), "broken settings").unwrap();
    let core = Core::open(directory.0.clone()).unwrap();
    assert_eq!(core.snapshot().unwrap().status, "failed");
    assert!(core.stop().unwrap_err().contains("恢复状态保存失败"));
    assert!(core.select_core(fixture()).is_err());
    assert_eq!(
        fs::read_to_string(directory.0.join("settings.json")).unwrap(),
        "broken settings"
    );
}

#[test]
fn a_second_instance_cannot_manage_the_same_data_directory() {
    let directory = Directory::new();
    let core = Core::open(directory.0.clone()).unwrap();
    assert!(Core::open(directory.0.clone()).is_err());
    drop(core);
    assert!(Core::open(directory.0.clone()).is_ok());
}

#[test]
fn legacy_settings_are_preserved_and_never_started_implicitly() {
    let directory = Directory::new();
    let original = br#"{"corePath":"external.exe","configPath":"private.json"}"#;
    fs::write(directory.0.join("settings.json"), original).unwrap();
    let core = Core::open(directory.0.clone()).unwrap();
    assert!(core.store.error().is_some());
    assert!(core.runtime.snapshot().pid.is_none());
    assert_eq!(
        fs::read(directory.0.join("settings.json")).unwrap(),
        original
    );
}
#[test]
fn slow_validation_can_be_cancelled_without_blocking_snapshots_or_preferences() {
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    };
    let directory = Directory::new();
    let core = Core::open(directory.0.join("data")).unwrap();
    core.select_core(fixture()).unwrap();
    let config = directory.config(serde_json::json!({}));
    core.import_config(&config).unwrap();
    fs::write(config, r#"{"checkDelayMs":10000}"#).unwrap();
    let core = Arc::new(core);
    let cancel = Arc::new(AtomicBool::new(false));
    let worker = {
        let core = core.clone();
        let cancel = cancel.clone();
        thread::spawn(move || {
            core.runtime.validate(
                fixture(),
                core.store.snapshot().config_path.as_ref().unwrap(),
                &cancel,
            )
        })
    };
    thread::sleep(Duration::from_millis(100));
    let revision = core.store.snapshot().preferences_revision;
    let mut prefs = core.store.snapshot().update_preferences;
    prefs.automatic = false;
    core.store.preferences(revision, prefs.clone()).unwrap();
    assert_eq!(core.snapshot().unwrap().status, "stopped");
    assert!(
        !worker.is_finished(),
        "preferences must commit while validation is still running"
    );
    let cancelled_at = Instant::now();
    cancel.store(true, Ordering::Release);
    assert!(worker.join().unwrap().unwrap_err().contains("取消"));
    assert!(cancelled_at.elapsed() < Duration::from_secs(5));
    assert!(core.store.preferences(revision, prefs).is_err());
}

#[test]
fn close_seals_admission_and_cancels_real_inflight_owners() {
    use sing_shell::{
        app::{Admission, Kind},
        updates::Component,
    };
    use std::sync::{atomic::Ordering, Arc};
    let gate = Arc::new(Admission::default());
    let runtime = gate.begin(Kind::Runtime).unwrap();
    let download = gate.begin(Kind::Download(Component::App)).unwrap();
    assert!(gate.begin(Kind::Runtime).is_err());
    assert!(gate.begin(Kind::Check).is_err());
    gate.close().unwrap();
    assert!(gate.close().is_err());
    assert!(runtime.cancel.load(Ordering::Acquire));
    assert!(download.cancel.load(Ordering::Acquire));
    assert!(gate.begin(Kind::Selection).is_err());
    drop(runtime);
    drop(download);
    gate.wait().unwrap();
    gate.reopen();
    assert!(gate.begin(Kind::Selection).is_ok());
}

#[test]
fn connection_edits_exclude_network_operations_but_never_exclude_stop() {
    use sing_shell::app::{Admission, Kind};
    use std::sync::Arc;
    let gate = Arc::new(Admission::default());
    let edit = gate.begin(Kind::ConnectionEdit).unwrap();
    for kind in [
        Kind::Runtime,
        Kind::Selection,
        Kind::NodeRemoval,
        Kind::ConnectionEdit,
    ] {
        assert!(gate.begin(kind).is_err());
    }
    let metadata = gate.begin(Kind::Profile).unwrap();
    let stop = gate.begin(Kind::Stop).unwrap();
    assert!(gate.begin(Kind::ConnectionEdit).is_err());
    drop(stop);
    drop(metadata);
    drop(edit);
    for kind in [
        Kind::Runtime,
        Kind::Selection,
        Kind::NodeRemoval,
        Kind::Stop,
    ] {
        let owner = gate.begin(kind).unwrap();
        assert!(gate.begin(Kind::ConnectionEdit).is_err());
        drop(owner);
    }
    assert!(gate.begin(Kind::ConnectionEdit).is_ok());
}

#[test]
fn unknown_settings_schema_is_preserved() {
    let directory = Directory::new();
    let original = r#"{"schemaVersion":99,"important":"preserve"}"#;
    fs::write(directory.0.join("settings.json"), original).unwrap();
    let core = Core::open(directory.0.clone()).unwrap();
    assert!(core.store.error().is_some());
    assert!(core.store.core(0, |_| Ok(())).is_err());
    assert_eq!(
        fs::read_to_string(directory.0.join("settings.json")).unwrap(),
        original
    );
}

#[test]
fn colored_process_logs_are_normalized_before_paging_and_capture_stays_raw() {
    use sing_shell::logs::{Color, Cursor};
    let directory = Directory::new();
    let core = Core::open(directory.0.join("data")).unwrap();
    core.select_core(fixture()).unwrap();
    core.runtime.logs.redact(vec!["demo-token".into()]);
    let config = directory.config(serde_json::json!({"coloredLogs": true}));
    core.import_config(&config).unwrap();
    core.start().unwrap();
    wait(|| {
        core.runtime
            .logs
            .snapshot()
            .iter()
            .any(|l| l.text().contains("[已隐藏]"))
    });
    let logs = core.runtime.logs.snapshot();
    let colored = logs.iter().find(|l| l.text().contains("[已隐藏]")).unwrap();
    assert_eq!(colored.text(), "INFO 中文👩‍💻 [已隐藏]");
    assert_eq!(colored.parts[0].color, Some(Color::Cyan));
    assert!(logs
        .iter()
        .all(|l| !l.text().contains('\u{fffd}') && !l.text().contains('\u{1b}')));
    let page = core
        .session
        .read_logs(
            Some(Cursor {
                stream_id: "old-worker".into(),
                sequence: 99999,
            }),
            None,
            100,
        )
        .unwrap();
    assert_eq!(page.stream_id, "local");
    assert!(!page.page.items.is_empty());
    core.stop().unwrap();
    let captured = core
        .runtime
        .format_config(
            fixture(),
            &config,
            &std::sync::atomic::AtomicBool::new(false),
        )
        .unwrap();
    assert_eq!(captured.trim(), r#"{"literal":"\u001b[31m","text":"中文"}"#);
    assert!(!core
        .runtime
        .logs
        .snapshot()
        .iter()
        .any(|l| l.text().contains("literal")));
}
