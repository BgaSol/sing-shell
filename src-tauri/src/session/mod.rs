use crate::{
    app::{Admission, Kind, Operation, Receipt},
    core::managed::Phase,
    core::{self, package, CoreService},
    runtime::{self, RuntimeService, StartSpec},
    settings::{self, SettingsStore, Trial},
};
pub mod tunnel;
use serde::{Deserialize, Serialize};
use std::{
    path::Path,
    sync::{atomic::Ordering, Arc, Mutex},
};

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Action {
    Start,
    Stop,
    Check,
    Apply,
}
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Restore {
    #[default]
    None,
    Waiting,
    Starting,
    Finished,
}
#[derive(Default)]
struct Intent {
    epoch: u64,
    restore: Restore,
    restore_operation: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub mode: crate::profile::Mode,
    pub session_id: Option<String>,
    #[serde(flatten)]
    pub core: core::Snapshot,
    pub restore: Restore,
    pub can_start: bool,
    pub can_select_node: bool,
    pub can_connect: bool,
    pub can_stop: bool,
    pub can_apply: bool,
    pub can_import: bool,
    pub runtime: runtime::RuntimeSnapshot,
    pub network: crate::platform::network::Observation,
    pub running_node: Option<crate::profile::NodeSummary>,
    pub running_node_state: String,
    pub running_connection_options: Option<crate::profile::ConnectionOptions>,
    pub running_bypass: bool,
    pub pending_changes: bool,
    pub target: Option<crate::profile::NodeSummary>,
    pub operation: Option<String>,
    pub activity: Option<crate::activity::Summary>,
    pub phase: String,
    pub authorization_stage: Option<crate::platform::authorization::Stage>,
}
struct Applied {
    operation_id: u64,
    input: crate::profile::ConnectionInput,
}

