use base64::{engine::general_purpose::STANDARD, Engine};
use sing_shell::{
    app::{Application, Kind},
    profile::{
        self,
        catalog::{self, NodeOrigin},
        ConnectionInput,
    },
    settings::{Settings, SettingsStore},
};
use std::{
    fs,
    io::{Read, Write},
    net::TcpListener,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    thread,
    time::{Duration, Instant},
};
static NEXT: AtomicU64 = AtomicU64::new(0);
struct Fixture {
    app: Arc<Application>,
    root: std::path::PathBuf,
}
impl Fixture {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!(
            "sing-shell-subscriptions-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        let app = Arc::new(Application::open(root.clone(), "0.13.0".into()).unwrap());
        Self { app, root }
    }
    fn prepare(&self, content: &str) -> (String, u64) {
        let url = server(200, content.as_bytes().to_vec(), 0, None);
        let receipt = self
            .app
            .subscriptions
            .prepare("".into(), url, None, 0)
            .unwrap();
        let task = wait(&self.app, receipt.operation_id);
        assert_eq!(task.phase, "ready", "{:?}", task.error);
        let ticket = task.preview.unwrap().ticket;
        let (id, _) = self.app.profiles.commit_subscription(ticket).unwrap();
        (id, ticket)
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}
fn server(status: u16, body: Vec<u8>, delay: u64, location: Option<&str>) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let url = format!(
        "http://{}/subscribe?token=PRIVATE-URL-CANARY",
        listener.local_addr().unwrap()
    );
    let location = location.map(str::to_owned);
    thread::spawn(move || {
        let until = Instant::now() + Duration::from_secs(5);
        while Instant::now() < until {
            if let Ok((mut connection, _)) = listener.accept() {
                connection.set_nonblocking(false).unwrap();
                connection
                    .set_read_timeout(Some(Duration::from_secs(2)))
                    .unwrap();
                let mut request = Vec::new();
                while !request.ends_with(b"\r\n\r\n") && request.len() < 16384 {
                    let mut bytes = [0; 1024];
                    match connection.read(&mut bytes) {
                        Ok(0) | Err(_) => break,
                        Ok(count) => request.extend_from_slice(&bytes[..count]),
                    }
                }
                thread::sleep(Duration::from_millis(delay));
                let header = format!(
                    "HTTP/1.1 {status} Test\r\nContent-Length: {}\r\nConnection: close\r\n{}\r\n",
                    body.len(),
                    location
                        .map(|v| format!("Location: {v}\r\n"))
                        .unwrap_or_default()
                );
                let _ = connection.write_all(header.as_bytes());
                let _ = connection.write_all(&body);
                break;
            }
            thread::sleep(Duration::from_millis(5));
        }
    });
    url
}
fn wait(app: &Application, id: u64) -> profile::subscriptions::Task {
    let until = Instant::now() + Duration::from_secs(5);
    loop {
        let task = app.subscriptions.snapshot();
        if task.operation_id == id && task.phase != "fetching" {
            return task;
        }
        assert!(Instant::now() < until, "task did not complete");
        thread::sleep(Duration::from_millis(10));
    }
}
fn nodes(input: &str) -> Vec<profile::Node> {
    profile::import::parse(input).unwrap().nodes
}
const LINKS:&str="trojan://private-one@hk.test:443#HongKong\nvless://550e8400-e29b-41d4-a716-446655440000@jp.test:443#Japan";

