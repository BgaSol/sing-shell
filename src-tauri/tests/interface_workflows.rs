#![cfg(feature = "test-fixtures")]
mod support;
use sing_shell::{
    profile::{
        change::Change,
        routing::{Action, Match, Policy},
    },
    settings::SettingsStore,
    updates::Component,
};
struct Store {
    root: std::path::PathBuf,
    store: Option<SettingsStore>,
}
static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
impl Store {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!(
            "sing-shell-interface-{}-{}-{}",
            std::process::id(),
            sing_shell::logs::now(),
            NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ));
        let store = SettingsStore::open(root.clone()).unwrap();
        Self {
            root,
            store: Some(store),
        }
    }
}
impl Drop for Store {
    fn drop(&mut self) {
        self.store.take();
        let _ = std::fs::remove_dir_all(&self.root);
    }
}
fn custom() -> Policy {
    Policy {
        id: "test-rule".into(),
        name: "".into(),
        enabled: true,
        exit: Action::Direct,
        bypass_tun: false,
        r#match: Match::Custom {
            domains: vec![],
            ip_cidrs: vec!["192.0.2.7".into()],
        },
    }
}
#[test]
fn rule_operations_are_atomic_and_undo_keeps_later_changes_and_source_preferences() {
    let c = Store::new();
    let s = c.store.as_ref().unwrap();
    let mut pref = s.snapshot().rule_preferences[0].clone();
    pref.automatic = false;
    pref.interval_hours = 168;
    s.rule_preference(pref.clone()).unwrap();
    let (_, removed) = s
        .change_routing(
            0,
            Change::Remove {
                id: "cn-domain".into(),
            },
        )
        .unwrap();
    let baseline = s.snapshot();
    let (saved, _) = s
        .change_routing(
            1,
            Change::Default {
                exit: Action::Direct,
            },
        )
        .unwrap();
    assert_eq!(saved.profile.routing.default_exit, Action::Direct);
    assert_eq!(
        saved.profile.routing.policies,
        baseline.profile.routing.policies
    );
    assert_eq!(
        serde_json::to_value(&saved.rule_preferences).unwrap(),
        serde_json::to_value(&baseline.rule_preferences).unwrap()
    );
    let (saved, _) = s
        .change_routing(
            2,
            Change::Restore {
                removed: removed.unwrap(),
            },
        )
        .unwrap();
    assert_eq!(saved.profile.routing.default_exit, Action::Direct);
    assert_eq!(saved.profile.routing.policies[0].id, "cn-domain");
    assert!(
        !saved
            .rule_preferences
            .iter()
            .find(|p| p.source_id == pref.source_id)
            .unwrap()
            .automatic
    );
    let before = std::fs::read(c.root.join("settings.json")).unwrap();
    assert!(s
        .change_routing(
            3,
            Change::AddSources {
                ids: vec!["google".into(), "google".into()]
            }
        )
        .is_err());
    assert_eq!(std::fs::read(c.root.join("settings.json")).unwrap(), before);
    assert_eq!(s.snapshot().routing_revision, 3);
    assert!(s
        .change_routing(
            2,
            Change::Default {
                exit: Action::Proxy
            }
        )
        .is_err());
}
#[test]
fn custom_save_normalizes_once_and_proxy_clears_bypass() {
    let c = Store::new();
    let s = c.store.as_ref().unwrap();
    let mut p = custom();
    p.bypass_tun = true;
    let (saved, _) = s.change_routing(0, Change::Add { policy: p }).unwrap();
    let p = saved.profile.routing.policies.last().unwrap();
    assert!(!p.name.is_empty());
    assert!(p.bypass_tun);
    let (saved, _) = s
        .change_routing(
            1,
            Change::Exit {
                id: "test-rule".into(),
                exit: Action::Proxy,
            },
        )
        .unwrap();
    assert!(!saved.profile.routing.policies.last().unwrap().bypass_tun);
    let before = saved.routing_revision;
    let mut bad = custom();
    bad.id = "bad".into();
    bad.r#match = Match::Custom {
        domains: vec![],
        ip_cidrs: vec![],
    };
    assert!(s
        .change_routing(before, Change::Add { policy: bad })
        .is_err());
    assert_eq!(s.snapshot().routing_revision, before);
}

