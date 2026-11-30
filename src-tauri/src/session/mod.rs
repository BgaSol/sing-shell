use crate::{
    app::{Admission, Kind, Operation, Receipt},
    core::managed::Phase,
    core::{self, package, CoreService},
    runtime::{self, RuntimeService, StartSpec},
    settings::{self, SettingsStore, Trial},
};
mod connection;
pub mod tunnel;
mod view;
pub use connection::ConnectionAction;
use connection::{ConnectionRequest, Target};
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
    Reconnect,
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
    pub can_reconnect: bool,
    pub can_edit_connection: bool,
    pub reconnect_blocked_reason: Option<String>,
    pub connection_action: Option<connection::ConnectionAction>,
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
#[derive(Clone)]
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
    target: Mutex<Option<ConnectionRequest>>,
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
            return self.connect_owned(Target::Selected, op);
        }
        if matches!(action, Action::Reconnect) {
            return self.connect_owned(Target::Current, op);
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
        if matches!(action, Action::Start | Action::Stop | Action::Reconnect) {
            self.invalidate_restore();
        }
        let receipt = op.receipt();
        let core = self.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let result = match action {
                Action::Start => core.start_owned(&op),
                Action::Stop => core.stop_owned(&op),
                Action::Check => core.check_owned(&op),
                Action::Reconnect => Err("原始配置请停止后重新启动".into()),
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
    fn refreshed_parameters_keep_actual_input_and_removed_nodes_cannot_reconnect() {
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
            .current_connection(&app.store.snapshot(), &input)
            .err()
            .unwrap()
            .contains("移除"));
        drop(operation);
        drop(app);
        let _ = std::fs::remove_dir_all(root);
    }
    #[test]
    fn pending_settings_keep_the_actual_node_when_selection_differs() {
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
