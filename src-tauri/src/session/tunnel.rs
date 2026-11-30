use crate::{
    platform::authorization,
    profile::{routing::Routing, ConnectionInput, Node},
};
use serde::Deserialize;
use std::{
    path::PathBuf,
    sync::{atomic::AtomicBool, Arc},
    thread,
    time::{Duration, Instant},
};
mod cache;
mod controller;
mod entry;
mod install;
mod preparation;
mod protocol;
mod resolver;
mod worker;
use controller::Controller;
#[cfg(target_os = "macos")]
use protocol::{exchange, Request, Startup};
pub use protocol::{Failure, Phase, Snapshot};

fn recorded_runtime_directory(root: &std::path::Path, id: &str) -> Result<PathBuf, String> {
    // Older recovery readers also accepted 64-digit IDs; retain that only for cleanup.
    if !crate::random::is_token(id)
        && !(id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit()))
    {
        return Err("运行目录记录无效".into());
    }
    Ok(root.join("runtime").join(id))
}

pub struct Tunnel {
    control: Controller,
}
impl Tunnel {
    pub fn new(root: PathBuf) -> Self {
        Self {
            control: Controller::new(root, Arc::new(AtomicBool::new(false)), |_| {}),
        }
    }
    pub(crate) fn with_network_busy(
        root: PathBuf,
        busy: Arc<AtomicBool>,
        on_stopped: impl Fn(u64) + Send + Sync + 'static,
    ) -> Self {
        Self {
            control: Controller::new(root, busy, on_stopped),
        }
    }
    pub(crate) fn network_busy(&self) -> bool {
        self.control.busy()
    }
    pub fn snapshot(&self) -> Snapshot {
        self.control.snapshot()
    }
    pub fn status(&self) -> Snapshot {
        self.control.status()
    }
    pub fn prepare_core(&self, version: &str, cancel: &AtomicBool) -> Result<(), String> {
        self.control.prepare_core(version, cancel)
    }
    pub fn start(
        &self,
        input: ConnectionInput,
        version: String,
        cancel: &AtomicBool,
    ) -> Result<(), String> {
        self.control.start(input, version, cancel)
    }
    pub fn stop_connection(&self) -> Result<(), String> {
        self.control.stop_connection()
    }
    pub fn disconnect(&self) -> Result<(), String> {
        if self.status().phase == Phase::CleanupRequired {
            self.control.cleanup_only()?;
        } else {
            self.control.stop_connection()?;
        }
        if !cfg!(target_os = "macos") {
            self.control.close()?;
        }
        Ok(())
    }
    pub fn close(&self) -> Result<(), String> {
        self.control.close()
    }
    pub fn activity(&self, query: crate::activity::Query) -> Result<crate::activity::Page, String> {
        self.control.activity(query)
    }
    pub fn log_stream(&self) -> Option<String> {
        self.control.log_stream()
    }
    pub fn logs(&self, query: crate::logs::Query) -> Result<crate::logs::Page, String> {
        self.control.logs(query)
    }
}

pub fn dispatch(args: &[std::ffi::OsString]) -> Option<Result<(), String>> {
    entry::dispatch(args)
}

#[cfg(target_os = "macos")]
pub fn authorization_probe() -> Result<(), String> {
    if authorization::elevated() {
        return Err("授权探针须以普通用户运行，不能用 root 入口替代系统授权".into());
    }
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| e.to_string())?;
    runtime.block_on(async {
        let mut connection =
            authorization::connect(&PathBuf::new(), &AtomicBool::new(false), &|stage| {
                println!("{}", serde_json::json!({"authorizationStage": stage}))
            })
            .await?;
        match protocol::startup(&mut connection.channel).await? {
            Startup::Owned { .. } => {}
            Startup::Rejected { message, .. } => {
                connection.finish().await?;
                return Err(message);
            }
        }
        let snapshot = exchange(&mut connection.channel, &Request::Quit).await?;
        if snapshot.runtime.pid.is_some() || snapshot.phase != Phase::Stopped {
            return Err("授权探针未能确认空闲 helper 退出".into());
        }
        protocol::confirm_closed(&mut connection.channel).await?;
        connection.finish().await?;
        println!(
            "{}",
            serde_json::json!({"authenticated":true,"helperExited":true,"coreStarted":false})
        );
        Ok(())
    })
}