#[test]
fn subscriptions_and_manual_import_keep_separate_identity_and_never_change_routing() {
    let f = Fixture::new();
    let before = f.app.store.snapshot();
    let p = f.app.profiles.preview(LINKS).unwrap();
    f.app.profiles.commit(p.ticket, p.nodes_revision).unwrap();
    let (id, ticket) = f.prepare(LINKS);
    assert!(f.app.profiles.commit_subscription(ticket).is_err());
    let saved = f.app.store.snapshot();
    assert_eq!(saved.profile.nodes.len(), 4);
    assert_eq!(saved.profile.subscriptions[0].name, "127.0.0.1");
    assert_eq!(saved.routing_revision, before.routing_revision);
    assert_eq!(saved.connection_revision, before.connection_revision);
    assert!(saved.profile.selected_node.is_none());
    assert!(!saved.startup.resume_core);
    assert_eq!(
        saved
            .profile
            .nodes
            .iter()
            .filter(|n| n.origin.belongs_to(&id))
            .count(),
        2
    );
    let public = saved.public().to_string();
    for secret in ["PRIVATE-URL-CANARY", "private-one", "550e8400"] {
        assert!(!public.contains(secret));
    }
    assert!(f
        .app
        .profiles
        .rename(
            saved.profile.nodes[2].id.clone(),
            "local".into(),
            vec![],
            saved.nodes_revision
        )
        .is_err());
    assert!(f
        .app
        .profiles
        .delete(saved.profile.nodes[2].id.clone(), saved.nodes_revision)
        .is_err());
    assert!(f
        .app
        .subscriptions
        .prepare(
            "duplicate".into(),
            saved.profile.subscriptions[0].url.clone(),
            None,
            0
        )
        .err()
        .unwrap()
        .contains("已添加"));
}

#[test]
fn catalog_matching_preserves_exact_specs_then_only_unique_names_and_never_crosses_sources() {
    let mut p = profile::Profile::default();
    let a = profile::catalog::Subscription {
        id: "a".into(),
        name: "A".into(),
        url: "https://a.test".into(),
        revision: 1,
        updated_at: 0,
    };
    p.subscriptions.push(a);
    catalog::reconcile(&mut p, "a", nodes(LINKS)).unwrap();
    let first = p.nodes[0].clone();
    let second = p.nodes[1].clone();
    p.selected_node = Some(first.id.clone());
    let renamed = LINKS.replace("HongKong", "renamed");
    let changes = catalog::reconcile(&mut p, "a", nodes(&renamed)).unwrap();
    assert_eq!(p.nodes[0].id, first.id);
    assert_eq!(changes.added, 0);
    let changed = renamed.replace("private-one", "new-password");
    let changes = catalog::reconcile(&mut p, "a", nodes(&changed)).unwrap();
    assert_eq!(p.nodes[0].id, first.id);
    assert_eq!(changes.updated, 1);
    assert_eq!(p.selected_node, Some(first.id.clone()));
    let ambiguous = "trojan://one@first.test:443#same\ntrojan://two@second.test:443#same";
    catalog::reconcile(&mut p, "a", nodes(ambiguous)).unwrap();
    let old: Vec<_> = p.nodes.iter().map(|n| n.id.clone()).collect();
    catalog::reconcile(
        &mut p,
        "a",
        nodes(&ambiguous.replace("one@", "three@").replace("two@", "four@")),
    )
    .unwrap();
    assert!(p.nodes.iter().all(|n| !old.contains(&n.id)));
    assert!(p.selected_node.is_none());
    assert!(p.nodes.iter().all(|n| n.id != second.id));
}

#[test]
fn refresh_merges_later_selection_and_manual_changes_but_rejects_a_changed_source() {
    let f = Fixture::new();
    let (id, _) = f.prepare(LINKS);
    let initial = f.app.store.snapshot();
    let url = server(200, LINKS.replace("Japan", "Tokyo").into_bytes(), 150, None);
    f.app
        .store
        .profile(initial.nodes_revision, |p| {
            p.subscriptions[0].url = url;
            Ok(())
        })
        .unwrap();
    let receipt = f.app.subscriptions.refresh(id.clone()).unwrap();
    let latest = f.app.store.snapshot();
    f.app
        .store
        .select_node(&latest.profile.nodes[1].id, latest.nodes_revision)
        .unwrap();
    let preview = f
        .app
        .profiles
        .preview("trojan://manual@manual.test:443#mine")
        .unwrap();
    f.app
        .profiles
        .commit(preview.ticket, preview.nodes_revision)
        .unwrap();
    let task = wait(&f.app, receipt.operation_id);
    assert_eq!(task.phase, "succeeded", "{:?}", task.error);
    let saved = f.app.store.snapshot();
    assert_eq!(
        saved.profile.selected_node,
        Some(initial.profile.nodes[1].id.clone())
    );
    assert_eq!(saved.profile.nodes.len(), 3);
    assert!(saved.profile.nodes.iter().any(|n| n.name == "Tokyo"));
    let url = server(200, LINKS.into(), 150, None);
    f.app
        .store
        .profile(saved.nodes_revision, |p| {
            p.subscriptions[0].url = url;
            Ok(())
        })
        .unwrap();
    let receipt = f.app.subscriptions.refresh(id.clone()).unwrap();
    let s = f.app.store.snapshot();
    f.app
        .subscriptions
        .rename(id, "New name".into(), s.profile.subscriptions[0].revision)
        .unwrap();
    assert_eq!(wait(&f.app, receipt.operation_id).phase, "failed");
    assert!(f
        .app
        .store
        .snapshot()
        .profile
        .nodes
        .iter()
        .any(|n| n.name == "Tokyo"));
}