#[test]
fn reorder_moves_by_anchor_once_preserving_policies_and_source_preferences() {
    let c = Store::new();
    let s = c.store.as_ref().unwrap();
    s.change_routing(0, Change::Add { policy: custom() })
        .unwrap();
    let baseline = s.snapshot();
    let change: Change = serde_json::from_value(serde_json::json!({
        "kind":"reorder", "id":"cn-domain", "beforeId":null
    }))
    .unwrap();
    let (saved, _) = s.change_routing(1, change).unwrap();
    assert_eq!(saved.routing_revision, 2);
    assert_eq!(
        saved
            .profile
            .routing
            .policies
            .iter()
            .map(|p| p.id.as_str())
            .collect::<Vec<_>>(),
        ["cn-ip", "test-rule", "cn-domain"]
    );
    assert_eq!(
        serde_json::to_value(&saved.rule_preferences).unwrap(),
        serde_json::to_value(&baseline.rule_preferences).unwrap()
    );
    for p in &baseline.profile.routing.policies {
        assert_eq!(
            saved
                .profile
                .routing
                .policies
                .iter()
                .find(|v| v.id == p.id)
                .unwrap(),
            p
        );
    }
    let (saved, _) = s
        .change_routing(
            2,
            Change::Reorder {
                id: "cn-domain".into(),
                before_id: Some("cn-ip".into()),
            },
        )
        .unwrap();
    assert_eq!(saved.profile.routing, baseline.profile.routing);
    let before = std::fs::read(c.root.join("settings.json")).unwrap();
    for (id, before_id) in [
        ("missing", None),
        ("cn-ip", Some("missing")),
        ("cn-ip", Some("cn-ip")),
    ] {
        assert!(s
            .change_routing(
                3,
                Change::Reorder {
                    id: id.into(),
                    before_id: before_id.map(Into::into)
                }
            )
            .is_err());
        assert_eq!(std::fs::read(c.root.join("settings.json")).unwrap(), before);
        assert_eq!(s.snapshot().routing_revision, 3);
    }
    assert!(s
        .change_routing(
            2,
            Change::Reorder {
                id: "cn-ip".into(),
                before_id: None
            }
        )
        .is_err());
    assert_eq!(std::fs::read(c.root.join("settings.json")).unwrap(), before);
}

