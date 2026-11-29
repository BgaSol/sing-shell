use super::{
    install,
    protocol::{self, exchange, Request, Startup, DISCONNECT_BUDGET, STOP_BUDGET},
    ConnectionInput, Phase, Snapshot,
};
use crate::platform::{authorization, network};
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc, Arc, Mutex,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

#[derive(Clone, Copy, PartialEq)]
enum Lifecycle {
    Absent,
    Opening,
    Ready,
    Closing,
}
struct View {
    snapshot: Snapshot,
    lifecycle: Lifecycle,
    pending: Option<u64>,
}
struct Shared {
    view: Mutex<View>,
    busy: Arc<AtomicBool>,
    history: Mutex<crate::logs::Buffer>,
    on_stopped: Box<dyn Fn(u64) + Send + Sync>,
}
impl Shared {
    fn update(&self, edit: impl FnOnce(&mut View)) {
        let mut view = self.view.lock().unwrap();
        edit(&mut view);
        let s = &view.snapshot;
        let stopped = matches!(view.lifecycle, Lifecycle::Ready | Lifecycle::Absent)
            && view.pending.is_none()
            && s.runtime.pid.is_none()
            && !s.runtime.cleanup_pending
            && s.operation.is_none()
            && matches!(s.phase, Phase::Stopped | Phase::Failed);
        self.busy.store(
            view.pending.is_some()
                || matches!(view.lifecycle, Lifecycle::Opening | Lifecycle::Closing)
                || s.runtime.pid.is_some()
                || s.runtime.cleanup_pending
                || s.operation.is_some()
                || s.core_received.is_some()
                || matches!(
                    s.phase,
                    Phase::Authorizing
                        | Phase::Preparing
                        | Phase::Starting
                        | Phase::Running
                        | Phase::Stopping
                        | Phase::CleanupRequired
                ),
            Ordering::Release,
        );
        let completed_id = view.snapshot.operation_id;
        drop(view);
        if stopped {
            (self.on_stopped)(completed_id);
        }
    }
    fn publish(&self, mut snapshot: Snapshot, completed: Option<u64>) {
        if let Some(page) = &snapshot.log_page {
            if let Err(error) = self.history.lock().unwrap().merge(page) {
                snapshot.log_page = None;
                snapshot.log_error = Some(error);
            }
        }
        self.update(|view| {
            if view.pending.is_some() && view.pending == completed {
                view.pending = None;
            }
            if view.pending.is_some() && view.pending != Some(snapshot.operation_id) {
                snapshot.operation_id = view.snapshot.operation_id;
                snapshot.operation = view.snapshot.operation.clone();
                snapshot.operation_error = view.snapshot.operation_error.clone();
                if snapshot.runtime.pid.is_none() {
                    snapshot.phase = view.snapshot.phase;
                }
            } else {
                snapshot.operation_id = snapshot
                    .operation_id
                    .max(view.snapshot.operation_id)
                    .max(completed.unwrap_or(0));
            }
            if view.lifecycle == Lifecycle::Closing && snapshot.phase != Phase::CleanupRequired {
                snapshot.phase = Phase::Stopping;
            }
            view.snapshot = snapshot;
        });
    }
    fn snapshot(&self) -> Snapshot {
        self.view.lock().unwrap().snapshot.clone()
    }
}
struct Command {
    request: Request,
    id: Option<u64>,
    reply: Option<mpsc::Sender<Snapshot>>,
}
struct Client {
    tx: mpsc::SyncSender<Command>,
    finish: Arc<AtomicBool>,
    thread: JoinHandle<()>,
}
pub(super) struct Controller {
    root: PathBuf,
    shared: Arc<Shared>,
    client: Mutex<Option<Client>>,
    next: AtomicU64,
    log_epoch: AtomicU64,
}
impl Controller {
    pub fn new(
        root: PathBuf,
        busy: Arc<AtomicBool>,
        on_stopped: impl Fn(u64) + Send + Sync + 'static,
    ) -> Self {
        Self {
            root,
            shared: Arc::new(Shared {
                view: Mutex::new(View {
                    snapshot: Snapshot::default(),
                    lifecycle: Lifecycle::Absent,
                    pending: None,
                }),
                busy,
                history: Mutex::new(Default::default()),
                on_stopped: Box::new(on_stopped),
            }),
            client: Mutex::new(None),
            next: AtomicU64::new(0),
            log_epoch: AtomicU64::new(0),
        }
    }
    pub fn busy(&self) -> bool {
        self.shared.busy.load(Ordering::Acquire)
    }
    pub fn snapshot(&self) -> Snapshot {
        self.shared.snapshot()
    }
    pub fn status(&self) -> Snapshot {
        let view = self.shared.view.lock().unwrap();
        let state = &view.snapshot;
        Snapshot {
            runtime: state.runtime.clone(),
            network: state.network.clone(),
            phase: state.phase.clone(),
            error: state.error.clone(),
            failure: state.failure,
            authorization_stage: state.authorization_stage,
            log_page: None,
            log_error: None,
            session_id: state.session_id.clone(),
            running_node: state.running_node.clone(),
            running_connection_options: state.running_connection_options,
            running_bypass: state.running_bypass,
            operation_id: state.operation_id,
            operation: state.operation.clone(),
            operation_error: state.operation_error.clone(),
            activity_summary: state.activity_summary.clone(),
            activity_page: None,
            core_received: state.core_received,
        }
    }
    fn submit(&self, request: Request, id: u64, open: bool) -> Result<(), String> {
        self.reap();
        let mut guard = self.client.lock().unwrap();
        if guard
            .as_ref()
            .is_some_and(|c| c.finish.load(Ordering::Acquire))
        {
            return Err("上一授权会话仍在结束，请等待收尾".into());
        }
        if self.shared.view.lock().unwrap().lifecycle == Lifecycle::Closing {
            return Err("上一授权会话仍在结束，请等待收尾".into());
        }
        if guard.is_none() && !open {
            return Err("网络控制已结束，请重试清理".into());
        }
        let previous_cleanup = self.snapshot().phase == Phase::CleanupRequired;
        {
            let view = self.shared.view.lock().unwrap();
            if view.pending.is_some() {
                return Err("已有网络控制任务在处理中".into());
            }
        }
        self.shared.update(|view| {
            view.pending = Some(id);
            view.snapshot.operation_id = id;
            view.snapshot.operation = Some("queued".into());
            view.snapshot.operation_error = None;
            view.snapshot.error = None;
            if view.snapshot.runtime.pid.is_none() {
                view.snapshot.phase = Phase::Preparing;
            }
        });
        let command = Command {
            request,
            id: Some(id),
            reply: None,
        };
        if let Some(client) = guard.as_ref() {
            if client.tx.try_send(command).is_err() {
                client.finish.store(true, Ordering::Release);
                self.shared.update(|v| {
                    v.lifecycle = Lifecycle::Closing;
                    v.pending = None;
                    v.snapshot.phase = Phase::CleanupRequired;
                    v.snapshot.error = Some("授权进程已断开，请重试清理".into());
                });
                return Err("授权进程已断开，请重试清理".into());
            }
        } else {
            let (tx, rx) = mpsc::sync_channel(8);
            tx.try_send(command).map_err(|e| e.to_string())?;
            let finish = Arc::new(AtomicBool::new(false));
            self.shared.update(|v| {
                v.lifecycle = Lifecycle::Opening;
                v.snapshot.phase = Phase::Authorizing;
                v.snapshot.authorization_stage = None;
            });
            self.shared.history.lock().unwrap().clear();
            self.log_epoch.fetch_add(1, Ordering::AcqRel);
            let shared = self.shared.clone();
            let root = self.root.clone();
            let signal = finish.clone();
            let thread = thread::spawn(move || run(root, shared, rx, signal, previous_cleanup));
            *guard = Some(Client { tx, finish, thread });
        }
        Ok(())
    }
    fn id(&self) -> u64 {
        self.next.fetch_add(1, Ordering::AcqRel) + 1
    }
    fn wait(&self, id: u64, cancel: &AtomicBool, budget: Duration) -> Result<Snapshot, String> {
        let deadline = Instant::now() + budget;
        loop {
            if cancel.load(Ordering::Acquire) {
                self.request_close();
                self.wait_closed(DISCONNECT_BUDGET)?;
                return Err("连接已取消".into());
            }
            let s = self.snapshot();
            if s.phase == Phase::CleanupRequired {
                return Err(s.error.unwrap_or("网络资源尚未清理".into()));
            }
            if s.operation_id == id && s.operation.is_none() {
                if let Some(error) = s.operation_error.clone().or(s.error.clone()) {
                    return Err(error);
                }
                return Ok(s);
            }
            if self.reap() {
                return Err(s.error.unwrap_or("网络控制会话已结束".into()));
            }
            if Instant::now() >= deadline {
                self.request_close();
                self.wait_closed(DISCONNECT_BUDGET)?;
                return Err("网络操作超时，请重试".into());
            }
            thread::sleep(Duration::from_millis(25));
        }
    }
    pub fn prepare_core(&self, version: &str, cancel: &AtomicBool) -> Result<(), String> {
        if self.snapshot().phase == Phase::CleanupRequired {
            return Err("请先完成网络清理".into());
        }
        let id = self.id();
        self.submit(
            Request::CoreBegin {
                version: version.into(),
                material: install::material_for(&self.root, version),
                operation_id: id,
            },
            id,
            true,
        )?;
        self.wait(id, cancel, Duration::from_secs(180)).map(|_| ())
    }
    pub fn start(
        &self,
        input: ConnectionInput,
        version: String,
        cancel: &AtomicBool,
    ) -> Result<(), String> {
        if self.snapshot().phase == Phase::CleanupRequired {
            return Err("请先完成网络清理".into());
        }
        input.validate()?;
        let id = self.id();
        self.submit(
            Request::Start {
                input,
                core_version: version,
                operation_id: id,
            },
            id,
            false,
        )?;
        let s = self.wait(id, cancel, Duration::from_secs(180))?;
        if s.phase == Phase::Running && s.network.ready() {
            Ok(())
        } else {
            Err(s.error.unwrap_or("TUN 启动失败".into()))
        }
    }
    pub fn stop_connection(&self) -> Result<(), String> {
        self.reap();
        if self.client.lock().unwrap().is_none() {
            return if self.snapshot().phase == Phase::CleanupRequired {
                Err("控制会话已结束，请重试清理".into())
            } else {
                Ok(())
            };
        }
        let closing = self.shared.view.lock().unwrap().lifecycle == Lifecycle::Closing;
        if closing {
            return self.wait_closed(DISCONNECT_BUDGET);
        }
        let in_progress = {
            let v = self.shared.view.lock().unwrap();
            v.lifecycle == Lifecycle::Opening
                || v.pending.is_some()
                || v.snapshot.operation.is_some()
        };
        if in_progress {
            return self.close();
        }
        let id = self.id();
        self.submit(Request::Stop, id, false)?;
        let s = self.wait(id, &AtomicBool::new(false), STOP_BUDGET)?;
        if s.phase == Phase::Stopped {
            Ok(())
        } else {
            Err(s.error.unwrap_or("网络资源尚未清理".into()))
        }
    }
    pub fn cleanup_only(&self) -> Result<(), String> {
        self.reap();
        if self.client.lock().unwrap().is_some() {
            return self.stop_connection();
        }
        let id = self.id();
        self.submit(Request::Stop, id, true)?;
        let s = self.wait(id, &AtomicBool::new(false), Duration::from_secs(180))?;
        if s.phase == Phase::Stopped {
            Ok(())
        } else {
            Err(s.error.unwrap_or("网络资源尚未清理".into()))
        }
    }
    fn request_close(&self) {
        let guard = self.client.lock().unwrap();
        if let Some(client) = guard.as_ref() {
            client.finish.store(true, Ordering::Release);
            self.shared.update(|v| {
                v.lifecycle = Lifecycle::Closing;
                if v.snapshot.phase != Phase::CleanupRequired {
                    v.snapshot.phase = Phase::Stopping;
                }
            });
        }
    }
    pub fn close(&self) -> Result<(), String> {
        self.reap();
        self.request_close();
        self.wait_closed(DISCONNECT_BUDGET)
    }
    fn wait_closed(&self, budget: Duration) -> Result<(), String> {
        let deadline = Instant::now() + budget;
        while !self.reap() {
            if Instant::now() >= deadline {
                self.shared.update(|v| {
                    v.snapshot.phase = Phase::CleanupRequired;
                    v.snapshot.error = Some("授权进程尚未结束，请重试停止并等待清理".into());
                });
                return Err("授权进程尚未结束".into());
            }
            thread::sleep(Duration::from_millis(25));
        }
        let s = self.snapshot();
        if s.phase == Phase::CleanupRequired {
            Err(s.error.unwrap_or("网络资源尚未清理".into()))
        } else {
            Ok(())
        }
    }
    fn reap(&self) -> bool {
        let completed = {
            let mut guard = self.client.lock().unwrap();
            if guard.as_ref().is_some_and(|c| c.thread.is_finished()) {
                guard.take()
            } else if guard.is_none() {
                return true;
            } else {
                return false;
            }
        };
        if let Some(client) = completed {
            if client.thread.join().is_err() {
                self.shared.update(|v| {
                    v.lifecycle = Lifecycle::Absent;
                    v.pending = None;
                    v.snapshot.phase = Phase::CleanupRequired;
                    v.snapshot.error = Some("网络控制线程异常结束，请重试清理".into());
                });
            }
        }
        true
    }
    fn query(&self, request: Request) -> Result<Snapshot, String> {
        let (tx, rx) = mpsc::channel();
        {
            let guard = self.client.lock().unwrap();
            let client = guard.as_ref().ok_or("当前没有活动会话")?;
            if client.finish.load(Ordering::Acquire) || client.thread.is_finished() {
                return Err("网络控制会话正在结束".into());
            }
            client
                .tx
                .try_send(Command {
                    request,
                    id: None,
                    reply: Some(tx),
                })
                .map_err(|_| "授权进程已断开")?;
        }
        rx.recv_timeout(Duration::from_secs(5))
            .map_err(|_| "活动查询超时".into())
    }
    pub fn activity(&self, query: crate::activity::Query) -> Result<crate::activity::Page, String> {
        query.validate()?;
        if self.snapshot().phase != Phase::Running {
            return Ok(crate::activity::Page {
                summary: crate::activity::Summary {
                    state: "unavailable".into(),
                    ..Default::default()
                },
                ..Default::default()
            });
        }
        self.query(Request::Activity { query })?
            .activity_page
            .ok_or_else(|| "活动数据不可用".into())
    }
    pub fn log_stream(&self) -> Option<String> {
        if self.client.lock().unwrap().is_some() || !self.shared.history.lock().unwrap().is_empty()
        {
            Some(format!("worker-{}", self.log_epoch.load(Ordering::Acquire)))
        } else {
            None
        }
    }
    pub fn logs(&self, query: crate::logs::Query) -> Result<crate::logs::Page, String> {
        query.validate()?;
        if self
            .client
            .lock()
            .unwrap()
            .as_ref()
            .is_none_or(|c| c.thread.is_finished() || c.finish.load(Ordering::Acquire))
        {
            return self.shared.history.lock().unwrap().page(query);
        }
        let s = self.query(Request::Logs { query })?;
        if let Some(error) = s.log_error {
            return Err(error);
        }
        s.log_page.ok_or_else(|| "日志分页响应缺失".into())
    }
}
impl Drop for Controller {
    fn drop(&mut self) {
        let _ = self.close();
    }
}