#[test]
fn malformed_empty_http_and_bad_utf8_responses_keep_previous_nodes_and_private_errors() {
    let f = Fixture::new();
    let (id, _) = f.prepare(LINKS);
    for (status, body) in [
        (200, b"".to_vec()),
        (200, b"<html>login</html>".to_vec()),
        (200, vec![0xff]),
        (403, b"PRIVATE-RESPONSE-CANARY".to_vec()),
        (200, format!("{LINKS}\ntrojan://missing").into_bytes()),
    ] {
        let url = server(status, body, 0, None);
        let s = f.app.store.snapshot();
        f.app
            .store
            .profile(s.nodes_revision, |p| {
                p.subscriptions[0].url = url;
                Ok(())
            })
            .unwrap();
        let before = f.app.store.snapshot();
        let receipt = f.app.subscriptions.refresh(id.clone()).unwrap();
        let task = wait(&f.app, receipt.operation_id);
        assert_eq!(task.phase, "failed");
        assert_eq!(f.app.store.snapshot().nodes_revision, before.nodes_revision);
        let text = serde_json::to_string(&task).unwrap();
        assert!(!text.contains("PRIVATE-URL-CANARY"));
        assert!(!text.contains("PRIVATE-RESPONSE-CANARY"));
    }
    assert_eq!(f.app.store.snapshot().profile.nodes.len(), 2);
}

#[test]
fn cancellation_is_scoped_and_exit_prevents_late_publication() {
    let f = Fixture::new();
    let url = server(200, LINKS.into(), 200, None);
    let first = f
        .app
        .subscriptions
        .prepare("one".into(), url, None, 0)
        .unwrap();
    f.app.subscriptions.cancel(first.operation_id);
    assert_eq!(wait(&f.app, first.operation_id).phase, "cancelled");
    let second = f
        .app
        .subscriptions
        .prepare("two".into(), server(200, LINKS.into(), 0, None), None, 0)
        .unwrap();
    f.app.subscriptions.cancel(first.operation_id);
    let task = wait(&f.app, second.operation_id);
    assert_eq!(task.phase, "ready", "{:?}", task.error);
    f.app.gate.close().unwrap();
    assert!(f
        .app
        .profiles
        .commit_subscription(task.preview.unwrap().ticket)
        .is_err());
    f.app.gate.wait().unwrap();
    assert!(f.app.store.snapshot().profile.nodes.is_empty());
}

#[test]
fn failed_commit_keeps_preview_retryable_and_address_replacement_is_atomic() {
    let f = Fixture::new();
    let (id, _) = f.prepare(LINKS);
    let original = f.app.store.snapshot().profile.subscriptions[0].clone();
    let receipt = f
        .app
        .subscriptions
        .prepare(
            "new".into(),
            server(200, LINKS.into(), 0, None),
            Some(id),
            original.revision,
        )
        .unwrap();
    let task = wait(&f.app, receipt.operation_id);
    let ticket = task.preview.unwrap().ticket;
    fs::create_dir(f.root.join("settings.private-tmp")).unwrap();
    assert!(f.app.profiles.commit_subscription(ticket).is_err());
    assert_eq!(
        f.app.store.snapshot().profile.subscriptions[0].url,
        original.url
    );
    fs::remove_dir(f.root.join("settings.private-tmp")).unwrap();
    f.app.profiles.commit_subscription(ticket).unwrap();
    assert_ne!(
        f.app.store.snapshot().profile.subscriptions[0].url,
        original.url
    );
}