#[test]
fn bypass_is_a_validated_field_write_and_never_rewrites_match_conditions() {
    use sing_shell::profile::routing::Domain;
    let c = Store::new();
    let s = c.store.as_ref().unwrap();
    let mut p = custom();
    p.r#match = Match::Custom {
        domains: vec![Domain {
            value: "example.com".into(),
            include_subdomains: true,
        }],
        ip_cidrs: vec![],
    };
    s.change_routing(0, Change::Add { policy: p }).unwrap();
    let before = std::fs::read(c.root.join("settings.json")).unwrap();
    let issue = s
        .change_routing(
            1,
            Change::Bypass {
                id: "test-rule".into(),
                enabled: true,
            },
        )
        .err()
        .unwrap();
    assert_eq!(issue.policy_id.as_deref(), Some("test-rule"));
    assert_eq!(issue.field.as_deref(), Some("domain"));
    assert_eq!(issue.index, Some(0));
    assert_eq!(std::fs::read(c.root.join("settings.json")).unwrap(), before);
    let mut p = s
        .snapshot()
        .profile
        .routing
        .policies
        .last()
        .unwrap()
        .clone();
    if let Match::Custom { domains, .. } = &mut p.r#match {
        domains[0].include_subdomains = false;
    }
    s.change_routing(1, Change::Edit { policy: p }).unwrap();
    let baseline = s.snapshot();
    let (saved, _) = s
        .change_routing(
            2,
            Change::Bypass {
                id: "test-rule".into(),
                enabled: true,
            },
        )
        .unwrap();
    let mut expected = baseline.profile.routing.clone();
    expected.policies.last_mut().unwrap().bypass_tun = true;
    assert_eq!(saved.profile.routing, expected);
    let (saved, _) = s
        .change_routing(
            3,
            Change::Enabled {
                id: "test-rule".into(),
                enabled: false,
            },
        )
        .unwrap();
    assert!(saved.profile.routing.policies.last().unwrap().bypass_tun);
    assert!(
        sing_shell::profile::bypass::Targets::collect(&saved.profile.routing)
            .unwrap()
            .domains
            .is_empty()
    );
    let (saved, _) = s
        .change_routing(
            4,
            Change::Exit {
                id: "test-rule".into(),
                exit: Action::Proxy,
            },
        )
        .unwrap();
    assert!(!saved.profile.routing.policies.last().unwrap().bypass_tun);
    for id in ["test-rule", "cn-ip", "missing"] {
        assert!(s
            .change_routing(
                5,
                Change::Bypass {
                    id: id.into(),
                    enabled: true
                }
            )
            .is_err());
    }
    assert_eq!(s.snapshot().routing_revision, 5);
}

#[test]
fn failed_reorder_disk_write_does_not_publish_the_candidate() {
    let c = Store::new();
    let s = c.store.as_ref().unwrap();
    s.change_routing(0, Change::Add { policy: custom() })
        .unwrap();
    let baseline = s.snapshot();
    std::fs::rename(c.root.join("settings.json"), c.root.join("original.json")).unwrap();
    std::fs::create_dir(c.root.join("settings.json")).unwrap();
    assert!(s
        .change_routing(
            1,
            Change::Reorder {
                id: "cn-domain".into(),
                before_id: None
            }
        )
        .is_err());
    assert_eq!(s.snapshot().routing_revision, baseline.routing_revision);
    assert_eq!(s.snapshot().profile.routing, baseline.profile.routing);
    assert!(c.root.join("original.json").is_file());
}
#[test]
fn independent_update_toggles_do_not_overwrite_an_open_network_editor() {
    let c = Store::new();
    let s = c.store.as_ref().unwrap();
    let mut network = s.snapshot().update_preferences.network;
    s.automatic_updates(Component::App, true, false).unwrap();
    network.fallback_enabled = false;
    let saved = s.network_preferences(0, network.clone()).unwrap();
    assert!(!saved.update_preferences.automatic);
    assert!(!saved.update_preferences.network.fallback_enabled);
    assert_eq!(saved.update_preferences.network.revision, 1);
    s.automatic_updates(Component::Engine, true, false).unwrap();
    assert!(s.network_preferences(0, network).is_err());
    assert!(!s.snapshot().update_preferences.automatic_core);
}
#[test]
fn mode_and_resume_are_committed_together_and_raw_routing_is_read_only() {
    let c = Store::new();
    let s = c.store.as_ref().unwrap();
    s.resume(true).unwrap();
    s.change_mode(0, sing_shell::profile::Mode::ExternalConfig, false, None)
        .unwrap();
    let saved = s.snapshot();
    assert!(!saved.startup.resume_core);
    assert_eq!(saved.nodes_revision, 1);
    assert!(s
        .change_routing(
            0,
            Change::Default {
                exit: Action::Direct
            }
        )
        .is_err());
    assert_eq!(s.snapshot().routing_revision, 0);
}

