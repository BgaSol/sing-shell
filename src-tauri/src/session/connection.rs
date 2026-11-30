use super::*;
#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ConnectionAction {
    Connect,
    Switch,
    Reconnect,
}
#[derive(Clone)]
pub(super) struct ConnectionRequest {
    pub admission_id: u64,
    pub action: ConnectionAction,
    pub node: crate::profile::NodeSummary,
}
pub(super) enum Target {
    Selected,
    Node(String),
    Current,
}
impl SessionService {
    pub(super) fn connection_for(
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
    pub(super) fn desired_connection(&self) -> Result<crate::profile::ConnectionInput, String> {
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
    pub(super) fn check_owned(&self, op: &Operation) -> Result<(), String> {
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
        self.connect_owned(Target::Node(node_id), op)
    }
    pub(super) fn connect_owned(
        self: &Arc<Self>,
        target: Target,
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
        if self.store.error().is_some() {
            return Err("请先处理设置存储错误".into());
        }
        let switching = self.tunnel.status().runtime.pid.is_some();
        let (input, action) = match target {
            Target::Current => {
                if !switching {
                    return Err("当前没有可重连的连接".into());
                }
                let actual = self
                    .applied
                    .lock()
                    .unwrap()
                    .clone()
                    .ok_or("当前连接信息缺失")?;
                (
                    self.current_connection(&settings, &actual.input)?,
                    ConnectionAction::Reconnect,
                )
            }
            Target::Selected | Target::Node(_) => {
                let explicit = matches!(target, Target::Node(_));
                if !explicit && switching {
                    return Err("连接已经运行，请明确选择切换节点".into());
                }
                let id = match target {
                    Target::Node(id) => id,
                    _ => settings
                        .profile
                        .selected_node
                        .clone()
                        .ok_or("请先选择一个节点")?,
                };
                let node = settings
                    .profile
                    .nodes
                    .iter()
                    .find(|n| n.id == id)
                    .ok_or("节点不存在")?
                    .clone();
                let input = self.connection_for(&settings, node, String::new())?;
                if explicit {
                    self.store.select_node(&id, settings.nodes_revision)?;
                }
                (
                    input,
                    if switching {
                        ConnectionAction::Switch
                    } else {
                        ConnectionAction::Connect
                    },
                )
            }
        };
        let mut input = input;
        self.invalidate_restore();
        self.runtime.clear_error();
        *self.target.lock().unwrap() = Some(ConnectionRequest {
            admission_id: op.id,
            action,
            node: input.node.summary(),
        });
        self.runtime.events.push(
            "connection",
            "started",
            format!(
                "连接节点：{}",
                self.target.lock().unwrap().as_ref().unwrap().node.name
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
            let mut target = session.target.lock().unwrap();
            if target.as_ref().is_some_and(|r| r.admission_id == op.id) {
                target.take();
            }
            drop(target);
            drop(op);
            session.wake.notify_one();
        });
        Ok(receipt)
    }
    pub(super) fn start_tunnel_owned(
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
    pub(super) fn execute_connection(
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
    pub(super) fn current_connection(
        &self,
        settings: &settings::Settings,
        actual: &crate::profile::ConnectionInput,
    ) -> Result<crate::profile::ConnectionInput, String> {
        let node = settings
            .profile
            .nodes
            .iter()
            .find(|node| node.id == actual.node.id && node.origin == actual.node.origin)
            .ok_or("当前节点已从订阅移除，请选择其他节点连接")?;
        self.connection_for(settings, node.clone(), actual.core_version.clone())
    }
}