#[test]
fn new_subscription_preview_reserves_the_shared_slot_and_old_manual_cleanup_cannot_cancel_it() {
    let f = Fixture::new();
    let manual = f.app.profiles.preview(LINKS).unwrap();
    let receipt = f
        .app
        .subscriptions
        .prepare(
            "source".into(),
            server(200, LINKS.into(), 100, None),
            None,
            0,
        )
        .unwrap();
    assert!(f
        .app
        .profiles
        .commit(manual.ticket, manual.nodes_revision)
        .is_err());
    f.app.profiles.cancel();
    let task = wait(&f.app, receipt.operation_id);
    assert_eq!(task.phase, "ready", "{:?}", task.error);
    f.app.profiles.cancel();
    f.app
        .profiles
        .commit_subscription(task.preview.unwrap().ticket)
        .unwrap();
    let current = f
        .app
        .subscriptions
        .prepare("unused".into(), server(200, LINKS.into(), 0, None), None, 0)
        .unwrap();
    let preview = wait(&f.app, current.operation_id).preview.unwrap();
    let failed = f
        .app
        .subscriptions
        .prepare("bad".into(), server(403, vec![], 0, None), None, 0)
        .unwrap();
    assert_eq!(wait(&f.app, failed.operation_id).phase, "failed");
    assert!(f.app.profiles.commit_subscription(preview.ticket).is_err());
}

#[test]
fn removal_blocks_competing_connections_and_late_refresh_cannot_resurrect_a_source() {
    let f = Fixture::new();
    let (id, _) = f.prepare(LINKS);
    let s = f.app.store.snapshot();
    let op = f.app.gate.begin(Kind::Runtime).unwrap();
    assert!(f
        .app
        .session
        .remove_subscription(id.clone(), s.profile.subscriptions[0].revision, false, None)
        .is_err());
    drop(op);
    let url = server(200, LINKS.into(), 100, None);
    f.app
        .store
        .profile(s.nodes_revision, |p| {
            p.subscriptions[0].url = url;
            Ok(())
        })
        .unwrap();
    let receipt = f.app.subscriptions.refresh(id.clone()).unwrap();
    f.app
        .session
        .remove_subscription(id, s.profile.subscriptions[0].revision, false, None)
        .unwrap();
    assert_eq!(wait(&f.app, receipt.operation_id).phase, "failed");
    assert!(f.app.store.snapshot().profile.subscriptions.is_empty());
    assert!(f.app.store.snapshot().profile.nodes.is_empty());
}

#[test]
fn stale_connection_confirmation_cannot_rearm_removed_or_updated_restore_input() {
    let f = Fixture::new();
    let (id, _) = f.prepare(LINKS);
    let s = f.app.store.snapshot();
    let input = ConnectionInput {
        node: s.profile.nodes[0].clone(),
        routing: s.profile.routing.clone(),
        versions: sing_shell::rulesets::selected(&f.root, &s.profile.routing).unwrap(),
        core_version: "1.14.4".into(),
        options: Default::default(),
    };
    f.app
        .store
        .confirm_connection(s.core_revision, Some(input.clone()))
        .unwrap();
    assert!(f.app.store.snapshot().startup.resume_core);
    let revision = f.app.store.snapshot().nodes_revision;
    f.app
        .store
        .profile(revision, |p| {
            catalog::reconcile(p, &id, nodes(&LINKS.replace("private-one", "updated")))?;
            Ok(())
        })
        .unwrap();
    f.app
        .store
        .confirm_connection(s.core_revision, Some(input.clone()))
        .unwrap();
    assert!(!f.app.store.snapshot().startup.resume_core);
    assert!(f.app.store.snapshot().startup.last_connection.is_none());
    let current = f.app.store.snapshot().profile.nodes[0].clone();
    let updated = ConnectionInput {
        node: current,
        ..input
    };
    f.app
        .store
        .confirm_connection(s.core_revision, Some(updated.clone()))
        .unwrap();
    assert!(f.app.store.snapshot().startup.resume_core);
    f.app
        .session
        .remove_subscription(
            id,
            f.app.store.snapshot().profile.subscriptions[0].revision,
            false,
            None,
        )
        .unwrap();
    f.app
        .store
        .confirm_connection(s.core_revision, Some(updated))
        .unwrap();
    assert!(!f.app.store.snapshot().startup.resume_core);
}