pub fn fixture(args: &[std::ffi::OsString]) -> Result<(), String> {
    let approved_mac = cfg!(target_os = "macos")
        && std::env::var("SING_SHELL_NETWORK_PREFLIGHT").as_deref() == Ok("1");
    if !authorization::elevated() && !approved_mac {
        return Err("network fixture needs a disposable privileged runner".into());
    }
    let file = args
        .get(1)
        .map(PathBuf::from)
        .ok_or("fixture input file missing")?;
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Input {
        node: Node,
        routing: Routing,
        #[serde(default)]
        options: crate::profile::ConnectionOptions,
        core_version: String,
        core_program: Option<PathBuf>,
        material: Option<crate::core::material::Envelope>,
        control: PathBuf,
    }
    let input: Input = serde_json::from_slice(&std::fs::read(file).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    crate::private_files::directory(&input.control)?;
    let application = Arc::new(crate::app::Application::open(
        input.control.join("app"),
        "0.0.0".into(),
    )?);
    if let (Some(program), Some(envelope)) = (&input.core_program, &input.material) {
        crate::core::material::program(
            envelope,
            &input.core_version,
            program,
            &AtomicBool::new(false),
        )?;
        let reference = crate::settings::ManagedRef {
            version: input.core_version.clone(),
            target: crate::TARGET.into(),
            hash: Some(crate::core::package::hash(program)?),
            source: Some(envelope.candidate(&input.core_version)?),
        };
        let destination = crate::settings::managed_path(&application.store.root, &reference)?;
        crate::private_files::directory(destination.parent().unwrap())?;
        std::fs::copy(program, &destination).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&destination, std::fs::Permissions::from_mode(0o700))
                .map_err(|e| e.to_string())?;
        }
        application
            .store
            .core(application.store.snapshot().core_revision, |s| {
                s.managed.active = Some(reference);
                s.update_preferences.automatic_core = false;
                Ok(())
            })?;
    }
    application.session.initialize()?;
    if !application.core.snapshot().usable {
        application
            .core
            .maintain(Some(crate::core::Maintenance::Retry))?;
        let deadline = Instant::now() + Duration::from_secs(160);
        while !application.core.snapshot().usable {
            let state = application.core.snapshot();
            if state.maintenance.phase == crate::core::managed::Phase::Error {
                return Err(state
                    .maintenance
                    .error
                    .unwrap_or("fixture core preparation failed".into()));
            }
            if Instant::now() >= deadline {
                return Err("fixture core preparation timed out".into());
            }
            thread::sleep(Duration::from_millis(50));
        }
    }
    if application
        .store
        .snapshot()
        .managed
        .active
        .as_ref()
        .map(|r| r.version.as_str())
        != Some(input.core_version.as_str())
    {
        return Err("fixture requires its pinned official core version".into());
    }
    fn import_node(app: &crate::app::Application, node: &Node) -> Result<String, String> {
        let preview = app.profiles.preview(&node.spec.outbound().to_string())?;
        app.profiles
            .commit(preview.ticket, app.store.snapshot().nodes_revision)?;
        app.store
            .snapshot()
            .profile
            .nodes
            .iter()
            .find(|n| n.spec == node.spec)
            .map(|n| n.id.clone())
            .ok_or("fixture node import failed".into())
    }
    fn wait_connect(app: &Arc<crate::app::Application>, id: String) -> Result<(), String> {
        let admission_deadline = Instant::now() + Duration::from_secs(30);
        while app.gate.runtime_busy() {
            if Instant::now() >= admission_deadline {
                return Err("fixture admission timed out".into());
            }
            thread::sleep(Duration::from_millis(25));
        }
        app.session.connect(id.clone())?;
        let deadline = Instant::now() + Duration::from_secs(180);
        while app.gate.runtime_busy() {
            if Instant::now() >= deadline {
                return Err("fixture connection timed out".into());
            }
            thread::sleep(Duration::from_millis(50));
        }
        let state = app.session.snapshot();
        if state.runtime.error.is_some()
            || state.phase != "running"
            || state.running_node.as_ref().map(|n| &n.id) != Some(&id)
        {
            return Err(state
                .runtime
                .error
                .unwrap_or("fixture connection was not confirmed".into()));
        }
        Ok(())
    }
    let id = import_node(&application, &input.node)?;
    application.profiles.connection_options(
        application.store.snapshot().connection_revision,
        input.options,
    )?;
    application.profiles.routing(
        input.routing.clone(),
        application.store.snapshot().routing_revision,
    )?;
    wait_connect(&application, id.clone())?;
    let tunnel = &application.session.tunnel;
    let cancel = AtomicBool::new(false);
    crate::settings::write_json(&input.control.join("started.json"), &tunnel.snapshot())?;
    let deadline = Instant::now() + Duration::from_secs(210);
    while !input.control.join("stop").exists() {
        if Instant::now() >= deadline {
            tunnel.close()?;
            return Err("fixture controller timed out".into());
        }
        let disconnect = input.control.join("disconnect");
        if disconnect.exists() {
            std::fs::remove_file(disconnect).map_err(|e| e.to_string())?;
            application.session.stop()?;
            crate::platform::network::require_clear()?;
            application.runtime.stopped()?;
            crate::settings::write_json(
                &input.control.join("disconnected.json"),
                &serde_json::json!({"snapshot":tunnel.snapshot(),"session":application.session.snapshot()}),
            )?;
        }
        let adoption = input.control.join("adopt-core.json");
        if adoption.exists() {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct Adoption {
                version: String,
                archive: PathBuf,
                material: crate::core::material::Envelope,
            }
            let request: Adoption =
                serde_json::from_slice(&std::fs::read(&adoption).map_err(|e| e.to_string())?)
                    .map_err(|e| e.to_string())?;
            std::fs::remove_file(adoption).map_err(|e| e.to_string())?;
            application.runtime.stopped()?;
            let candidate = request.material.candidate(&request.version)?;
            {
                let _files = application.gate.begin(crate::app::Kind::CoreFetch)?;
                application
                    .core
                    .managed
                    .stage_archive(
                        &candidate,
                        &request.archive,
                        crate::core::managed::Origin::Manual,
                        application.core.generation(),
                        &cancel,
                    )
                    .map_err(|e| format!("fixture core preparation: {e:?}"))?;
            }
            let outcome = application.core.try_adopt()?;
            crate::settings::write_json(
                &input.control.join("adopted-core.json"),
                &serde_json::json!({"adopted":outcome==crate::core::Adoption::Applied,"version":application.store.snapshot().managed.active.map(|r|r.version),"session":application.session.snapshot()}),
            )?;
        }
        let reconnect = input.control.join("reconnect");
        if reconnect.exists() {
            std::fs::remove_file(reconnect).map_err(|e| e.to_string())?;
            application.profiles.routing(
                input.routing.clone(),
                application.store.snapshot().routing_revision,
            )?;
            application.profiles.connection_options(
                application.store.snapshot().connection_revision,
                input.options,
            )?;
            wait_connect(&application, id.clone())?;
            crate::settings::write_json(
                &input.control.join("reconnected.json"),
                &serde_json::json!({"snapshot":tunnel.snapshot(),"session":application.session.snapshot()}),
            )?;
        }
        let command = input.control.join("replace.json");
        if command.exists() {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct Replace {
                id: u64,
                input: ConnectionInput,
            }
            let request: Replace =
                serde_json::from_slice(&std::fs::read(&command).map_err(|e| e.to_string())?)
                    .map_err(|e| e.to_string())?;
            std::fs::remove_file(command).map_err(|e| e.to_string())?;
            let result = if request.id == 1 {
                tunnel
                    .prepare_core(&request.input.core_version, &cancel)
                    .and_then(|_| {
                        tunnel.start(request.input.clone(), request.input.core_version, &cancel)
                    })
            } else {
                let id = import_node(&application, &request.input.node)?;
                application.profiles.routing(
                    request.input.routing,
                    application.store.snapshot().routing_revision,
                )?;
                application.profiles.connection_options(
                    application.store.snapshot().connection_revision,
                    request.input.options,
                )?;
                wait_connect(&application, id)
            };
            crate::settings::write_json(
                &input.control.join(format!("replace-{}.json", request.id)),
                &serde_json::json!({"succeeded":result.is_ok(),"error":result.err(),"snapshot":tunnel.snapshot(),"session":application.session.snapshot(),"settings":application.store.snapshot().public()}),
            )?;
        }
        let selection = input.control.join("selection.json");
        if selection.exists() {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct Selection {
                node: Node,
                options: Option<crate::profile::ConnectionOptions>,
                #[serde(default)]
                current: Option<Node>,
                #[serde(default)]
                reconnect: bool,
            }
            let request: Selection =
                serde_json::from_slice(&std::fs::read(&selection).map_err(|e| e.to_string())?)
                    .map_err(|e| e.to_string())?;
            std::fs::remove_file(selection).map_err(|e| e.to_string())?;
            let id = import_node(&application, &request.node)?;
            application
                .session
                .select_node(id, application.store.snapshot().nodes_revision)?;
            if let Some(current) = request.current {
                let actual = application
                    .session
                    .snapshot()
                    .running_node
                    .ok_or("fixture has no current node")?;
                application.store.profile(
                    application.store.snapshot().nodes_revision,
                    |profile| {
                        let node = profile
                            .nodes
                            .iter_mut()
                            .find(|n| n.id == actual.id)
                            .ok_or("fixture current node missing")?;
                        node.spec = current.spec;
                        Ok(())
                    },
                )?;
            }
            let before = application.session.snapshot();
            if let Some(options) = request.options {
                application.profiles.connection_options(
                    application.store.snapshot().connection_revision,
                    options,
                )?;
            }
            if request.options.is_some() || request.reconnect {
                application.session.action(super::Action::Reconnect)?;
                let deadline = Instant::now() + Duration::from_secs(30);
                while application.gate.runtime_busy() {
                    if Instant::now() >= deadline {
                        return Err("fixture reconnect timed out".into());
                    }
                    thread::sleep(Duration::from_millis(25));
                }
            }
            crate::settings::write_json(
                &input.control.join("selection-result.json"),
                &serde_json::json!({"before":before,"session":application.session.snapshot(),"settings":application.store.snapshot().public()}),
            )?;
        }
        let query = input.control.join("query-activity");
        if query.exists() {
            std::fs::remove_file(query).map_err(|e| e.to_string())?;
            let page = tunnel.activity(crate::activity::Query::default())?;
            crate::settings::write_json(&input.control.join("activity.json"), &page)?;
        }
        thread::sleep(Duration::from_millis(50));
    }
    application.session.shutdown()?;
    crate::settings::write_json(&input.control.join("stopped.json"), &tunnel.snapshot())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn recorded_directories_are_bounded_to_session_names() {
        let root = PathBuf::from("test-root");
        for id in [crate::random::token().unwrap(), "A".repeat(64)] {
            assert_eq!(
                recorded_runtime_directory(&root, &id).unwrap(),
                root.join("runtime").join(id)
            );
        }
        for id in [
            "../outside".into(),
            "a".repeat(47),
            "g".repeat(48),
            "a".repeat(65),
        ] {
            assert!(recorded_runtime_directory(&root, &id).is_err());
        }
    }
}