#[test]
fn returning_to_tun_checks_official_core_before_stopping_and_releases_the_real_process() {
    let directory = Store::new();
    let core = support::TestCore::open(directory.root.join("session")).unwrap();
    let fixture = std::path::Path::new(env!("CARGO_BIN_EXE_core-fixture"));
    core.select_core(fixture).unwrap();
    let config = directory.root.join("config.json");
    std::fs::write(&config, "{}").unwrap();
    core.import_config(&config).unwrap();
    core.start().unwrap();
    let before = core.store.snapshot();
    let pid = core.runtime.snapshot().pid.unwrap();
    assert!(core.session.use_tun(before.nodes_revision).is_err());
    assert_eq!(core.runtime.snapshot().pid, Some(pid));
    let reference = sing_shell::settings::ManagedRef {
        version: "1.14.4".into(),
        target: sing_shell::TARGET.into(),
        hash: Some(sing_shell::core::package::hash(fixture).unwrap()),
        source: None,
    };
    let program = sing_shell::settings::managed_path(&core.store.root, &reference).unwrap();
    std::fs::create_dir_all(program.parent().unwrap()).unwrap();
    std::fs::copy(fixture, &program).unwrap();
    core.store
        .core(before.core_revision, |s| {
            s.managed.active = Some(reference);
            Ok(())
        })
        .unwrap();
    let saved = core.store.snapshot();
    core.session.use_tun(saved.nodes_revision).unwrap();
    assert!(core.runtime.snapshot().pid.is_none());
    let saved = core.store.snapshot();
    assert!(saved.managed());
    assert!(saved.profile.mode == sing_shell::profile::Mode::Generated);
    assert!(!saved.startup.resume_core);
    drop(core);
}

#[test]
fn config_import_commits_mode_and_revokes_old_resume_only_after_validation() {
    let directory = Store::new();
    let core = support::TestCore::open(directory.root.join("session")).unwrap();
    core.select_core(std::path::Path::new(env!("CARGO_BIN_EXE_core-fixture")))
        .unwrap();
    let config = directory.root.join("config.json");
    std::fs::write(&config, "{}").unwrap();
    core.import_config(&config).unwrap();
    core.store.resume(true).unwrap();
    let before = core.store.snapshot();
    let invalid = directory.root.join("invalid.json");
    std::fs::write(&invalid, r#"{"invalid":true}"#).unwrap();
    assert!(core.import_config(&invalid).is_err());
    let failed = core.store.snapshot();
    assert_eq!(failed.nodes_revision, before.nodes_revision);
    assert_eq!(failed.config_path, before.config_path);
    assert!(failed.startup.resume_core);
    core.import_config(&config).unwrap();
    let saved = core.store.snapshot();
    assert_eq!(saved.nodes_revision, before.nodes_revision + 1);
    assert!(!saved.startup.resume_core);
    assert!(saved.profile.mode == sing_shell::profile::Mode::ExternalConfig);
    assert!(core.runtime.snapshot().pid.is_none());
}

#[test]
fn a_stale_return_to_tun_does_not_change_configuration_or_resume_intent() {
    let directory = Store::new();
    let core = support::TestCore::open(directory.root.join("session")).unwrap();
    core.store.resume(true).unwrap();
    let before = core.store.snapshot();
    assert!(core.session.use_tun(before.nodes_revision + 1).is_err());
    let after = core.store.snapshot();
    assert_eq!(after.nodes_revision, before.nodes_revision);
    assert!(after.startup.resume_core);
    assert!(after.profile.mode == sing_shell::profile::Mode::ExternalConfig);
}

#[test]
fn a_stale_config_selection_cannot_commit_after_the_file_dialog() {
    let directory = Store::new();
    let core = support::TestCore::open(directory.root.join("session")).unwrap();
    let saved = core.store.snapshot();
    let config = directory.root.join("config.json");
    std::fs::write(&config, "{}").unwrap();
    core.store
        .profile(saved.nodes_revision, |_| Ok(()))
        .unwrap();
    assert!(core
        .session
        .import_config(&config, saved.nodes_revision, saved.core_revision)
        .is_err());
    assert!(core.store.snapshot().pending_config_path.is_none());
    assert!(core.store.snapshot().config_path.is_none());
}