#[test]
fn yaml_base64_and_singbox_extract_only_nodes_and_reject_damage() {
    let encoded = STANDARD.encode(LINKS);
    assert_eq!(nodes(&encoded).len(), 2);
    let yaml="proxies:\n  - {name: HK, type: trojan, server: hk.test, port: 443, password: PRIVATE-PASSWORD, sni: tls.test, udp: true}\n  - {name: JP, type: vless, server: jp.test, port: 443, uuid: 550e8400-e29b-41d4-a716-446655440000, tls: true, network: ws, ws-opts: {path: /socket, headers: {Host: cdn.test}}}\nrules: [MATCH,DIRECT]\ndns: {nameserver: ['https://dns.test/query']}\nproxy-groups: [{name: auto, type: select, proxies: [HK]}]";
    let parsed = profile::import::parse(yaml).unwrap();
    assert!(parsed.complete);
    assert_eq!(parsed.nodes.len(), 2);
    assert_eq!(
        nodes(&format!("\u{feff}# generated subscription\n---\n{yaml}")).len(),
        2
    );
    assert_eq!(
        parsed.nodes[1].spec.outbound()["transport"]["headers"]["Host"],
        "cdn.test"
    );
    assert!(!serde_json::to_string(&parsed.items)
        .unwrap()
        .contains("PRIVATE-PASSWORD"));
    let json=serde_json::json!({"outbounds":[parsed.nodes[0].spec.outbound(),{"type":"direct"},{"type":"selector","outbounds":["HK"]}],"dns":{"servers":[]},"route":{"final":"direct"}}).to_string();
    assert_eq!(nodes(&json).len(), 1);
    assert!(profile::import::parse("proxies: []\nproxies: []").is_err());
    assert!(!profile::import::parse(
        &yaml.replace("udp: true", "udp: true, invalid-setting: true")
    )
    .unwrap()
    .items[0]
        .error
        .is_none());
    assert!(
        !profile::import::parse(&yaml.replace("port: 443", "port: bad"))
            .unwrap()
            .complete
    );
    assert!(profile::import::parse(&"[".repeat(100)).is_err());
    assert!(profile::import::parse(&"x".repeat(profile::import::MAX_BYTES + 1)).is_err());
}

#[test]
fn clash_protocol_mapping_preserves_transport_tls_and_rejects_unexpressible_options() {
    let yaml = r#"proxies:
 - {name: SS, type: ss, server: ss.test, port: '8388', cipher: aes-128-gcm, password: secret}
 - {name: VM, type: vmess, server: vm.test, port: 443, uuid: 550e8400-e29b-41d4-a716-446655440000, cipher: auto, alterId: 0, tls: true, network: grpc, grpc-opts: {grpc-service-name: service}}
 - {name: HY, type: hysteria2, server: hy.test, port: 443, password: secret, obfs: salamander, obfs-password: other, skip-cert-verify: true, alpn: [h3]}
 - {name: TU, type: tuic, server: tu.test, port: 443, uuid: 550e8400-e29b-41d4-a716-446655440000, password: secret, congestion-controller: bbr, udp-relay-mode: native}
 - {name: VL, type: vless, server: vl.test, port: 443, uuid: 550e8400-e29b-41d4-a716-446655440000, tls: true, flow: xtls-rprx-vision, client-fingerprint: chrome, reality-opts: {public-key: public, short-id: 'ab12'}}
"#;
    let parsed = profile::import::parse(yaml).unwrap();
    assert!(parsed.complete);
    assert_eq!(parsed.nodes.len(), 5);
    assert_eq!(parsed.nodes[0].spec.outbound()["server_port"], 8388);
    assert_eq!(
        parsed.nodes[1].spec.outbound()["transport"]["service_name"],
        "service"
    );
    assert_eq!(parsed.nodes[2].spec.outbound()["obfs"]["password"], "other");
    assert_eq!(parsed.nodes[2].spec.outbound()["tls"]["insecure"], true);
    assert_eq!(parsed.nodes[3].spec.outbound()["congestion_control"], "bbr");
    assert_eq!(
        parsed.nodes[4].spec.outbound()["tls"]["reality"]["short_id"],
        "ab12"
    );
    let unsupported = profile::import::parse(
        &yaml.replace("cipher: aes-128-gcm", "cipher: aes-128-gcm, plugin: obfs"),
    )
    .unwrap();
    assert_eq!(unsupported.nodes.len(), 4);
    assert!(unsupported.items[0]
        .error
        .as_ref()
        .unwrap()
        .contains("不支持"));
    assert!(profile::import::parse("proxies: [*missing]").is_err());
    let anchored="template: &basic {type: trojan, server: x.test, port: 443, password: secret}\nproxies: [{<<: *basic, name: first}]";
    assert_eq!(nodes(anchored).len(), 1);
}