pub struct SessionService {
    pub engine: Arc<CoreService>,
    pub store: Arc<SettingsStore>,
    pub runtime: Arc<RuntimeService>,
    pub gate: Arc<Admission>,
    wake: Arc<tokio::sync::Notify>,
    intent: Mutex<Intent>,
    tunnel: tunnel::Tunnel,
    applied: Arc<Mutex<Option<Applied>>>,
    target: Mutex<Option<crate::profile::NodeSummary>>,
}
fn missing_restore_config(s: &settings::Settings) -> bool {
    s.profile.mode == crate::profile::Mode::ExternalConfig
        && s.config_path.is_none()
        && s.pending_config_path.is_none()
}
impl SessionService {
    pub fn new(engine: Arc<CoreService>, wake: Arc<tokio::sync::Notify>) -> Arc<Self> {
        let applied = Arc::new(Mutex::new(None::<Applied>));
        let stopped = applied.clone();
        Arc::new(Self {
            tunnel: tunnel::Tunnel::with_network_busy(
                engine.store.root.clone(),
                engine.runtime.network_busy_signal(),
                move |through| {
                    let mut applied = stopped.lock().unwrap();
                    if applied.as_ref().is_some_and(|a| a.operation_id <= through) {
                        applied.take();
                    }
                },
            ),
            applied,
            target: Mutex::new(None),
            store: engine.store.clone(),
            runtime: engine.runtime.clone(),
            gate: engine.gate.clone(),
            engine,
            wake,
            intent: Mutex::new(Intent::default()),
        })
    }
    pub fn initialize(&self) -> Result<(), String> {
        crate::profile::config::remove_generated(&self.store.root)?;
        self.engine.initialize()?;
        self.arm_restore();
        Ok(())
    }
    pub fn snapshot(&self) -> Snapshot {
        self.snapshot_for(&self.store.snapshot())
    }
    pub fn runtime_snapshot(&self) -> runtime::RuntimeSnapshot {
        self.snapshot().runtime
    }
    pub fn snapshot_for(&self, settings: &settings::Settings) -> Snapshot {
        let generated = settings.profile.mode == crate::profile::Mode::Generated;
        let tunnel = self.tunnel.status();
        let mut actual = self.runtime.snapshot();
        if generated {
            let local_error = actual.error;
            actual = tunnel.runtime.clone();
            actual.error = tunnel.error.clone().or(actual.error).or(local_error);
            actual.status = tunnel.phase.runtime_status().into();
            actual.cleanup_pending = tunnel.phase == tunnel::Phase::CleanupRequired;
        }
        let r = &actual;
        let core = self.engine.snapshot();
        let busy = self.gate.runtime_busy() || self.gate.closing() || !core.initialized;
        let restore = self.intent.lock().unwrap().restore;
        let applied_guard = self.applied.lock().unwrap();
        let applied = applied_guard.as_ref().map(|a| &a.input);
        let catalog_node = applied.as_ref().and_then(|input| {
            settings
                .profile
                .nodes
                .iter()
                .find(|n| n.id == input.node.id)
        });
        let desired = applied.as_ref().and_then(|input| {
            self.connection_for(settings, input.node.clone(), input.core_version.clone())
                .ok()
        });
        Snapshot {
            mode: settings.profile.mode,
            session_id: tunnel.session_id.clone(),
            target: self.target.lock().unwrap().clone(),
            operation: tunnel.operation.clone(),
            activity: tunnel.activity_summary.clone(),
            can_select_node: generated
                && !busy
                && !r.cleanup_pending
                && self.store.error().is_none(),
            can_connect: generated
                && !busy
                && !r.cleanup_pending
                && core.usable
                && self.store.error().is_none(),
            can_start: !busy
                && r.pid.is_none()
                && !r.cleanup_pending
                && self.store.error().is_none()
                && core.usable
                && if generated {
                    settings.profile.selected_node.is_some()
                } else {
                    settings.config_path.is_some()
                },
            can_stop: !self.gate.closing()
                && !self.gate.stopping()
                && (self.tunnel.network_busy()
                    || r.pid.is_some()
                    || r.cleanup_pending
                    || r.status == "starting"
                    || self.gate.runtime_busy()
                    || matches!(restore, Restore::Waiting | Restore::Starting)),
            can_apply: generated
                && !busy
                && !r.cleanup_pending
                && r.pid.is_some()
                && catalog_node.is_some(),
            can_import: !busy
                && r.pid.is_none()
                && !r.cleanup_pending
                && self.runtime.stopped().is_ok()
                && self.store.error().is_none(),
            core,
            restore,
            runtime: r.clone(),
            network: tunnel.network,
            running_node: if generated {
                tunnel.running_node.clone().map(|node| {
                    settings
                        .profile
                        .nodes
                        .iter()
                        .find(|n| n.id == node.id)
                        .map(|n| {
                            let mut actual = node.clone();
                            actual.name = n.name.clone();
                            actual.tags = n.tags.clone();
                            actual
                        })
                        .unwrap_or(node)
                })
            } else {
                None
            },
            running_node_state: match (applied.as_ref(), catalog_node) {
                (Some(_), None) => "removed",
                (Some(input), Some(node)) if input.node.spec != node.spec => "updated",
                (Some(_), Some(_)) => "current",
                _ => "none",
            }
            .into(),
            running_connection_options: if generated {
                tunnel.running_connection_options
            } else {
                None
            },
            running_bypass: generated && tunnel.running_bypass,
            pending_changes: r.pid.is_some()
                && desired.as_ref().map(|input| input.fingerprint())
                    != applied.as_ref().map(|input| input.fingerprint()),
            phase: if self.gate.stopping() {
                "stopping".into()
            } else if generated {
                tunnel.phase.as_str().into()
            } else {
                r.status.clone()
            },
            authorization_stage: if generated {
                tunnel.authorization_stage
            } else {
                None
            },
        }
    }
    pub fn select_core(&self, path: &Path) -> Result<(), String> {
        self.invalidate_restore();
        self.ensure_stopped()?;
        self.engine.select(path)
    }
    pub fn reset_settings(&self) -> Result<std::path::PathBuf, String> {
        let op = self.gate.begin(Kind::Selection)?;
        let _files = self.gate.begin(Kind::CoreFetch)?;
        self.ensure_stopped()?;
        self.shutdown()?;
        let backup = self.store.backup_reset()?;
        self.invalidate_restore();
        self.runtime.clear_error();
        self.engine.reset_owned(&op);
        self.wake.notify_one();
        Ok(backup)
    }
    pub fn import_config(
        &self,
        path: &Path,
        expected_nodes: u64,
        expected_core: u64,
    ) -> Result<(), String> {
        let op = self.gate.begin(Kind::Selection)?;
        self.ensure_stopped()?;
        let saved = self.store.snapshot();
        if saved.nodes_revision != expected_nodes || saved.core_revision != expected_core {
            return Err("核心或节点已改变，请重新选择配置".into());
        }
        let path = runtime::file(path)?;
        std::fs::File::open(&path).map_err(|e| e.to_string())?;
        let validated = self.engine.validate_import(&path, &op.cancel)?;
        package::cancelled(&op.cancel)?;
        self.shutdown()?;
        package::cancelled(&op.cancel)?;
        self.store.core(saved.core_revision, |v| {
            package::cancelled(&op.cancel)?;
            if v.nodes_revision != saved.nodes_revision {
                return Err("节点或配置已改变，请重新导入".into());
            }
            if validated {
                v.config_path = Some(path);
                v.pending_config_path = None;
                if v.managed
                    .blocked
                    .as_ref()
                    .is_some_and(|b| b.stage == settings::FailureStage::Compatibility)
                {
                    v.managed.blocked = None;
                }
            } else {
                v.pending_config_path = Some(path);
            }
            v.profile.mode = crate::profile::Mode::ExternalConfig;
            v.startup.resume_core = false;
            v.nodes_revision += 1;
            Ok(())
        })?;
        self.engine.imported(validated);
        self.wake.notify_one();
        Ok(())
    }
    pub fn use_managed(self: &Arc<Self>) -> Result<Receipt, String> {
        self.invalidate_restore();
        self.ensure_stopped()?;
        self.engine.use_managed()
    }
    pub fn cancel_core(&self) {
        self.engine.cancel();
        let mut i = self.intent.lock().unwrap();
        if i.restore == Restore::Waiting && !self.engine.usable.load(Ordering::Acquire) {
            i.restore = Restore::Finished;
            self.runtime
                .report("自动恢复已取消：必需核心准备被取消".into());
        }
    }
    pub fn shutdown(&self) -> Result<(), String> {
        self.invalidate_restore();
        self.tunnel.close()?;
        self.finish_stopped()
    }
    fn finish_stopped(&self) -> Result<(), String> {
        self.applied.lock().unwrap().take();
        self.target.lock().unwrap().take();
        self.runtime.stop()?;
        crate::profile::config::remove_generated(&self.store.root)
    }
    pub fn ensure_stopped(&self) -> Result<(), String> {
        let s = self.runtime_snapshot();
        if s.pid.is_some()
            || s.cleanup_pending
            || ["starting", "stopping"].contains(&s.status.as_str())
        {
            Err("请先停止连接并完成网络清理".into())
        } else {
            Ok(())
        }
    }
    pub fn use_tun(&self, expected: u64) -> Result<crate::profile::service::Snapshot, String> {
        let op = self.gate.begin(Kind::Selection)?;
        let saved = self.store.snapshot();
        if saved.nodes_revision != expected {
            return Err("节点或模式已改变，请重新确认".into());
        }
        if saved.profile.mode == crate::profile::Mode::Generated {
            return Ok(crate::profile::service::Snapshot {
                revision: saved.nodes_revision,
                routing_revision: saved.routing_revision,
                profile: saved.profile.public(),
            });
        }
        let managed = !saved.managed();
        if managed {
            let reference = saved
                .managed
                .active
                .as_ref()
                .ok_or("官方核心尚未准备；请先断开并在设置中准备应用管理核心")?;
            self.engine.verify(reference, &op.cancel)?;
        }
        self.invalidate_restore();
        // A failed intent write must still stop the real network, as with explicit Stop.
        let intent = self.store.resume(false);
        self.shutdown()?;
        intent?;
        package::cancelled(&op.cancel)?;
        self.ensure_stopped()?;
        if managed && self.store.snapshot().core_revision != saved.core_revision {
            return Err("核心来源已改变，请重新确认切换".into());
        }
        let s = self.store.change_mode(
            expected,
            crate::profile::Mode::Generated,
            managed,
            managed.then_some(saved.core_revision),
        )?;
        self.wake.notify_one();
        Ok(crate::profile::service::Snapshot {
            revision: s.nodes_revision,
            routing_revision: s.routing_revision,
            profile: s.profile.public(),
        })
    }
    pub fn action(self: &Arc<Self>, action: Action) -> Result<Receipt, String> {
        let op = self.gate.begin(if matches!(action, Action::Stop) {
            Kind::Stop
        } else {
            Kind::Runtime
        })?;
        if matches!(action, Action::Start)
            && self.store.snapshot().profile.mode == crate::profile::Mode::Generated
        {
            return self.connect_owned(None, op);
        }
        self.schedule_action(action, op)
    }
    pub fn start_external(self: &Arc<Self>) -> Result<Receipt, String> {
        let op = self.gate.begin(Kind::Runtime)?;
        if self.store.snapshot().profile.mode != crate::profile::Mode::ExternalConfig {
            return Err("连接模式已改变，请重新打开菜单".into());
        }
        self.schedule_action(Action::Start, op)
    }
    fn schedule_action(self: &Arc<Self>, action: Action, op: Operation) -> Result<Receipt, String> {
        if matches!(action, Action::Start | Action::Stop | Action::Apply) {
            self.invalidate_restore();
        }
        let receipt = op.receipt();
        let core = self.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let result = match action {
                Action::Start => core.start_owned(&op),
                Action::Stop => core.stop_owned(&op),
                Action::Check => core.check_owned(&op),
                Action::Apply => core.apply_owned(&op),
            };
            if let Err(e) = result {
                core.runtime.report(e);
            }
            drop(op);
            core.wake.notify_one();
        });
        Ok(receipt)
    }
    pub fn start(&self) -> Result<(), String> {
        let op = self.gate.begin(Kind::Runtime)?;
        self.invalidate_restore();
        self.start_owned(&op)
    }
    fn start_owned(&self, op: &Operation) -> Result<(), String> {
        if self.store.snapshot().profile.mode == crate::profile::Mode::Generated {
            return self.start_tunnel_owned(op, None);
        }
        let epoch = self.intent.lock().unwrap().epoch;
        self.start_process(op)?;
        let intent = self.intent.lock().unwrap();
        let result: Result<(), String> = (|| {
            if intent.epoch != epoch || self.gate.closing() {
                return Err("启动已取消".into());
            }
            package::cancelled(&op.cancel)?;
            self.store
                .confirm_start(self.store.snapshot().core_revision)?;
            Ok(())
        })();
        drop(intent);
        if let Err(e) = result {
            let stop = self.runtime.stop();
            if op.cancel.load(Ordering::Acquire) && stop.is_ok() {
                let s = self.store.snapshot();
                if s.managed.trial == Some(Trial::Starting) {
                    let _ = self.store.core(s.core_revision, |v| {
                        v.managed.trial = Some(Trial::AwaitingStart);
                        Ok(())
                    });
                }
            }
            return Err(format!("启动确认保存失败：{e}；停止结果：{stop:?}"));
        }
        Ok(())
    }
    fn connection_for(
        &self,
        settings: &settings::Settings,
        node: crate::profile::Node,
        version: String,
    ) -> Result<crate::profile::ConnectionInput, String> {
        crate::profile::ConnectionInput::from_profile(
            &settings.profile,
            node,
            crate::rulesets::selected(&self.store.root, &settings.profile.routing)?,
            version,
        )
    }
    fn desired_connection(&self) -> Result<crate::profile::ConnectionInput, String> {
        let s = self.store.snapshot();
        self.connection_for(
            &s,
            s.profile
                .selected()
                .ok_or("请先导入并选择一个节点")?
                .clone(),
            s.managed
                .active
                .as_ref()
                .ok_or("核心尚未就绪")?
                .version
                .clone(),
        )
    }
    fn check_owned(&self, op: &Operation) -> Result<(), String> {
        let s = self.store.snapshot();
        if s.profile.mode == crate::profile::Mode::Generated {
            let config = crate::profile::config::build_check(
                &s.profile,
                &self.store.root,
                &s.managed.active.as_ref().ok_or("核心尚未就绪")?.version,
            )?;
            self.runtime.validate(
                &s.selected_path(&self.store.root)?,
                &config.path,
                &op.cancel,
            )
        } else {
            self.engine.check_local(&op.cancel)
        }
    }
    pub fn select_node(&self, id: String, expected: u64) -> Result<(), String> {
        let _op = self.gate.begin(Kind::Selection)?;
        if !self.engine.snapshot().initialized || self.runtime_snapshot().cleanup_pending {
            return Err("请等待初始化或完成网络清理".into());
        }
        self.store.select_node(&id, expected)?;
        self.wake.notify_one();
        Ok(())
    }
    pub fn connect(self: &Arc<Self>, node_id: String) -> Result<Receipt, String> {
        let op = self.gate.begin(Kind::Runtime)?;
        self.connect_owned(Some(node_id), op)
    }
    fn connect_owned(
        self: &Arc<Self>,
        node_id: Option<String>,
        op: Operation,
    ) -> Result<Receipt, String> {
        let receipt = op.receipt();
        let session = self.clone();
        let settings = self.store.snapshot();
        let core = self.engine.snapshot();
        if settings.profile.mode != crate::profile::Mode::Generated {
            return Err("请先停止并切换到节点模式".into());
        }
        if !core.initialized || !core.usable {
            return Err("请等待官方核心就绪".into());
        }
        if self.runtime_snapshot().cleanup_pending {
            return Err("请先停止并完成网络清理".into());
        }
        if node_id.is_none() && self.runtime_snapshot().pid.is_some() {
            return Err("连接已经运行，请明确选择切换节点".into());
        }
        let id = node_id
            .or_else(|| settings.profile.selected_node.clone())
            .ok_or("请先选择一个节点")?;
        let node = settings
            .profile
            .nodes
            .iter()
            .find(|n| n.id == id)
            .ok_or("节点不存在")?
            .clone();
        let mut input = self.connection_for(&settings, node, String::new())?;
        self.store.select_node(&id, settings.nodes_revision)?;
        self.invalidate_restore();
        self.runtime.clear_error();
        *self.target.lock().unwrap() = Some(input.node.summary());
        self.runtime.events.push(
            "connection",
            "started",
            format!(
                "连接节点：{}",
                self.target.lock().unwrap().as_ref().unwrap().name
            ),
        );
        tauri::async_runtime::spawn_blocking(move || {
            let result = (|| {
                let switching = session.tunnel.status().runtime.pid.is_some();
                if !switching {
                    session.ensure_stopped()?;
                    if let Err(e) = session.engine.adopt_owned(&op) {
                        session.engine.managed.error(e);
                    }
                }
                let version = if switching {
                    session
                        .applied
                        .lock()
                        .unwrap()
                        .as_ref()
                        .ok_or("当前连接信息缺失")?
                        .input
                        .core_version
                        .clone()
                } else {
                    session
                        .store
                        .snapshot()
                        .managed
                        .active
                        .as_ref()
                        .ok_or("请等待官方核心就绪")?
                        .version
                        .clone()
                };
                input.core_version = version;
                session.execute_connection(&op, input, !switching)
            })();
            if let Err(e) = result {
                session.runtime.report(e);
            }
            session.target.lock().unwrap().take();
            drop(op);
            session.wake.notify_one();
        });
        Ok(receipt)
    }
    fn start_tunnel_owned(
        &self,
        op: &Operation,
        input: Option<crate::profile::ConnectionInput>,
    ) -> Result<(), String> {
        self.ensure_stopped()?;
        if input.as_ref().is_some_and(|input| {
            !crate::profile::catalog::eligible(&self.store.snapshot().profile, &input.node)
        }) {
            return Err("恢复节点已更新或移除，请重新选择节点连接".into());
        }
        let explicit = input.is_some();
        if !explicit {
            if let Err(e) = self.engine.adopt_owned(op) {
                self.engine.managed.error(e);
            }
        }
        let input = match input {
            Some(input) => input,
            None => self.desired_connection()?,
        };
        self.execute_connection(op, input, !explicit)
    }
    fn execute_connection(
        &self,
        op: &Operation,
        mut input: crate::profile::ConnectionInput,
        allow_core_rollback: bool,
    ) -> Result<(), String> {
        if self.tunnel.status().phase == tunnel::Phase::CleanupRequired {
            return Err("请先停止并完成网络清理".into());
        }
        let epoch = self.intent.lock().unwrap().epoch;
        let saved = self.store.snapshot();
        if !saved.managed() {
            return Err("受控 TUN 仅使用官方受管核心".into());
        }
        input.validate()?;
        let reference = [
            saved.managed.active.as_ref(),
            saved.managed.previous.as_ref(),
        ]
        .into_iter()
        .flatten()
        .find(|r| r.version == input.core_version)
        .ok_or("固定核心材料缺失，请手动连接")?;
        if let Err(error) = self.engine.verify(reference, &op.cancel) {
            if allow_core_rollback
                && saved.managed.trial.is_some()
                && !op.cancel.load(Ordering::Acquire)
                && !self.gate.closing()
                && self.engine.rollback(&error, &op.cancel)?
            {
                input.core_version = self
                    .store
                    .snapshot()
                    .managed
                    .active
                    .as_ref()
                    .ok_or("没有上一核心")?
                    .version
                    .clone();
                return self
                    .execute_connection(op, input, false)
                    .map_err(|previous| format!("核心验证失败：{error}；上一版本：{previous}"));
            }
            return Err(error);
        }
        self.tunnel.prepare_core(&input.core_version, &op.cancel)?;
        let expected = if saved.managed.trial.is_some() && allow_core_rollback {
            match self.store.core(saved.core_revision, |s| {
                s.managed.trial = Some(Trial::Starting);
                Ok(())
            }) {
                Ok(saved) => saved.core_revision,
                Err(error) => {
                    let cleanup = self.tunnel.close();
                    return Err(format!(
                        "启动试用状态保存失败：{error}；停止结果：{cleanup:?}"
                    ));
                }
            }
        } else {
            saved.core_revision
        };
        self.runtime.clear_error();
        let result = self
            .tunnel
            .start(input.clone(), input.core_version.clone(), &op.cancel);
        if let Err(error) = result {
            if saved.managed.trial.is_some()
                && allow_core_rollback
                && self.tunnel.status().failure != Some(tunnel::Failure::CoreStart)
            {
                self.store.core(expected, |s| {
                    s.managed.trial = Some(Trial::AwaitingStart);
                    Ok(())
                })?;
            }
            if allow_core_rollback
                && saved.managed.trial.is_some()
                && self.tunnel.status().failure == Some(tunnel::Failure::CoreStart)
                && !op.cancel.load(Ordering::Acquire)
                && !self.gate.closing()
            {
                self.tunnel.stop_connection()?;
                if self.engine.rollback(&error, &op.cancel)? {
                    let previous = self.store.snapshot();
                    input.core_version = previous
                        .managed
                        .active
                        .as_ref()
                        .ok_or("没有可回退核心")?
                        .version
                        .clone();
                    return self
                        .execute_connection(op, input, false)
                        .map_err(|e| format!("新核心失败：{error}；上一核心失败：{e}"));
                }
            }
            return Err(error);
        }
        let intent = self.intent.lock().unwrap();
        if intent.epoch != epoch || op.cancel.load(Ordering::Acquire) || self.gate.closing() {
            drop(intent);
            self.tunnel.close()?;
            return Err("连接已取消".into());
        }
        let result = self.store.confirm_connection(expected, Some(input.clone()));
        drop(intent);
        if let Err(e) = result {
            let cleanup = self.tunnel.close();
            return Err(format!("启动确认保存失败：{e}；停止结果：{cleanup:?}"));
        }
        self.runtime.events.push(
            "connection",
            "succeeded",
            format!(
                "{} 已连接，TUN 双栈、路由和临时 DNS 已确认",
                input.node.name
            ),
        );
        let mut applied = self.applied.lock().unwrap();
        let actual = self.tunnel.status();
        *applied = (actual.phase == tunnel::Phase::Running && actual.runtime.pid.is_some())
            .then_some(Applied {
                operation_id: actual.operation_id,
                input,
            });
        Ok(())
    }
    fn apply_owned(&self, op: &Operation) -> Result<(), String> {
        if self.store.snapshot().profile.mode != crate::profile::Mode::Generated {
            return Err("原始配置请停止后重新启动".into());
        }
        let actual = self
            .applied
            .lock()
            .unwrap()
            .as_ref()
            .map(|a| a.input.clone())
            .ok_or("当前连接信息缺失")?;
        if !self
            .store
            .snapshot()
            .profile
            .nodes
            .iter()
            .any(|n| n.id == actual.node.id)
        {
            return Err("当前节点已从订阅移除，请选择其他节点连接".into());
        }
        let candidate =
            self.connection_for(&self.store.snapshot(), actual.node, actual.core_version)?;
        self.execute_connection(op, candidate, false)
    }
    pub fn activity(&self, query: crate::activity::Query) -> Result<crate::activity::Page, String> {
        query.validate()?;
        if self.store.snapshot().profile.mode != crate::profile::Mode::Generated
            || self.tunnel.status().phase != tunnel::Phase::Running
        {
            return Ok(crate::activity::Page {
                summary: crate::activity::Summary {
                    state: "unavailable".into(),
                    ..Default::default()
                },
                ..Default::default()
            });
        }
        self.tunnel.activity(query)
    }
    pub fn read_logs(
        &self,
        cursor: Option<crate::logs::Cursor>,
        until: Option<u64>,
        limit: usize,
    ) -> Result<crate::logs::ReadPage, String> {
        let mode = self.store.snapshot().profile.mode;
        let worker = if mode == crate::profile::Mode::Generated {
            self.tunnel.log_stream()
        } else {
            None
        };
        let stream_id = worker.clone().unwrap_or_else(|| "local".into());
        let same = cursor.as_ref().is_some_and(|c| c.stream_id == stream_id);
        let query = crate::logs::Query {
            after: if same {
                cursor.as_ref().unwrap().sequence
            } else {
                0
            },
            until: if same { until } else { None },
            limit,
        };
        query.validate()?;
        let page = if worker.is_some() {
            self.tunnel.logs(query)?
        } else {
            self.runtime.logs.page(query)?
        };
        if self.store.snapshot().profile.mode != mode
            || (worker.is_some() && self.tunnel.log_stream() != worker)
        {
            return Err("日志来源已改变，请重新读取".into());
        }
        Ok(crate::logs::ReadPage { stream_id, page })
    }
    fn start_process(&self, op: &Operation) -> Result<(), String> {
        if self.runtime.snapshot().pid.is_some() {
            return Err("sing-box 已在运行".into());
        }
        self.runtime.stopped()?;
        self.runtime.clear_error();
        if let Err(e) = self.engine.adopt_owned(op) {
            self.engine.managed.error(e);
        }
        self.engine.validate_pending(&op.cancel)?;
        let s = self.store.snapshot();
        let config = s.config_path.clone().ok_or("请先导入有效配置")?;
        let spec = StartSpec {
            executable: s.selected_path(&self.store.root)?,
            config: config.clone(),
            version: if s.managed() {
                s.managed.active.as_ref().map(|r| r.version.clone())
            } else {
                None
            },
        };
        let trial = s.managed() && s.managed.trial.is_some();
        if trial {
            self.store.core(s.core_revision, |v| {
                v.managed.trial = Some(Trial::Starting);
                Ok(())
            })?;
        }
        let result = (|| {
            if let Err(e) = self.engine.selected(&op.cancel) {
                self.engine.usable.store(false, Ordering::Release);
                return Err(e);
            }
            self.runtime.start(&spec, op.cancel.clone())
        })();
        if result.is_ok() {
            self.engine.usable.store(true, Ordering::Release);
            return Ok(());
        }
        let error = result.unwrap_err();
        if !trial {
            if s.managed()
                && !self.engine.usable.load(Ordering::Acquire)
                && !op.cancel.load(Ordering::Acquire)
                && self.engine.rollback(&error, &op.cancel)?
            {
                self.engine
                    .notify(format!("当前核心文件不可用，已回退：{error}"));
                let previous = self.store.snapshot();
                return self
                    .runtime
                    .start(
                        &StartSpec {
                            executable: previous.selected_path(&self.store.root)?,
                            config,
                            version: previous.managed.active.map(|r| r.version),
                        },
                        op.cancel.clone(),
                    )
                    .map_err(|e| format!("当前版本失败：{error}；上一版本未启动：{e}"));
            }
            return Err(error);
        }
        self.runtime.stopped()?;
        if op.cancel.load(Ordering::Acquire) || self.gate.closing() {
            let s = self.store.snapshot();
            self.store.core(s.core_revision, |v| {
                v.managed.trial = Some(Trial::AwaitingStart);
                Ok(())
            })?;
            return Err(error);
        }
        if self.engine.rollback(&error, &op.cancel)? {
            self.engine
                .notify(format!("新版启动失败，已回退上一版本：{error}"));
            let previous = self.store.snapshot();
            let spec = StartSpec {
                executable: previous.selected_path(&self.store.root)?,
                config,
                version: previous.managed.active.map(|r| r.version),
            };
            return self
                .runtime
                .start(&spec, op.cancel.clone())
                .map_err(|e| format!("新版失败：{error}；上一版本也未启动：{e}"));
        }
        self.engine
            .managed
            .suppressed
            .store(true, Ordering::Release);
        Err(error)
    }
    pub fn stop(&self) -> Result<(), String> {
        let op = self.gate.begin(Kind::Stop)?;
        self.invalidate_restore();
        self.stop_owned(&op)
    }
    pub fn remove_subscription(
        &self,
        id: String,
        expected: u64,
        disconnect: bool,
        session_id: Option<String>,
    ) -> Result<(), String> {
        let op = self.gate.begin(Kind::NodeRemoval)?;
        crate::profile::catalog::source(&self.store.snapshot().profile, &id, expected)?;
        let snapshot = self.runtime_snapshot();
        if snapshot.cleanup_pending {
            return Err("请先完成网络清理，再删除订阅".into());
        }
        let in_use = self
            .applied
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|a| a.input.node.origin.belongs_to(&id))
            && snapshot.pid.is_some();
        if in_use {
            if !disconnect || self.tunnel.status().session_id != session_id {
                return Err("当前连接已改变，请重新确认断开并删除".into());
            }
            self.invalidate_restore();
            let saved = self.store.resume(false);
            self.tunnel.disconnect()?;
            self.finish_stopped()?;
            saved?;
            self.ensure_stopped()?;
        }
        crate::core::package::cancelled(&op.cancel)?;
        self.store.subscription(|p| {
            crate::core::package::cancelled(&op.cancel)?;
            crate::profile::catalog::remove(p, &id, expected)
        })?;
        self.wake.notify_one();
        Ok(())
    }
    fn stop_owned(&self, op: &Operation) -> Result<(), String> {
        self.runtime
            .events
            .push("connection", "started", "正在断开并释放网络");
        let saved = self.store.resume(false);
        self.gate.cancel_runtime();
        // When cancelling an in-flight start, its owner must release the runtime ticket first.
        if self.gate.runtime_other(op.id) {
            self.gate.wait_runtime(op.id)?;
        }
        let stopped = self.tunnel.disconnect().and_then(|_| self.finish_stopped());
        if let Err(e) = saved {
            return Err(format!(
                "恢复状态保存失败，下次启动仍可能恢复：{e}；实际停止结果：{stopped:?}"
            ));
        }
        if stopped.is_ok() {
            self.runtime
                .events
                .push("connection", "succeeded", "连接已断开，网络资源已释放");
        }
        stopped
    }
    pub fn invalidate_restore(&self) {
        let mut i = self.intent.lock().unwrap();
        i.epoch += 1;
        i.restore = Restore::Finished;
        if let Some(id) = i.restore_operation {
            self.gate.cancel_operation(id);
        }
    }
    pub fn set_restore(&self, enabled: bool) -> Result<settings::Settings, String> {
        let value = self.store.restore_preference(enabled)?;
        if !enabled {
            let mut i = self.intent.lock().unwrap();
            if matches!(i.restore, Restore::Waiting | Restore::Starting) {
                i.epoch += 1;
                i.restore = Restore::Finished;
                if let Some(id) = i.restore_operation {
                    self.gate.cancel_operation(id);
                }
            }
        }
        Ok(value)
    }
    fn arm_restore(&self) {
        let s = self.store.snapshot();
        let mut i = self.intent.lock().unwrap();
        if s.profile.mode == crate::profile::Mode::Generated
            && !crate::platform::authorization::can_resume()
        {
            return;
        }
        if i.epoch == 0 && s.startup.restore_core_on_launch && s.startup.resume_core {
            if self.engine.restore_safe.load(Ordering::Acquire) && self.store.error().is_none() {
                i.restore = Restore::Waiting;
            } else {
                i.restore = Restore::Finished;
                self.engine
                    .notify("自动恢复已暂停：上次启动未确认，请手动处理");
            }
        }
    }
    pub fn restore_tick(self: &Arc<Self>) {
        let mut i = self.intent.lock().unwrap();
        if i.restore != Restore::Waiting || self.gate.closing() {
            return;
        }
        let s = self.store.snapshot();
        let fail = if !s.startup.restore_core_on_launch || !s.startup.resume_core {
            Some("自动恢复已取消".into())
        } else if s.profile.mode == crate::profile::Mode::Generated
            && (!crate::platform::authorization::can_resume()
                || s.startup.last_connection.is_none())
        {
            Some("TUN 自动恢复需要手动确认系统授权，请点击启动；不会在后台反复请求权限".into())
        } else if missing_restore_config(&s) {
            Some("自动恢复失败：请先导入配置".into())
        } else if !s.managed() && !self.engine.usable.load(Ordering::Acquire) {
            Some("自动恢复失败：外部核心路径不可用".into())
        } else if !self.engine.usable.load(Ordering::Acquire)
            && !self.gate.core_fetching()
            && matches!(
                self.engine.managed.snapshot().phase,
                Phase::Error | Phase::Paused
            )
        {
            Some("自动恢复失败：必需核心准备未完成，请手动重试".into())
        } else {
            None
        };
        if let Some(error) = fail {
            i.restore = Restore::Finished;
            self.runtime.report(error);
            return;
        }
        if !self.engine.usable.load(Ordering::Acquire) || self.gate.runtime_busy() {
            return;
        }
        let Ok(op) = self.gate.begin(Kind::Runtime) else {
            return;
        };
        i.restore = Restore::Starting;
        i.restore_operation = Some(op.id);
        drop(i);
        let core = self.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let s = core.store.snapshot();
            let result = if s.profile.mode == crate::profile::Mode::Generated {
                core.start_tunnel_owned(&op, s.startup.last_connection)
            } else {
                core.start_owned(&op)
            };
            if let Err(e) = result {
                core.runtime.report(format!("自动恢复失败：{e}"));
            }
            let mut i = core.intent.lock().unwrap();
            i.restore = Restore::Finished;
            i.restore_operation = None;
            drop(i);
            drop(op);
            core.wake.notify_one();
        });
    }
}
impl Drop for SessionService {
    fn drop(&mut self) {
        let _ = self.shutdown();
    }
}