fn run(
    root: PathBuf,
    shared: Arc<Shared>,
    rx: mpsc::Receiver<Command>,
    finish: Arc<AtomicBool>,
    previous_cleanup: bool,
) {
    let mut outcome = Outcome::default();
    let result = (|| {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|e| e.to_string())?;
        runtime.block_on(async {
            let mut connection = authorization::connect(&root, &finish, &|stage| {
                shared.update(|v| v.snapshot.authorization_stage = Some(stage))
            })
            .await?;
            let result = conversation(
                &mut connection.channel,
                &root,
                &shared,
                &rx,
                &finish,
                &mut outcome,
            )
            .await;
            if result.is_err() && !outcome.rejected && !outcome.cleaned {
                shared.update(|v| {
                    v.lifecycle = Lifecycle::Closing;
                    v.snapshot.phase = Phase::CleanupRequired;
                });
            } else {
                shared.update(|v| v.lifecycle = Lifecycle::Closing);
            }
            connection.finish().await?;
            result
        })
    })();
    complete(&shared, outcome, previous_cleanup, result);
}

#[derive(Default)]
struct Outcome {
    owned: bool,
    rejected: bool,
    cleaned: bool,
}

fn complete(shared: &Shared, outcome: Outcome, previous_cleanup: bool, result: Result<(), String>) {
    let cleanup = result.is_err()
        && !outcome.cleaned
        && (previous_cleanup
            || outcome.owned
            || (!outcome.rejected && network::require_clear().is_err()));
    shared.update(|view| {
        let completed_id = view.snapshot.operation_id;
        view.lifecycle = Lifecycle::Absent;
        view.pending = None;
        match result {
            Ok(()) => {
                view.snapshot = Snapshot {
                    operation_id: completed_id,
                    ..Default::default()
                }
            }
            Err(error) => {
                if outcome.cleaned {
                    view.snapshot = Snapshot {
                        operation_id: completed_id,
                        ..Default::default()
                    };
                }
                view.snapshot.operation = None;
                view.snapshot.core_received = None;
                view.snapshot.phase = if cleanup {
                    Phase::CleanupRequired
                } else {
                    Phase::Failed
                };
                view.snapshot.error = Some(error.clone());
                view.snapshot.runtime.error = Some(error);
            }
        }
    });
}