#[test]
fn http_redirect_size_and_cancel_have_bounded_private_results() {
    let target = server(200, LINKS.into(), 0, None);
    let redirect = server(302, vec![], 0, Some(&target));
    let cancel = std::sync::atomic::AtomicBool::new(false);
    assert_eq!(
        profile::subscriptions::network::get(&redirect, &cancel).unwrap(),
        LINKS
    );
    let huge = server(200, vec![b'x'; profile::import::MAX_BYTES + 1], 0, None);
    assert!(profile::subscriptions::network::get(&huge, &cancel)
        .unwrap_err()
        .contains("2 MiB"));
    cancel.store(true, Ordering::Release);
    assert!(profile::subscriptions::network::get(&target, &cancel).is_err());
}

#[test]
fn schema_five_migration_preserves_private_node_and_restore_parameters_with_a_backup() {
    let f = Fixture::new();
    let mut settings = Settings::default();
    settings.profile.nodes = nodes(LINKS);
    settings.profile.selected_node = Some(settings.profile.nodes[0].id.clone());
    settings.startup.last_connection = Some(ConnectionInput {
        node: settings.profile.nodes[0].clone(),
        routing: settings.profile.routing.clone(),
        versions: sing_shell::rulesets::selected(&f.root, &settings.profile.routing).unwrap(),
        core_version: "1.14.4".into(),
        options: Default::default(),
    });
    settings.startup.resume_core = true;
    let mut raw = serde_json::to_value(&settings).unwrap();
    raw["schemaVersion"] = 5.into();
    raw["profile"]
        .as_object_mut()
        .unwrap()
        .remove("subscriptions");
    for node in raw["profile"]["nodes"].as_array_mut().unwrap() {
        node.as_object_mut().unwrap().remove("origin");
        node["source"] = "本地导入".into();
    }
    raw["startup"]["lastConnection"]["node"]
        .as_object_mut()
        .unwrap()
        .remove("origin");
    raw["startup"]["lastConnection"]["node"]["source"] = "本地导入".into();
    let root = f.root.join("upgrade");
    fs::create_dir(&root).unwrap();
    let bytes = serde_json::to_vec(&raw).unwrap();
    fs::write(root.join("settings.json"), &bytes).unwrap();
    let store = SettingsStore::open(root.clone()).unwrap();
    assert!(store.error().is_none(), "{:?}", store.error());
    let migrated = store.snapshot();
    assert_eq!(migrated.schema_version, 6);
    assert_eq!(migrated.profile.nodes[0].origin, NodeOrigin::Manual);
    assert!(migrated.profile.nodes[0].spec == settings.profile.nodes[0].spec);
    assert_eq!(
        migrated.profile.selected_node,
        settings.profile.selected_node
    );
    assert!(migrated.startup.resume_core);
    let backup = fs::read_dir(&root)
        .unwrap()
        .filter_map(Result::ok)
        .find(|e| e.file_name().to_string_lossy().contains("schema5"))
        .unwrap();
    assert_eq!(fs::read(backup.path()).unwrap(), bytes);
    drop(store);
    let bad = root.join("failed");
    fs::create_dir(&bad).unwrap();
    fs::write(bad.join("settings.json"), &bytes).unwrap();
    fs::create_dir(bad.join("settings.private-tmp")).unwrap();
    let store = SettingsStore::open(bad.clone()).unwrap();
    assert!(store.error().is_some());
    assert_eq!(fs::read(bad.join("settings.json")).unwrap(), bytes);
}