#[cfg(test)]
mod tests {
    use super::Applied;
    #[test]
    fn refreshed_parameters_are_separate_from_applied_settings_and_removed_nodes_cannot_apply() {
        let root = std::env::temp_dir().join(format!(
            "sing-shell-refresh-session-{}-{}",
            std::process::id(),
            crate::logs::now()
        ));
        let app = crate::app::Application::open(root.clone(), "0.13.0".into()).unwrap();
        let preview = app
            .profiles
            .preview("trojan://before@host.test:443#A")
            .unwrap();
        app.profiles
            .commit(preview.ticket, preview.nodes_revision)
            .unwrap();
        let initial = app.store.snapshot();
        let input = app
            .session
            .connection_for(&initial, initial.profile.nodes[0].clone(), "1.14.4".into())
            .unwrap();
        *app.session.applied.lock().unwrap() = Some(Applied {
            operation_id: 0,
            input: input.clone(),
        });
        assert_eq!(app.session.snapshot().running_node_state, "current");
        app.store
            .profile(initial.nodes_revision, |p| {
                p.nodes[0].spec = crate::profile::import::parse("trojan://after@new.test:443#A")?
                    .nodes
                    .remove(0)
                    .spec;
                Ok(())
            })
            .unwrap();
        assert_eq!(app.session.snapshot().running_node_state, "updated");
        let desired = app
            .session
            .connection_for(
                &app.store.snapshot(),
                input.node.clone(),
                input.core_version.clone(),
            )
            .unwrap();
        assert_eq!(desired.fingerprint(), input.fingerprint());
        let current = app.store.snapshot();
        app.store
            .profile(current.nodes_revision, |p| {
                p.nodes.clear();
                Ok(())
            })
            .unwrap();
        assert_eq!(app.session.snapshot().running_node_state, "removed");
        let operation = app.gate.begin(crate::app::Kind::Runtime).unwrap();
        assert!(app
            .session
            .apply_owned(&operation)
            .unwrap_err()
            .contains("移除"));
        drop(operation);
        drop(app);
        let _ = std::fs::remove_dir_all(root);
    }
    #[test]
    fn pending_settings_and_apply_keep_the_actual_node_when_selection_differs() {
        let root = std::env::temp_dir().join(format!(
            "sing-shell-selected-{}-{}",
            std::process::id(),
            crate::logs::now()
        ));
        let app = crate::app::Application::open(root.clone(), "0.9.0".into()).unwrap();
        let preview = app
            .profiles
            .preview("trojan://private-a@example.test:443#A\ntrojan://private-b@example.test:444#B")
            .unwrap();
        app.profiles.commit(preview.ticket, 0).unwrap();
        let mut settings = app.store.snapshot();
        let a = settings.profile.nodes[0].clone();
        let b = settings.profile.nodes[1].clone();
        let actual = app
            .session
            .connection_for(&settings, a.clone(), "1.14.4".into())
            .unwrap();
        settings.profile.selected_node = Some(b.id);
        let same = app
            .session
            .connection_for(&settings, actual.node.clone(), actual.core_version.clone())
            .unwrap();
        assert_eq!(actual.fingerprint(), same.fingerprint());
        settings.profile.connection.ipv4_compatibility = true;
        let changed = app
            .session
            .connection_for(&settings, actual.node, actual.core_version)
            .unwrap();
        assert_eq!(changed.node.id, a.id);
        assert_ne!(changed.fingerprint(), same.fingerprint());
        drop(app);
        let _ = std::fs::remove_dir_all(root);
    }
    #[test]
    fn node_restore_does_not_require_an_external_configuration() {
        let mut settings = crate::settings::Settings::default();
        assert!(settings.profile.mode == crate::profile::Mode::Generated);
        assert!(!super::missing_restore_config(&settings));
        settings.profile.mode = crate::profile::Mode::ExternalConfig;
        assert!(super::missing_restore_config(&settings));
        settings.config_path = Some(std::path::PathBuf::from("config.json"));
        assert!(!super::missing_restore_config(&settings));
    }
}