async fn conversation(
    channel: &mut authorization::Channel,
    root: &std::path::Path,
    shared: &Shared,
    rx: &mpsc::Receiver<Command>,
    finish: &AtomicBool,
    outcome: &mut Outcome,
) -> Result<(), String> {
    match protocol::startup(channel).await? {
        Startup::Owned { .. } => {
            outcome.owned = true;
        }
        Startup::Rejected { message, .. } => {
            outcome.rejected = true;
            return Err(message);
        }
    }
    let initial = exchange(channel, &Request::Stop).await?;
    if initial.phase == Phase::CleanupRequired {
        shared.update(|v| {
            v.pending = None;
            if v.lifecycle != Lifecycle::Closing {
                v.lifecycle = Lifecycle::Ready;
            }
            v.snapshot = initial.clone();
        });
    } else {
        shared.update(|v| {
            if v.lifecycle != Lifecycle::Closing {
                v.lifecycle = Lifecycle::Ready;
            }
        });
    }
    let mut initialized = initial.phase == Phase::Stopped;
    loop {
        let command = if finish.load(Ordering::Acquire) {
            Command {
                request: Request::Quit,
                id: None,
                reply: None,
            }
        } else {
            match rx.try_recv() {
                Ok(c) => c,
                Err(mpsc::TryRecvError::Disconnected) => Command {
                    request: Request::Quit,
                    id: None,
                    reply: None,
                },
                Err(mpsc::TryRecvError::Empty) => Command {
                    request: Request::Poll,
                    id: None,
                    reply: None,
                },
            }
        };
        let quit = matches!(command.request, Request::Quit);
        let poll = matches!(command.request, Request::Poll);
        if quit {
            shared.update(|v| v.lifecycle = Lifecycle::Closing);
        }
        let mut response = if !initialized
            && matches!(
                command.request,
                Request::CoreBegin { .. } | Request::Start { .. }
            ) {
            initial.clone()
        } else if let Request::CoreBegin {
            version,
            material,
            operation_id,
        } = &command.request
        {
            match install::provision(
                channel,
                root,
                version,
                material.clone(),
                finish,
                |s| shared.publish(s, None),
                *operation_id,
            )
            .await
            {
                Ok(mut snapshot) => {
                    snapshot.operation_id = *operation_id;
                    snapshot.operation = None;
                    snapshot.operation_error = snapshot.error.clone();
                    snapshot
                }
                Err(install::ProvisionError::Interrupted(error)) => {
                    shared.update(|v| v.lifecycle = Lifecycle::Closing);
                    let stopped = exchange(channel, &Request::Quit).await?;
                    let mut failed = stopped.clone();
                    failed.error = Some(error.clone());
                    failed.operation_error = Some(error.clone());
                    shared.publish(failed, command.id);
                    if stopped.phase != Phase::Stopped {
                        return Err(stopped.error.unwrap_or(error));
                    }
                    protocol::confirm_closed(channel).await?;
                    outcome.cleaned = true;
                    return Err(error);
                }
                Err(install::ProvisionError::Transport(error)) => return Err(error),
            }
        } else {
            exchange(channel, &command.request).await?
        };
        if matches!(command.request, Request::Stop) && response.phase == Phase::Stopped {
            initialized = true;
        }
        if let Some(id) = command.id {
            if matches!(command.request, Request::Stop) {
                response.operation_id = id;
            }
        }
        if let Some(reply) = command.reply {
            let _ = reply.send(response.clone());
        } else {
            shared.publish(response.clone(), command.id);
        }
        if quit {
            if response.phase != Phase::Stopped {
                return Err(response.error.unwrap_or("网络资源尚未清理".into()));
            }
            protocol::confirm_closed(channel).await?;
            outcome.cleaned = true;
            break;
        }
        if poll {
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    }
    Ok::<_, String>(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn controller() -> Controller {
        Controller::new(
            std::env::temp_dir(),
            Arc::new(AtomicBool::new(false)),
            |_| {},
        )
    }
    fn runtime() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
    }
    #[test]
    fn queued_work_and_closing_cannot_publish_an_idle_stop() {
        let c = controller();
        c.shared.update(|v| {
            v.lifecycle = Lifecycle::Opening;
            v.pending = Some(9);
            v.snapshot.operation_id = 9;
            v.snapshot.operation = Some("queued".into());
            v.snapshot.phase = Phase::Authorizing;
        });
        c.shared.publish(Snapshot::default(), None);
        assert!(c.busy());
        assert_eq!(c.snapshot().operation_id, 9);
        assert_eq!(c.snapshot().phase, Phase::Authorizing);
        c.shared.update(|v| v.lifecycle = Lifecycle::Ready);
        c.shared.publish(Snapshot::default(), Some(9));
        assert!(!c.busy());
        c.shared.update(|v| v.lifecycle = Lifecycle::Closing);
        c.shared.publish(Snapshot::default(), None);
        assert!(c.busy());
        assert_eq!(c.snapshot().phase, Phase::Stopping);
        c.shared.update(|v| {
            v.lifecycle = Lifecycle::Absent;
            v.snapshot = Snapshot::default();
        });
    }
    #[test]
    fn rejected_start_does_not_invent_network_cleanup_or_discard_old_debt() {
        for debt in [false, true] {
            let c = controller();
            complete(
                &c.shared,
                Outcome {
                    rejected: true,
                    ..Default::default()
                },
                debt,
                Err("occupied".into()),
            );
            assert_eq!(
                c.snapshot().phase,
                if debt {
                    Phase::CleanupRequired
                } else {
                    Phase::Failed
                }
            );
            assert_eq!(c.busy(), debt);
            c.shared.update(|v| v.snapshot = Snapshot::default());
        }
    }
    #[test]
    fn close_timeout_retains_owner_and_retry_waits_for_the_same_thread() {
        let c = controller();
        let (release, wait) = mpsc::channel();
        let (tx, _rx) = mpsc::sync_channel(8);
        c.shared.update(|v| v.lifecycle = Lifecycle::Closing);
        let shared = c.shared.clone();
        *c.client.lock().unwrap() = Some(Client {
            tx,
            finish: Arc::new(AtomicBool::new(true)),
            thread: thread::spawn(move || {
                wait.recv().unwrap();
                shared.update(|v| {
                    v.lifecycle = Lifecycle::Absent;
                    v.snapshot = Snapshot::default();
                });
            }),
        });
        assert!(c.wait_closed(Duration::from_millis(10)).is_err());
        assert!(c.client.lock().unwrap().is_some());
        assert!(c.busy());
        release.send(()).unwrap();
        c.wait_closed(Duration::from_secs(1)).unwrap();
        assert!(c.client.lock().unwrap().is_none());
        assert!(!c.busy());
    }
    #[test]
    fn existing_session_stops_repeatedly_then_quits_without_reopening() {
        runtime().block_on(async {
            let c = controller();
            let (client, server) = tokio::io::duplex(16384);
            let mut client: authorization::Channel = Box::new(client);
            let mut server: authorization::Channel = Box::new(server);
            let (tx, rx) = mpsc::sync_channel(8);
            for id in [1, 2] {
                tx.try_send(Command {
                    request: Request::Stop,
                    id: Some(id),
                    reply: None,
                })
                .unwrap();
            }
            drop(tx);
            let mut outcome = Outcome::default();
            let finish = AtomicBool::new(false);
            let (result, _) = tokio::join!(
                conversation(&mut client, &c.root, &c.shared, &rx, &finish, &mut outcome),
                async {
                    protocol::write(
                        &mut server,
                        &Startup::Owned {
                            snapshot: Snapshot::default(),
                        },
                    )
                    .await
                    .unwrap();
                    for _ in 0..3 {
                        assert!(matches!(
                            protocol::read::<Request>(&mut server).await.unwrap(),
                            Request::Stop
                        ));
                        protocol::write(&mut server, &Snapshot::default())
                            .await
                            .unwrap();
                    }
                    assert!(matches!(
                        protocol::read::<Request>(&mut server).await.unwrap(),
                        Request::Quit
                    ));
                    protocol::write(&mut server, &Snapshot::default())
                        .await
                        .unwrap();
                    protocol::write(&mut server, &protocol::Closed { closed: true })
                        .await
                        .unwrap();
                    drop(server);
                }
            );
            result.unwrap();
            assert!(outcome.owned && outcome.cleaned && !outcome.rejected);
            complete(&c.shared, outcome, false, Ok(()));
            assert!(!c.busy());
        });
    }
    #[test]
    fn lost_core_exchange_ends_the_conversation_instead_of_polling() {
        runtime().block_on(async {
            let c = controller();
            let (client, server) = tokio::io::duplex(16384);
            let mut client: authorization::Channel = Box::new(client);
            let mut server: authorization::Channel = Box::new(server);
            let (tx, rx) = mpsc::sync_channel(8);
            tx.try_send(Command {
                request: Request::CoreBegin {
                    version: "1.14.4".into(),
                    material: None,
                    operation_id: 1,
                },
                id: Some(1),
                reply: None,
            })
            .unwrap();
            let finish = AtomicBool::new(false);
            let mut outcome = Outcome::default();
            let (result, _) = tokio::join!(
                conversation(&mut client, &c.root, &c.shared, &rx, &finish, &mut outcome),
                async {
                    protocol::write(
                        &mut server,
                        &Startup::Owned {
                            snapshot: Snapshot::default(),
                        },
                    )
                    .await
                    .unwrap();
                    assert!(matches!(
                        protocol::read::<Request>(&mut server).await.unwrap(),
                        Request::Stop
                    ));
                    protocol::write(&mut server, &Snapshot::default())
                        .await
                        .unwrap();
                    assert!(matches!(
                        protocol::read::<Request>(&mut server).await.unwrap(),
                        Request::CoreBegin { .. }
                    ));
                    drop(server);
                }
            );
            assert!(result.is_err());
            assert!(outcome.owned && !outcome.cleaned);
            complete(&c.shared, outcome, false, result);
            assert_eq!(c.snapshot().phase, Phase::CleanupRequired);
            c.shared.update(|v| v.snapshot = Snapshot::default());
        });
    }
    #[test]
    fn read_only_queries_and_final_close_never_create_authorization() {
        let c = controller();
        assert!(c.query(Request::Poll).is_err());
        c.close().unwrap();
        assert!(c.client.lock().unwrap().is_none());
        assert!(!c.busy());
    }
}
